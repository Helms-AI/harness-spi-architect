import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { FixtureRepo } from './fixture-repo.mts';
import { digest, object, Workspace } from '../lib/workspace.mts';
import { inspectKnowledge } from '../lib/knowledge.mts';
import { processLine, type McpSession } from '../lib/mcp.mts';
import { isSnapshot } from '../studio/model.ts';
import { analyze } from '../lib/analysis.mts';
import { configuration, descriptor, zone, root, leaf, sibling, spare } from './knowledge-fixture.mts';

test('Knowledge descriptors use the published project-knowledge@0.1 revision 0.1.0', () => {
  const schema = readFileSync('lib/project-knowledge.json', 'utf8');
  assert.equal(digest(schema), '6aca2f35f26df2c6a005332266a88d27a58d7585a81c6e977ac52ef211caba0a');
});

test('CLI and Studio inspect the same public graph without running providers, exporting metrics or modifying files', t => {
  const repo = new FixtureRepo(t);
  repo.put('provider.mts', "import fs from 'node:fs'; fs.writeFileSync('executed', 'bad');");
  const config = configuration();
  repo.put('before.json', config);
  repo.put('after.json', { ...config, disabled: [root] });
  const initial = repo.git('status', '--porcelain');
  const flags = ['--knowledge', 'before.json', '--compare-knowledge', 'after.json'];
  const scan = repo.run('scripts/architect.mts', ['analyze', ...flags]);
  assert.equal(scan.status, 0, scan.stdout);
  const studio = repo.run('scripts/architect.mts', ['studio', ...flags]);
  assert.equal(scan.stdout, studio.stdout);
  assert.match(scan.stdout, /sample.org\/orbit/);
  assert.match(scan.stdout, /disabled-ancestor/);
  assert.match(scan.stdout, /other.org\/search/);
  assert.doesNotMatch(scan.stdout, /healthy|12345|latencyMs/);
  const pin = digest(repo.read('before.json'));
  const approved = repo.run('scripts/architect.mts', ['studio', ...flags, '--knowledge-metrics', pin]);
  assert.match(approved.stdout, /healthy/);
  assert.match(approved.stdout, /12345/);
  assert.equal(repo.git('status', '--porcelain'), initial);
  assert.deepEqual(JSON.parse(repo.read('before.json')), config);
  assert.deepEqual(JSON.parse(repo.read('after.json')), { ...config, disabled: [root] });
  symlinkSync(join(repo.root, 'after.json'), join(repo.root, 'linked.json'));
  for (const args of [
    ['studio', '--knowledge', 'linked.json'], ['studio', '--knowledge', '../outside.json'],
    ['studio', '--compare-knowledge', 'after.json'], ['document', ...flags],
    ['studio', ...flags, '--knowledge-metrics', 'c'.repeat(64)],
  ]) {
    const denied = repo.run('scripts/architect.mts', args);
    assert.equal(denied.status, 1);
    assert.doesNotMatch(denied.stdout, /healthy|12345|latencyMs/);
  }
});

test('Preview inherited coverage, loss, replacements, upgrades, rollbacks and removals', t => {
  const repo = new FixtureRepo(t);
  const config = configuration();
  repo.put('base.json', config);
  const ws = new Workspace(repo.root);
  const preview = (update: (draft: ReturnType<typeof configuration>) => void) => {
    const draft = configuration();
    update(draft);
    repo.put('draft.json', draft);
    return inspectKnowledge(ws, { path: 'base.json', compare: 'draft.json' });
  };
  const result = preview(d => d.disabled.push(root));
  const source = result.current.bindings.find(b => b.id === 'source');
  assert.deepEqual(source?.candidates, [sibling, spare].sort());
  assert.equal(source?.origin, 'team');
  assert.equal(result.current.contributions.find(c => c.id === leaf)?.parent, root);
  assert.deepEqual(result.proposed?.bindings.filter(b => b.covered).map(b => b.id), ['archive']);
  assert.deepEqual(result.changes.map(c => [c.id, c.action, c.lostCoverage]), [['source', 'disable', true]]);
  for (const version of ['2.0.0', '1.0.0']) {
    const change = preview(d => { d.providers[0]!.version = version; });
    assert.deepEqual(change.changes.map(c => c.action), Array(2).fill(version === '2.0.0' ? 'upgrade' : 'rollback'));
  }
  assert.equal(preview(d => { d.bindings[0]!.contribution = spare; }).changes[0]?.action, 'replace');
  assert.equal(preview(d => { d.bindings.shift(); }).changes[0]?.action, 'remove');
  assert.equal(preview(d => { d.providers.shift(); }).changes[0]?.action, 'remove');
  assert.equal(preview(d => { d.bindings[0]!.origin = 'account'; }).changes[0]?.action, 'rebind');
  const optional = preview(d => {
    d.providers[0]!.contributions[1]!.dimensions.push('sample.org/optional');
    d.bindings[0]!.exclusions.push('sample.org/optional');
  });
  assert.ok(optional.proposed?.bindings.every(b => b.covered));
  assert.equal(optional.changes[0]?.lostCoverage, false);
  assert.deepEqual(preview(d => d.providers.reverse()).changes, []);
});

