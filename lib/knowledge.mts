import contract from './project-knowledge.json' with { type: 'json' };
import { compareSemver, satisfiesSemver } from '../runtime/lib/semver.mts';
import { cycleGroups } from './analysis.mts';
import { readKnowledge } from './knowledge-source.mts';
import type { Workspace } from './workspace.mts';

import type { Binding, Change, Contribution, KnowledgeGraph, KnowledgeInput, KnowledgeReport, KnowledgeSource, StageBinding } from './knowledge-types.mts';

function duplicates(ids: string[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  return repeated;
}
function byId(a: { id: string }, b: { id: string }): number {
  return a.id.localeCompare(b.id, 'en');
}
function supports(binding: Binding, node: Contribution): boolean {
  return !node.issues.length && binding.operations.every(op => node.operations.includes(op))
    && binding.mandatory.every(id => node.dimensions.includes(id));
}

function graph(input: KnowledgeInput, disclose: boolean): KnowledgeGraph {
  const { providers, bindings, parents, resolvers, disabled } = input;
  const issues: string[] = [];
  const parentOf = new Map(parents.map(edge => [edge.child, edge.parent]));
  const observations = new Map(input.observations.map(o => [o.id, o.latencyMs]));
  const contributions = providers.flatMap(provider => provider.contributions.map((descriptor): Contribution => {
    const { health, ...metadata } = descriptor;
    const latencyMs = observations.get(metadata.id);
    return {
      ...metadata, provider: provider.id, version: provider.version, issues: [],
      ...(disclose ? { health } : {}),
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      ...(parentOf.has(metadata.id) ? { parent: parentOf.get(metadata.id)! } : {}),
    };
  })).sort(byId);
  const nodes = new Map(contributions.map(node => [node.id, node]));
  const repeatedProviders = duplicates(providers.map(p => p.id));
  const repeatedNodes = duplicates(contributions.map(c => c.id));
  const repeatedParents = duplicates(parents.map(edge => edge.child));
  const repeatedBindings = duplicates(bindings.map(b => b.id));
  const repeatedResolvers = duplicates(resolvers);
  for (const name of repeatedResolvers) issues.push('duplicate-resolver ' + name);
  for (const id of [...disabled, ...parentOf.keys()]) if (!nodes.has(id)) issues.push('unknown-contribution ' + id);
  const edges = contributions.flatMap(node =>
    [...node.dependencies, ...(node.parent ? [node.parent] : [])].map(to => ({ from: node.id, to })));
  const cyclic = new Set(cycleGroups(edges).flat());
  for (const node of contributions) {
    if (repeatedProviders.has(node.provider) || repeatedNodes.has(node.id) || repeatedParents.has(node.id))
      node.issues.push('duplicate');
    if (cyclic.has(node.id)) node.issues.push('cycle');
    if (disabled.includes(node.id)) node.issues.push('disabled');
    if (!satisfiesSemver(contract.version, node.versionRange)) node.issues.push('version-conflict');
    if (node.operations.some(op => !Object.hasOwn(contract.operations, op))) node.issues.push('unsupported-operation');
  }
  // Only propagate failures downstream. A disabled child cannot disable a sibling or parent.
  const pending = new Set(edges);
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of pending) {
      const dependency = nodes.get(edge.to);
      if (dependency && !dependency.issues.length) continue;
      const node = nodes.get(edge.from)!;
      const reason = !dependency ? 'missing-dependency' : node.parent === edge.to ? 'disabled-ancestor' : 'blocked-dependency';
      node.issues.push(reason + ' ' + edge.to);
      pending.delete(edge);
      changed = true;
    }
  }

  // A candidate must not depend on the provider it replaces or introduce new
  // privileges through nested contributions. These are requirements, never grants.
  const ancestry = new Map<string, Set<string>>();
  const permissions = new Map<string, Set<string>>();
  for (const node of contributions) {
    const visited = new Set<string>();
    const required = new Set<string>();
    const visit = (current: Contribution): void => {
      if (visited.has(current.id)) return;
      visited.add(current.id);
      for (const permission of current.permissions) required.add(permission);
      for (const link of [...current.dependencies, ...(current.parent ? [current.parent] : [])]) {
        const upstream = nodes.get(link);
        if (upstream) visit(upstream);
      }
    };
    visit(node);
    ancestry.set(node.id, visited);
    permissions.set(node.id, required);
  }
  const stages = bindings.map((binding): StageBinding => {
    const target = nodes.get(binding.contribution);
    const faults: string[] = [];
    if (repeatedBindings.has(binding.id)) faults.push('duplicate');
    for (const id of binding.exclusions) {
      if (binding.mandatory.includes(id) || !target?.dimensions.includes(id)) faults.push('invalid-exclusion ' + id);
    }
    for (const id of binding.mandatory) {
      if (!resolvers.includes(id)) faults.push('missing-resolver ' + id);
      else if (repeatedResolvers.has(id)) faults.push('duplicate-resolver ' + id);
    }
    const requiredPermissions = [...(permissions.get(binding.contribution) ?? [])].sort();
    const candidates = target && !faults.length ? contributions.filter(node =>
      !ancestry.get(node.id)!.has(target.id) && supports(binding, node)
      && target.kinds.every(kind => node.kinds.includes(kind))
      && [...permissions.get(node.id)!].every(permission => requiredPermissions.includes(permission))
    ).map(node => node.id) : [];
    if (!target) faults.push('missing-contribution');
    else if (!supports(binding, target)) faults.push(...(target.issues.length ? target.issues : ['incompatible-binding']));
    return { ...binding, covered: !faults.length, issues: faults, candidates, requiredPermissions };
  }).sort(byId);
  return { resolvers: resolvers.sort(), contributions, bindings: stages, issues: issues.sort() };
}

