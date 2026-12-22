import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { describe, type TestContext } from 'node:test';
import { analyze, checkGovernance } from '../lib/analysis.mts';
import { reconcileSwift, type SwiftBuildEvidence } from '../lib/swift-reconcile.mts';
import { object, type Fields } from '../lib/workspace.mts';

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
function fixture(t: TestContext, extra: Readonly<Record<string, string>> = {}, base = sources): string {
  const root = mkdtempSync(join(tmpdir(), 'architect-reconcile-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries({ ...base, ...extra })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const evidence: SwiftBuildEvidence = {
  clean: true, isolated: true, toolchain: 'Swift 6', platform: 'macos', configuration: 'debug',
  products: [{ name: 'Panel', kind: 'library', targets: ['Panel'] }, { name: 'tool', kind: 'executable', targets: ['Tool'] }],
  tests: [],
  compiled: ['Sources/Model/Item.swift', 'Sources/Panel/Panel.swift', 'Sources/Tool/main.swift'],
  imports: [{ file: 'Sources/Model/Item.swift', modules: [] }, { file: 'Sources/Panel/Panel.swift', modules: ['Model'] },
    { file: 'Sources/Tool/main.swift', modules: ['Panel'] }],
  linker: [{ product: 'Panel', modules: ['Model', 'Panel'] }, { product: 'tool', modules: ['Model', 'Panel', 'Tool'] }],
  staged: ['libPanel.a', 'tool'],
  includes: [], settings: [], resources: [], conditions: [],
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
    { ...build, products: [tool], linker: [linked], staged: ['Tool'] }).findings, []);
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

const native: Readonly<Record<string, string>> = {
  'Package.swift': '// swift-tools-version: 6.0\nimport PackageDescription\nlet package = Package(name: "Native", products: [.library(name: "Kit", targets: ["App-Lib"])], targets: [\n'
    + '  .target(name: "C-Base", publicHeadersPath: "public"),\n'
    + '  .target(name: "CLib", dependencies: ["C-Base"], cSettings: [.headerSearchPath("private")],\n'
    + '    linkerSettings: [.linkedLibrary("sqlite3", .when(platforms: [.macOS, .custom("freebsd")], configuration: .debug)), .linkedFramework("Security")]),\n'
    + '  .target(name: "Other"),\n'
    + '  .target(name: "App-Lib", dependencies: ["CLib", .target(name: "Other", condition: .when(platforms: [.linux]))], resources: [.process("Assets"), .embedInCode("e.txt")]),\n'
    + '])\n',
  'Sources/C-Base/public/base.h': 'int base(void);\n',
  'Sources/C-Base/base.c': '#include "public/base.h"\nint base(void) { return 1; }\n',
  'Sources/C-Base/public/module.modulemap': 'module C_Base {\n  header "base.h"\n  export *\n}\n',
  'Sources/CLib/include/CLib.h': '#include <base.h>\nint lib(void);\n',
  'Sources/CLib/private/p.h': '#define P 1\n',
  'Sources/CLib/lib.c': '#include "CLib.h"\n#include "p.h"\n#include <stdio.h>\nint lib(void) { return base() + P; }\n',
  'Sources/CLib/bridge.m': '#import <Foundation/Foundation.h>\n@import Dispatch;\n#import "CLib.h"\n',
  'Sources/Other/a.swift': 'public let other = 1\n',
  'Sources/App-Lib/Assets/x.txt': 'x', 'Sources/App-Lib/e.txt': 'x',
  'Sources/App-Lib/a.swift': 'import CLib\n#if os(Linux)\nimport Other\n#endif\npublic func value() -> Int32 { lib() }\n',
};
const nativeBuild: SwiftBuildEvidence = {
  clean: true, isolated: true, toolchain: 'Swift 6', platform: 'macos', configuration: 'debug',
  products: [{ name: 'Kit', kind: 'library', targets: ['App-Lib'] }],
  tests: [],
  compiled: ['Sources/App-Lib/a.swift', 'Sources/C-Base/base.c', 'Sources/CLib/bridge.m', 'Sources/CLib/lib.c'],
  imports: [{ file: 'Sources/App-Lib/a.swift', modules: ['CLib'] }],
  includes: [
    { file: 'Sources/C-Base/base.c', headers: ['Sources/C-Base/public/base.h'], modules: [] },
    { file: 'Sources/CLib/bridge.m', headers: ['Sources/C-Base/public/module.modulemap', 'Sources/CLib/include/CLib.h'], modules: [] },
    { file: 'Sources/CLib/lib.c', headers: ['Sources/C-Base/public/module.modulemap', 'Sources/CLib/include/CLib.h', 'Sources/CLib/private/p.h'], modules: [] },
  ],
  linker: [{ product: 'Kit', modules: ['App_Lib', 'CLib', 'C_Base'] }],
  staged: ['Native_App-Lib.bundle', 'libKit.a'],
  settings: [
    { target: 'CLib', kind: 'linkedLibrary', value: 'sqlite3', condition: { platforms: ['freebsd', 'macos'], configuration: 'debug' } },
    { target: 'CLib', kind: 'linkedFramework', value: 'Security' },
  ],
  resources: [{ target: 'App-Lib', rule: 'process', path: 'Assets' }, { target: 'App-Lib', rule: 'embedInCode', path: 'e.txt' }],
  conditions: [{ target: 'App-Lib', dependency: 'Other', condition: { platforms: ['linux'] } }],
};

test('C targets, linker settings, resources and conditions reconcile, and each disagreement fails its own rule', t => {
  const root = fixture(t, native, {});
  const scan = analyze(root);
  const inactive = reconcileSwift(scan, nativeBuild);
  assert.deepEqual([inactive.findings, inactive.skipped], [[], ['Other']]);
  // On Linux the condition holds, so the same scan also matches a build that includes the target.
  const other = 'Sources/Other/a.swift';
  const linux: SwiftBuildEvidence = { ...nativeBuild, platform: 'linux', compiled: [...nativeBuild.compiled, other],
    imports: [...nativeBuild.imports, { file: other, modules: [] }], linker: [{ product: 'Kit', modules: ['App_Lib', 'CLib', 'C_Base', 'Other'] }] };
  const active = reconcileSwift(scan, linux);
  assert.deepEqual([active.findings, active.skipped], [[], []]);
  // The same target must be present when its condition holds. Traits cannot be evaluated, so they stay optional.
  assert.deepEqual(reconcileSwift(scan, { ...nativeBuild, platform: 'linux' }).findings.map(finding => finding.rule), ['compiled', 'imports', 'linker']);
  for (const [clause, condition, rules] of [
    ['configuration: .debug', { configuration: 'debug' }, ['compiled', 'imports', 'linker']], ['configuration: .release', { configuration: 'release' }, []],
    ['platforms: [.macOS], traits: ["Fast"]', { platforms: ['macos'], traits: ['Fast'] }, []],
  ] as const) {
    const changed = analyze(fixture(t, { ...native, 'Package.swift': (native['Package.swift'] ?? '').replace('.when(platforms: [.linux])', '.when(' + clause + ')') }, {}));
    const report = reconcileSwift(changed, { ...nativeBuild, conditions: [{ target: 'App-Lib', dependency: 'Other', condition }] });
    assert.deepEqual(report.findings.map(finding => finding.rule), rules, clause);
  }
  // A target may be absent as a whole, never in part.
  const partial = analyze(fixture(t, { ...native, 'Sources/Other/b.swift': '' }, {}));
  assert.deepEqual(reconcileSwift(partial, linux).findings.map(finding => finding.rule), ['compiled', 'imports']);
  const [base, bridge, lib] = nativeBuild.includes;
  const [library, framework] = nativeBuild.settings;
  assert.ok(base && bridge && lib && library && framework);
  // Without a custom map, the compiler reads the map SwiftPM generates for the target.
  assert.deepEqual(reconcileSwift(scan, { ...nativeBuild, includes: [base, { ...bridge, modules: ['C-Base'] }, lib] }).findings, []);
  const cases: readonly [string, Partial<SwiftBuildEvidence>][] = [
    ['compiled', { compiled: nativeBuild.compiled.filter(file => !file.endsWith('lib.c')) }],
    ['compiled', { compiled: nativeBuild.compiled.slice(1) }],
    ['imports', { includes: [base, bridge] }],
    ['imports', { includes: [base, bridge, { ...lib, headers: ['Sources/CLib/hidden.h'] }] }],
    ['imports', { includes: [{ ...base, headers: ['Sources/CLib/include/CLib.h'] }, bridge, lib] }],
    ['imports', { includes: [{ ...base, modules: ['CLib'] }, bridge, lib] }],
    ['imports', { includes: [{ ...base, modules: ['Rogue'] }, bridge, lib] }],
    ['settings', { settings: [library] }],
    ['settings', { settings: [{ ...library, condition: { platforms: ['macos'] } }, framework] }],
    ['settings', { settings: [...nativeBuild.settings, { target: 'CLib', kind: 'linkedLibrary', value: 'z' }] }],
    ['settings', { settings: [...nativeBuild.settings, { target: 'CLib', kind: 'define', value: 'X=1' }] }],
    ['settings', { settings: [...nativeBuild.settings, { target: 'CLib', kind: 'unsafeFlags', value: '["-lz"]' }] }],
    ['resources', { resources: nativeBuild.resources.slice(1) }],
    ['resources', { resources: [...nativeBuild.resources, { target: 'CLib', rule: 'copy', path: 'x' }] }],
    ['conditions', { conditions: [] }],
    ['conditions', { conditions: [{ target: 'App-Lib', dependency: 'Other', condition: { traits: ['Fast'] } }] }],
    ['linker', { linker: [{ product: 'Kit', modules: ['App_Lib', 'C_Base'] }] }],
    ['staged', { staged: ['libKit.a'] }],
    ['staged', { staged: [...nativeBuild.staged, 'Native_CLib.bundle'] }],
  ];
  for (const [rule, change] of cases) {
    const report = reconcileSwift(scan, { ...nativeBuild, ...change });
    assert.deepEqual([...new Set(report.findings.map(finding => finding.rule))], [rule], JSON.stringify(change));
  }
});

test('an unsafe flag in the build fails even though the scan reports it, and conditions on remote products compare by name', t => {
  const manifest = (native['Package.swift'] ?? '').replace('.linkedFramework("Security")', '.linkedFramework("Security"), .unsafeFlags(["-L/tmp"])')
    .replace('dependencies: ["CLib", ', 'dependencies: ["CLib", .product(name: "Kit", package: "kit", condition: .when(traits: ["Fast"])), ')
    .replace(' targets: [\n', ' dependencies: [.package(url: "https://example.invalid/a/kit.git", from: "1.0.0")], targets: [\n');
  const scan = analyze(fixture(t, { ...native, 'Package.swift': manifest }, {}));
  const report = reconcileSwift(scan, { ...nativeBuild, settings: [...nativeBuild.settings, { target: 'CLib', kind: 'unsafeFlags', value: '["-L/tmp"]' }],
    conditions: [...nativeBuild.conditions, { target: 'App-Lib', dependency: 'Kit', condition: { traits: ['Fast'] } }] });
  assert.deepEqual(report.findings, [{ rule: 'settings', detail: 'CLib sets unsafeFlags ["-L/tmp"], which the scan does not cover' }]);
});

function qualify(root: string): Promise<{ readonly status: number | null; readonly report: Fields }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [join(import.meta.dirname, 'qualify-swift.mts'), '--root', root], { encoding: 'utf8', timeout: 170_000 }, (error, stdout, stderr) => {
      try {
        const report: unknown = JSON.parse(stdout);
        assert.ok(object(report));
        resolve({ status: error ? typeof error.code === 'number' ? error.code : null : 0, report });
      } catch { reject(new Error('No report\n' + stdout + stderr)); }
    });
  });
}
const swift = process.platform === 'darwin' && spawnSync('swift', ['--version'], { timeout: 30_000 }).status === 0;
const real = { skip: swift ? false : 'Requires the macOS Swift toolchain', timeout: 180_000 };
describe('real builds', { concurrency: 3 }, () => {
  test('a real clean build reconciles in a temporary copy and leaves the package untouched', real, async t => {
    const root = fixture(t, {
      'Package.swift': (sources['Package.swift'] ?? '').replace('.target(name: "Model"),', '.target(name: "Model"), .testTarget(name: "PanelTests", dependencies: ["Panel"]),'),
      'web/a.ts': "import './b.ts';", 'web/b.ts': 'export {};',
      'Tests/PanelTests/PanelTests.swift': '#if SWIFT_PACKAGE\nimport Dispatch\n#endif\nimport Testing\n@testable import Panel\n@Test func item() { #expect(Bool(true)) }\n',
    });
    const before = readdirSync(root, { recursive: true }).sort();
    const { status, report } = await qualify(root);
    assert.equal(status, 0, JSON.stringify(report));
    assert.ok(report.ok === true && object(report.evidence));
    assert.deepEqual(report.evidence.compiled, [...evidence.compiled, 'Tests/PanelTests/PanelTests.swift']);
    assert.deepEqual(report.evidence.linker, evidence.linker);
    assert.deepEqual(report.evidence.staged, evidence.staged);
    // SwiftPM defines SWIFT_PACKAGE, so only the absent host module is inactive.
    assert.deepEqual(report.inactive, [{ file: 'Sources/Panel/Panel.swift', line: 3, symbol: 'WorkshopHost' }]);
    assert.deepEqual(readdirSync(root, { recursive: true }).sort(), before);
  });

  test('a real build with C targets, linker settings, resources and a condition reconciles', real, async t => {
    const { status, report } = await qualify(fixture(t, native, {}));
    assert.equal(status, 0, JSON.stringify(report));
    assert.ok(object(report.evidence));
    const { toolchain, ...found } = report.evidence;
    assert.match(String(toolchain), /^Swift version/u);
    const { toolchain: _, ...expected } = nativeBuild;
    assert.deepEqual(found, JSON.parse(JSON.stringify(expected)));
  });

  test('a real build with a custom define or unsafe flag cannot reconcile', real, async t => {
    const { status, report } = await qualify(fixture(t, { 'Package.swift': (sources['Package.swift'] ?? '').replace('dependencies: ["Panel"])',
      'dependencies: ["Panel"], swiftSettings: [.define("CUSTOM")], linkerSettings: [.linkedLibrary("sqlite3"), .unsafeFlags(["-L/tmp"])])') }));
    assert.equal(status, 1);
    assert.ok(Array.isArray(report.findings));
    assert.deepEqual(report.findings.map((item: unknown) => object(item) ? [item.rule, item.detail] : item), [
      ['settings', 'Tool sets define CUSTOM, which the scan does not cover'],
      ['settings', 'Tool sets unsafeFlags ["-L/tmp"], which the scan does not cover'],
    ]);
  });
});
