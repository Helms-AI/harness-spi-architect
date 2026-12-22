import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyze, checkGovernance } from '../lib/analysis.mts';
import { reconcileSwift, type SwiftBuildEvidence } from '../lib/swift-reconcile.mts';
import { object } from '../lib/workspace.mts';

const sources: Readonly<Record<string, string>> = {
  'Package.swift': '// swift-tools-version: 6.0\nimport PackageDescription\nlet package = Package(name: "Probe",\n'
    + '  products: [.library(name: "Panel", targets: ["Panel"]), .executable(name: "tool", targets: ["Tool"])],\n'
    + '  targets: [.target(name: "Panel", dependencies: ["Model"]), .target(name: "Model"),\n'
    + '    .executableTarget(name: "Tool", dependencies: ["Panel"])])\n',
  'Sources/Model/Item.swift': 'public struct Item: Sendable { public init() {} }\n',
  'Sources/Panel/Panel.swift': 'import struct Model.Item\n#if canImport(WorkshopHost)\nimport WorkshopHost\n#endif\n'
    + 'public struct Panel { public let item = Item(); public init() {} }\n',
  'Sources/Tool/main.swift': 'import Panel\nprint(Panel())\n',
};
function fixture(t: TestContext, extra: Readonly<Record<string, string>> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'architect-reconcile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries({ ...sources, ...extra })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const evidence: SwiftBuildEvidence = {
  clean: true, isolated: true, toolchain: 'Swift 6',
  products: [{ name: 'Panel', kind: 'library', targets: ['Panel'] }, { name: 'tool', kind: 'executable', targets: ['Tool'] }],
  compiled: ['Sources/Model/Item.swift', 'Sources/Panel/Panel.swift', 'Sources/Tool/main.swift'],
  imports: [{ file: 'Sources/Model/Item.swift', modules: [] }, { file: 'Sources/Panel/Panel.swift', modules: ['Model'] },
    { file: 'Sources/Tool/main.swift', modules: ['Panel'] }],
  linker: [{ product: 'Panel', modules: ['Model', 'Panel'] }, { product: 'tool', modules: ['Model', 'Panel', 'Tool'] }],
  staged: ['libPanel.a', 'tool'],
  settings: [],
};

test('the Swift-only and mixed policy fixtures report exact files, targets, edges and the forbidden import', t => {
  for (const mixed of [false, true]) {
    const root = fixture(t, mixed ? { 'main.ts': "import './absent.js'" } : {});
    const scan = analyze(root);
    assert.equal(scan.files.length, mixed ? 5 : 4);
    assert.deepEqual(scan.files.flatMap(file => file.swiftTarget?.name ?? []).sort(), ['Model', 'Panel', 'Tool']);
    assert.deepEqual(scan.unresolved, { missing: mixed ? 1 : 0, unsupported: 0, excluded: 0 });
    const gate = checkGovernance(scan, [{ from: '**', to: 'WorkshopHost' }]);
    assert.equal(gate.ok, false);
    assert.deepEqual(gate.violations.map(edge => [edge.from, edge.line]), [['Sources/Panel/Panel.swift', 3]]);
  }
});

test('a matching build reconciles and lists imports from inactive branches', t => {
  const report = reconcileSwift(analyze(fixture(t)), evidence);
  assert.deepEqual(report.findings, []);
  assert.equal(report.ok, true);
  assert.deepEqual(report.inactive, [{ file: 'Sources/Panel/Panel.swift', line: 3, symbol: 'WorkshopHost' }]);
});

test('any disagreement or missing record between the scan and the build fails', t => {
  const scan = analyze(fixture(t));
  const cases: readonly [string, Partial<SwiftBuildEvidence>][] = [
    ['build', { clean: false }], ['build', { isolated: false }],
    ['products', { products: evidence.products.slice(1) }],
    ['products', { products: [...evidence.products, { name: 'extra', kind: 'library', targets: ['Model'] }] }],
    ['compiled', { compiled: evidence.compiled.slice(1) }],
    ['compiled', { compiled: [...evidence.compiled, 'Sources/Model/Hidden.swift'] }],
    ['imports', { imports: evidence.imports.slice(1) }],
    ['imports', { imports: [{ file: 'Sources/Model/Item.swift', modules: ['Security'] }, ...evidence.imports.slice(1)] }],
    ['linker', { linker: evidence.linker.slice(1) }],
    ['linker', { linker: [{ product: 'Panel', modules: ['Panel'] }, ...evidence.linker.slice(1)] }],
    ['linker', { linker: [{ product: 'Panel', modules: ['Model', 'Panel', 'Rogue'] }, ...evidence.linker.slice(1)] }],
    ['settings', { settings: [{ target: 'Tool', kind: 'linkedLibrary', value: 'sqlite3' }] }],
    ['staged', { staged: ['tool'] }], ['staged', { staged: [...evidence.staged, 'surprise.dylib'] }],
  ];
  for (const [rule, change] of cases) {
    const report = reconcileSwift(scan, { ...evidence, ...change });
    assert.equal(report.ok, false, JSON.stringify(change));
    assert.deepEqual([...new Set(report.findings.map(finding => finding.rule))], [rule], JSON.stringify(change));
  }
});