test('Propagation diagnoses graph faults without concealing healthy siblings', t => {
  const repo = new FixtureRepo(t);
  const config = configuration();
  const [provider, other] = config.providers;
  assert.ok(provider && other);
  provider.contributions[0]!.dependencies = [leaf];
  other.contributions[0]!.versionRange = '^2.0.0';
  config.bindings[0]!.exclusions = [zone];
  config.bindings[0]!.mandatory.push('another.org/required');
  config.providers.push({ ...other, contributions: [descriptor(spare)] });
  repo.put('faults.json', config);
  const { current } = inspectKnowledge(new Workspace(repo.root), { path: 'faults.json' });
  const diagnoses = JSON.stringify(current);
  for (const code of ['duplicate', 'cycle', 'invalid-exclusion', 'missing-resolver', 'version-conflict'])
    assert.ok(diagnoses.includes(code), code);
  assert.deepEqual(current.bindings.filter(b => b.covered).map(b => b.id), ['archive']);
});


test('Only the host can release metrics and the exact bytes must still match at each MCP refresh', async t => {
  const repo = new FixtureRepo(t);
  repo.put('snapshot.json', configuration());
  const path = 'snapshot.json';
  const metrics = digest(repo.read(path));
  const session: McpSession = { root: repo.root, access: 'inspect', reviewedSources: [], knowledge: { path, metrics } };
  const call = async (name: string, args: object) => {
    const request = { id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } };
    const reply = await processLine(JSON.stringify(request), session);
    assert.ok(reply && object(reply.result) && object(reply.result.structuredContent));
    return reply.result.structuredContent;
  };
  const first = await call('architect_studio', {});
  assert.match(JSON.stringify(first), /12345/);
  assert.deepEqual(await call('architect_analyze', {}), first);
  assert.equal((await call('architect_studio', { metrics })).ok, false);
  assert.doesNotMatch(JSON.stringify(await call('architect_map', {})), /healthy|12345/);
  repo.put(path, { ...configuration(), observations: [{ id: leaf, latencyMs: 777 }] });
  const stale = await call('architect_analyze', {});
  assert.equal(stale.ok, false);
  assert.doesNotMatch(JSON.stringify(stale), /healthy|12345|777/);
});

test('Reject malformed, oversized and private data without echoing it', t => {
  const repo = new FixtureRepo(t);
  const ws = new Workspace(repo.root);
  const path = 'input.json';
  const c = configuration();
  const data = descriptor(leaf);
  const provider = c.providers[0];
  const tooMany = Array(65).fill('sample.org/x');
  for (const draft of [
    { version: '0.2.0' }, { contract: 'other' }, { providers: tooMany }, { grants: 'private-value' },
    { providers: [{ ...provider, version: 'bogus' }] }, { bindings: [{ ...c.bindings[0], operations: [] }] },
    { providers: [{ ...provider, contributions: [] }] },
    { observations: [{ id: leaf, latencyMs: -1 }] }, { observations: [{ id: leaf, latencyMs: 'private-value' }] },
    { providers: Array(5).fill({ ...provider, contributions: Array(52).fill(data) }) },
    ...[{ id: 'private-value' }, { operations: [] }, { versionRange: '!' }, { providerCommand: 'private-value' }]
      .map(patch => ({ providers: [{ ...provider, contributions: [{ ...data, ...patch }] }] })),
  ]) {
    repo.put(path, { ...c, ...draft });
    assert.throws(() => inspectKnowledge(ws, { path, metrics: digest(repo.read(path)) }), /^Error: Invalid knowledge snapshot or observation digest$/);
  }
  repo.put(path, { ...c, observations: undefined });
  assert.deepEqual(inspectKnowledge(ws, { path, metrics: digest(repo.read(path)) }).current.issues, []);
  for (const bad of ['secret.json', 'run.txt']) assert.throws(() => inspectKnowledge(ws, { path: bad }));
});