function compare(current: KnowledgeGraph, proposed: KnowledgeGraph): Change[] {
  const changes: Change[] = [];
  const old = new Map(current.bindings.map(b => [b.id, b]));
  const next = new Map(proposed.bindings.map(b => [b.id, b]));
  for (const id of [...new Set([...old.keys(), ...next.keys()])].sort()) {
    const before = old.get(id);
    const after = next.get(id);
    const a = current.contributions.find(c => c.id === before?.contribution);
    const b = proposed.contributions.find(c => c.id === after?.contribution);
    let action: Change['action'];
    if (!before) action = 'add';
    else if (!after || (a && !b)) action = 'remove';
    else if (before.contribution !== after.contribution || a?.provider !== b?.provider) action = 'replace';
    else if (a && b && a.version !== b.version) action = compareSemver(a.version, b.version) < 0 ? 'upgrade' : 'rollback';
    else if (before.covered && !after.covered && after.issues.some(reason => reason.startsWith('disabled'))) action = 'disable';
    else if (JSON.stringify({ ...before, candidates: [] }) !== JSON.stringify({ ...after, candidates: [] })) action = 'rebind';
    else continue;
    const lostCoverage = !!before?.covered && (!after?.covered
      || before.mandatory.some(dimension => !after.mandatory.includes(dimension))
      || before.operations.some(operation => !after.operations.includes(operation)));
    changes.push({ id, stage: (after ?? before)!.stage, action, lostCoverage });
  }
  return changes;
}

export function inspectKnowledge(ws: Workspace, source: KnowledgeSource): KnowledgeReport {
  const current = graph(readKnowledge(ws, source.path, source.metrics), source.metrics !== undefined);
  const proposed = source.compare === undefined ? undefined : graph(readKnowledge(ws, source.compare), false);
  return {
    contract: contract.id, version: contract.version, current,
    ...(proposed ? { proposed } : {}), changes: proposed ? compare(current, proposed) : [],
  };
}