test('SwiftPM may add a product for an uncovered executable, and only for that', t => {
  const manifest = (sources['Package.swift'] ?? '').replace(', .executable(name: "tool", targets: ["Tool"])', '');
  const scan = analyze(fixture(t, { 'Package.swift': manifest }));
  const [panel] = evidence.products;
  const [library] = evidence.linker;
  assert.ok(panel && library);
  const build: SwiftBuildEvidence = { ...evidence, staged: ['Tool', 'libPanel.a'],
    products: [panel, { name: 'Tool', kind: 'executable', targets: ['Tool'] }],
    linker: [library, { product: 'Tool', modules: ['Model', 'Panel', 'Tool'] }] };
  assert.deepEqual(reconcileSwift(scan, build).findings, []);
  const none = manifest.replace(/  products: .*\n/u, '');
  const [, tool] = build.products;
  const [, linked] = build.linker;
  assert.ok(tool && linked);
  assert.deepEqual(reconcileSwift(analyze(fixture(t, { 'Package.swift': none })),
    { ...build, products: [tool], linker: [linked], staged: ['Tool', 'Probe_Model.bundle'] }).findings, []);
  const renamed = reconcileSwift(scan, { ...build, products: [panel, { name: 'Other', kind: 'executable', targets: ['Tool'] }] });
  assert.ok(renamed.findings.some(finding => finding.rule === 'products'));
});

test('an incomplete or empty scan cannot reconcile, even with a complete build', t => {
  assert.deepEqual(reconcileSwift(analyze(fixture(t, { 'main.ts': "import './absent.js'" })), evidence).findings.map(f => f.rule), ['scan']);
  const empty = mkdtempSync(join(tmpdir(), 'architect-reconcile-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const report = reconcileSwift(analyze(empty), { ...evidence, products: [], compiled: [], imports: [], linker: [], staged: [] });
  assert.equal(report.ok, false);
  const { root } = { root: mkdtempSync(join(tmpdir(), 'architect-reconcile-')) };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'main.ts'), 'export {};');
  assert.match(reconcileSwift(analyze(root), evidence).findings[0]?.detail ?? '', /no root Package.swift/u);
});

test('qualification refuses incomplete scans and remote packages before it runs a manifest', t => {
  const remote = (sources['Package.swift'] ?? '').replace('  targets:', '  dependencies: [.package(url: "https://example.invalid/a/b.git", from: "1.0.0")],\n  targets:');
  for (const [extra, message] of [[{ 'main.ts': "import './absent.js'" }, /"rule":"scan"/u],
    [{ 'Package.swift': remote }, /external dependencies are not supported/u]] as const) {
    const run = spawnSync(process.execPath, [join(import.meta.dirname, 'qualify-swift.mts'), '--root', fixture(t, extra)],
      { encoding: 'utf8', timeout: 15_000, env: { PATH: '' } });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, message);
    assert.doesNotMatch(run.stdout, /ENOENT/u);
  }
});

const swift = process.platform === 'darwin' && spawnSync('swift', ['--version'], { timeout: 30_000 }).status === 0;
test('a real clean build reconciles in a temporary copy and leaves the package untouched',
  { skip: swift ? false : 'Requires the macOS Swift toolchain', timeout: 180_000 }, t => {
  const root = fixture(t, {
    'Package.swift': (sources['Package.swift'] ?? '').replace('.target(name: "Model"),', '.target(name: "Model"), .testTarget(name: "PanelTests", dependencies: ["Panel"]),'),
    'web/a.ts': "import './b.ts';", 'web/b.ts': 'export {};',
    'Tests/PanelTests/PanelTests.swift': '#if SWIFT_PACKAGE\nimport Dispatch\n#endif\nimport Testing\n@testable import Panel\n@Test func item() { #expect(Bool(true)) }\n',
  });
  const before = readdirSync(root, { recursive: true }).sort();
  const run = spawnSync(process.execPath, [join(import.meta.dirname, 'qualify-swift.mts'), '--root', root],
    { encoding: 'utf8', timeout: 170_000 });
  const report: unknown = JSON.parse(run.stdout);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.ok(object(report) && report.ok === true && object(report.evidence));
  assert.deepEqual(report.evidence.compiled, [...evidence.compiled, 'Tests/PanelTests/PanelTests.swift']);
  assert.deepEqual(report.evidence.linker, evidence.linker);
  assert.deepEqual(report.evidence.staged, evidence.staged);
  // SwiftPM defines SWIFT_PACKAGE, so only the absent host module is inactive.
  assert.deepEqual(report.inactive, [{ file: 'Sources/Panel/Panel.swift', line: 3, symbol: 'WorkshopHost' }]);
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
});

test('a real build that links a system library or sets a custom flag cannot reconcile',
  { skip: swift ? false : 'Requires the macOS Swift toolchain', timeout: 180_000 }, t => {
  const root = fixture(t, { 'Package.swift': (sources['Package.swift'] ?? '').replace('dependencies: ["Panel"])',
    'dependencies: ["Panel"], swiftSettings: [.define("CUSTOM")], linkerSettings: [.linkedLibrary("sqlite3"), .linkedFramework("Security")])') });
  const run = spawnSync(process.execPath, [join(import.meta.dirname, 'qualify-swift.mts'), '--root', root], { encoding: 'utf8', timeout: 170_000 });
  const report: unknown = JSON.parse(run.stdout);
  assert.equal(run.status, 1);
  assert.ok(object(report) && Array.isArray(report.findings));
  assert.deepEqual(report.findings.map((item: unknown) => object(item) ? [item.rule, item.detail] : item), [
    ['settings', 'Tool sets define CUSTOM, which the scan does not cover'],
    ['settings', 'Tool sets linkedLibrary sqlite3, which the scan does not cover'],
    ['settings', 'Tool sets linkedFramework Security, which the scan does not cover'],
  ]);
});