test('Required coverage and compatible candidates account for dependencies and permission increases', t => {
  const repo = new FixtureRepo(t);
  const ws = new Workspace(repo.root);
  const before = configuration();
  const extra = descriptor('other.org/reader');
  extra.permissions.push('other.org/admin');
  const provider = before.providers[1]!;
  provider.contributions[0]!.dependencies = [extra.id];
  provider.contributions.push(extra);
  repo.put('before.json', before);
  const after = configuration();
  after.providers[0]!.contributions[1]!.permissions.push('other.org/admin');
  repo.put('after.json', after);
  const report = inspectKnowledge(ws, { path: 'before.json', compare: 'after.json' });
  assert.deepEqual(report.current.bindings.find(b => b.id === 'source')?.candidates, [sibling]);
  assert.deepEqual(report.changes.map(c => c.id), ['source']);
});

test('Diagnose missing dependencies, invalid operations and duplicate bindings, including uncovered additions', t => {
  const repo = new FixtureRepo(t);
  const c = configuration();
  const [primary, backup] = c.providers;
  assert.ok(primary && backup);
  primary.contributions[0]!.dependencies = ['other.org/missing'];
  primary.contributions[2]!.dependencies = [root];
  backup.contributions[0]!.operations = ['unpublished'];
  c.resolvers.push(zone);
  c.disabled.push('other.org/unknown');
  c.bindings[0]!.exclusions.push('other.org/missing');
  c.bindings.push({ ...c.bindings[0]!, id: 'added', contribution: 'other.org/missing' });
  c.bindings.push({ ...c.bindings[1]! });
  repo.put('base.json', configuration());
  repo.put('bad.json', c);
  const result = inspectKnowledge(new Workspace(repo.root), { path: 'base.json', compare: 'bad.json' });
  assert.equal(result.changes.find(d => d.id === 'added')?.action, 'add');
  for (const code of ['duplicate-resolver', 'unknown-contribution', 'unsupported-operation', 'blocked-dependency',
    'missing-dependency', 'missing-contribution', 'invalid-exclusion', 'duplicate'])
    assert.ok(JSON.stringify(result).includes(code), code);
});


test('A proposed weaker binding cannot hide loss of a required dimension or operation', t => {
  const repo = new FixtureRepo(t);
  const ws = new Workspace(repo.root);
  const current = configuration();
  current.bindings[0]!.operations.push('expand');
  repo.put('base.json', current);
  for (const patch of [{ mandatory: [] }, { operations: ['lookup'] }]) {
    const proposed = structuredClone(current);
    Object.assign(proposed.bindings[0]!, patch);
    repo.put('weaker.json', proposed);
    const result = inspectKnowledge(ws, { path: 'base.json', compare: 'weaker.json' });
    assert.equal(result.changes[0]?.lostCoverage, true);
  }
});

test('Ambiguous resolvers block mandatory coverage and missing operations cannot appear compatible', t => {
  const repo = new FixtureRepo(t);
  const config = configuration();
  config.resolvers.push(zone);
  config.bindings[0]!.operations = ['withdraw'];
  repo.put('source.json', config);
  const { current } = inspectKnowledge(new Workspace(repo.root), { path: 'source.json' });
  assert.ok(current.bindings.every(binding => !binding.covered));
  assert.ok(current.bindings.find(b => b.id === 'source')?.issues.includes('incompatible-binding'));
});

test('Studio validates every field used by the knowledge inspector before rendering', t => {
  const repo = new FixtureRepo(t);
  const path = 'snapshot.json';
  repo.put(path, configuration());
  repo.put('proposal.json', { ...configuration(), disabled: [root] });
  const report = inspectKnowledge(new Workspace(repo.root), {
    path, metrics: digest(repo.read(path)), compare: 'proposal.json',
  });
  const original = analyze(repo.root, {}, report);
  assert.ok(isSnapshot(original));
  const snapshot = { ...original };
  const graph = report.current;
  const nested = graph.contributions.find(item => item.id === leaf);
  assert.ok(nested);
  for (const entry of [report, graph, nested, graph.bindings[0]!, report.changes[0]!]) {
    for (const [field, value] of Object.entries(entry)) {
      Object.assign(entry, { [field]: null });
      assert.equal(isSnapshot(snapshot), false, field);
      Object.assign(entry, { [field]: value });
    }
  }
  assert.ok(isSnapshot(snapshot));
});
