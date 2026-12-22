import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyze, checkGovernance, type Analysis } from '../lib/analysis.mts';
import { clangImports, clangModule } from '../lib/clang-syntax.mts';
import { dependencyGraph, isSnapshot } from '../studio/model.ts';

type Files = Readonly<Record<string, string | Buffer>>;
function project(t: TestContext, files: Files): string {
  const root = mkdtempSync(join(tmpdir(), 'architect-clang-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
function packageText(targets: string): string {
  return 'import PackageDescription\nlet package = Package(name: "Sample", targets: [' + targets + '])';
}
const base: Files = {
  'Package.swift': packageText('.target(name: "C-Base", publicHeadersPath: "public"), '
    + '.target(name: "CLib", dependencies: ["C-Base"], cSettings: [.headerSearchPath("private")]), '
    + '.target(name: "App", dependencies: ["CLib"])'),
  'Sources/C-Base/public/base.h': 'int base(void);\n',
  'Sources/C-Base/base.c': '#include "public/base.h"\nint base(void) { return 1; }\n',
  'Sources/CLib/include/CLib.h': '#include <base.h>\nint lib(void);\n',
  'Sources/CLib/private/p.h': '#define P 1\n',
  'Sources/CLib/lib.c': '#include "CLib.h"\n#include "p.h"\n#include <stdio.h>\n#if HOST\n#include <WorkshopHost/Host.h>\n#endif\nint lib(void) { return base() + P; }\n',
  'Sources/CLib/bridge.m': '#import <Foundation/Foundation.h>\n@import Dispatch.queue;\n',
  'Sources/App/App.swift': 'import CLib\nimport C_Base\n',
};
const passes = (report: Analysis): boolean => checkGovernance(report, [{ from: '**', to: 'Unrelated' }]).ok;

test('C targets join the SwiftPM graph with includes from every branch and pass a complete gate', t => {
  const report = analyze(project(t, base));
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.unresolved, { excluded: 0, unsupported: 0, missing: 0 });
  assert.deepEqual(report.cycles, []);
  assert.deepEqual(report.languages, ['C', 'Objective-C', 'Swift']);
  assert.deepEqual(report.files.map(file => [file.path, file.swiftTarget?.name]).sort(), [
    ['Package.swift', undefined], ['Sources/App/App.swift', 'App'], ['Sources/C-Base/base.c', 'C-Base'], ['Sources/C-Base/public/base.h', 'C-Base'],
    ['Sources/CLib/bridge.m', 'CLib'], ['Sources/CLib/include/CLib.h', 'CLib'], ['Sources/CLib/lib.c', 'CLib'], ['Sources/CLib/private/p.h', 'CLib'],
  ]);
  // Includes inside one target are not dependencies.
  assert.deepEqual(report.edges.filter(edge => edge.from !== 'Package.swift').map(edge => [edge.from, edge.line, edge.kind, edge.to, edge.specifier]).sort(), [
    ['Sources/App/App.swift', 1, 'local', 'Sources/CLib', 'CLib'], ['Sources/App/App.swift', 2, 'local', 'Sources/C-Base', 'C_Base'],
    ['Sources/CLib/bridge.m', 1, 'external', 'Foundation', 'Foundation/Foundation.h'], ['Sources/CLib/bridge.m', 2, 'external', 'Dispatch', undefined],
    ['Sources/CLib/include/CLib.h', 1, 'local', 'Sources/C-Base', 'base.h'], ['Sources/CLib/lib.c', 3, 'external', 'stdio.h', undefined],
    ['Sources/CLib/lib.c', 5, 'external', 'WorkshopHost', 'WorkshopHost/Host.h'],
  ].sort());
  assert.equal(passes(report), true);
  for (const [from, to, file] of [['CLib', 'WorkshopHost', 'Sources/CLib/lib.c'], ['Sources/CLib/include/**', 'C-Base', 'Sources/CLib/include/CLib.h'],
    ['**/*.c', 'stdio.h', 'Sources/CLib/lib.c'], ['CLib', 'Foundation/**', 'Sources/CLib/bridge.m'],
    ['CLib', 'C_Base', 'Sources/CLib/include/CLib.h']] as const) {
    assert.deepEqual(checkGovernance(report, [{ from, to }]).violations.map(edge => edge.from).filter(path => path !== 'Package.swift'), [file], to);
  }
  assert.ok(isSnapshot(report));
  const target = dependencyGraph(report).get('Sources/CLib');
  assert.ok(target?.kind === 'package' && target.members.length === 4);
  const [file] = report.files.filter(item => item.language === 'C');
  assert.equal(isSnapshot({ ...report, files: [{ ...file, language: 'Go' }] }), false);
});

test('a C-only package is a scan, and C files outside SwiftPM targets change nothing', t => {
  const only = analyze(project(t, { 'Package.swift': packageText('.target(name: "CLib")'), 'Sources/CLib/a.cpp': 'int a;', 'Sources/CLib/include/a.hpp': '' }));
  assert.deepEqual([only.ok, only.warnings, only.languages], [undefined, [], ['C++', 'Swift']]);
  const stray = analyze(project(t, { 'Package.swift': packageText(''), 'Examples/a.c': '#include MACRO' }));
  assert.equal(stray.ok, false);
  assert.deepEqual(stray.files.map(file => file.path), ['Package.swift']);
  const plain = analyze(project(t, { 'a.c': '#include "gone.h"', 'main.ts': 'export {};' }));
  assert.deepEqual([plain.files.length, plain.warnings], [1, []]);
  // Swift targets can hold headers that the build ignores.
  const header = analyze(project(t, { 'Package.swift': packageText('.target(name: "App")'), 'Sources/App/a.swift': '', 'Sources/App/a.h': '#include "gone.h"' }));
  assert.deepEqual(header.warnings, []);
});

test('a large C source, such as an embedded engine, is read in full up to 4 MiB', t => {
  const tail = '\n#include <WorkshopHost/Host.h>\n';
  const lines = 'int x;\n'.repeat(2 * 1024 * 1024 / 7) + tail;
  const root = project(t, { ...base, 'Sources/CLib/engine.c': lines, 'Sources/CLib/edge.c': ' '.repeat(4 * 1024 * 1024) });
  const report = analyze(root);
  assert.deepEqual(report.warnings, []);
  assert.equal(passes(report), true);
  assert.deepEqual(checkGovernance(report, [{ from: 'Sources/CLib/engine.c', to: 'WorkshopHost' }]).violations.map(item => item.line), [lines.split('\n').length - 1]);
  // Other languages keep the smaller limit.
  assert.match(analyze(project(t, { ...base, 'Sources/App/Big.swift': ' '.repeat(400 * 1024) })).warnings.join(), /Oversized/u);
});

test('a module map that keeps the target name passes, and any other map fails closed', t => {
  const map = 'Sources/C-Base/public/module.modulemap';
  const plain = analyze(project(t, { ...base, [map]: '/* note */ module C_Base [system] {\n  umbrella header "base.h" // main\n  export *\n  module * { export * }\n}\n' }));
  assert.deepEqual(plain.warnings, []);
  assert.equal(passes(plain), true);
  assert.equal(plain.files.find(file => file.path === map)?.swiftTarget?.name, 'C-Base');
  for (const [path, text] of [[map, 'module Renamed { header "base.h" }'], [map, 'module C_Base { header "base.h" }\nmodule Second { header "b.h" }'],
    ['Sources/C-Base/module.modulemap', 'module C_Base { header "base.h" }']] as const) {
    const report = analyze(project(t, { ...base, [path]: text }));
    assert.match(report.warnings.join(), /module map/u, text);
    assert.equal(passes(report), false);
  }
  for (const text of ['module A { umbrella "dir" }', 'module A { explicit module B { private header "b.h" } textual header "c.h" }', 'module A {}']) {
    assert.equal(clangModule(text), 'A', text);
  }
  for (const text of ['', 'module', 'module A', 'module A {', 'module A { header }', 'module A { link "z" }', 'module A { link framework "Security" }',
    'framework module A {}', 'extern module A "x.modulemap"', 'module A { requires objc }', 'module A { header "../../Other/x.h" }',
    'module A { header "/etc/x.h" }', 'module A { export B }', 'module * {}', 'module A [system {}', 'module A { umbrella }', 'module A {} }',
    'module A.B {}', 'module A { header "a.h" { size 1 } }', 'module A { explicit header "a.h" }', 'module A { /* open', 'module A { ' + 'module B { '.repeat(40)]) {
    assert.equal(clangModule(text), undefined, text);
  }
});

test('C forms that cannot be fully analyzed keep failing closed', t => {
  const cases: readonly [RegExp, Files][] = [
    [/mixes Swift and C/u, { 'Sources/CLib/a.swift': '' }],
    [/module map/u, { 'Sources/CLib/include/module.modulemap': 'module Renamed { header "CLib.h" }' }],
    [/assembly/iu, { 'Sources/CLib/fast.S': '#include "x.h"' }],
    [/bad\.c — Unsupported C include/u, { 'Sources/CLib/bad.c': '#include HEADER' }],
    [/bad\.c — Unsupported C include/u, { 'Sources/CLib/bad.c': '#include "/etc/x.h"' }],
    [/bad\.c — Unsupported C include/u, { 'Sources/CLib/bad.c': '#include <../x.h>' }],
    [/bad\.c — Incomplete C/u, { 'Sources/CLib/bad.c': '/* open' }],
    [/no matching target/u, { 'Sources/CLib/bad.c': '#include "gone.h"' }],
    [/Skipped.*C source/u, { 'Sources/CLib/token.c': '#include <Hidden/H.h>' }],
    [/Skipped.*C source/u, { '.gitignore': 'lib.c\n' }],
    [/Skipped.*C source/u, { 'Sources/CLib/big.c': ' '.repeat(4 * 1024 * 1024 + 1) }],
    [/Skipped.*C source/u, { 'Sources/CLib/latin.c': Buffer.from([0x2f, 0x2f, 0xff, 0xfe]) }],
    [/Skipped.*C source/u, { 'Sources/CLib/made.generated.h': '' }],
    [/unsupported.*C build setting/iu, { 'Package.swift': packageText('.target(name: "CLib", cSettings: [.unsafeFlags(["-I../x"])])') }],
    [/a\.c — Import of a SwiftPM target missing/u, { 'Package.swift': packageText('.target(name: "C-Base", publicHeadersPath: "public"), .target(name: "Other")'),
      'Sources/Other/a.c': '#include <base.h>' }],
    [/a\.c — Import of a SwiftPM target missing/u, { 'Package.swift': packageText('.target(name: "C-Base", publicHeadersPath: "public"), .target(name: "Other")'),
      'Sources/Other/a.c': '#include "../C-Base/public/base.h"' }],
    [/a\.c — Import of a SwiftPM target missing/u, { 'Package.swift': packageText('.target(name: "C-Base"), .target(name: "Other")'), 'Sources/Other/a.c': '@import C_Base;' }],
    [/Overlapping/u, { 'Package.swift': packageText('.target(name: "CLib"), .target(name: "Inner", path: "Sources/CLib/private")') }],
    [/no unambiguous source directory/u, { 'Package.swift': packageText('.target(name: "HeaderOnly")'), 'Sources/HeaderOnly/include/h.h': '' }],
  ];
  for (const [index, [message, files]] of cases.entries()) {
    const report = analyze(project(t, { ...base, ...files }));
    assert.match(report.warnings.join('\n'), message, String(index));
    assert.equal(passes(report), false, String(index));
    assert.doesNotMatch(JSON.stringify(report), /Hidden/u);
  }
  const linked = project(t, base);
  symlinkSync(join(linked, 'Sources/CLib/lib.c'), join(linked, 'Sources/CLib/alias.c'));
  assert.equal(passes(analyze(linked)), false);
});

test('a C target reaches Swift through its generated header and never loops on include cycles', t => {
  const report = analyze(project(t, {
    'Package.swift': packageText('.target(name: "Core"), .target(name: "Obj", dependencies: ["Core"])'),
    'Sources/Core/a.swift': '', 'Sources/Obj/a.h': '#include "b.h"', 'Sources/Obj/b.h': '#include "a.h"',
    'Sources/Obj/a.mm': '#import "Core-Swift.h"\n#import "a.h"\n#import <Other/Other-Swift.h>',
  }));
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(report.cycles, []);
  assert.deepEqual(report.edges.filter(edge => edge.from.endsWith('.mm')).map(edge => [edge.kind, edge.to, edge.specifier]),
    [['local', 'Sources/Core', 'Core-Swift.h'], ['external', 'Other', 'Other/Other-Swift.h']]);
});

test('C import scanning ignores comments and strings, keeps line numbers and stays linear', () => {
  const warnings = new Set<string>();
  const text = '// #include "no1.h"\r\n/* #include "no2.h"\n@import No3; */\nconst char *s = "@import No4; // \\" #include <no5.h>";\n'
    + 'const char *r = R"x(\n#include "no6.h"\n)x";\n#  include \\\n  "yes.h"\n%:include <a//b.h>\n#include_next <next.h>\n  @import Yes.Sub ;\nchar c = \'"\';\n#import <last.h>';
  assert.deepEqual([...clangImports(text, warnings)].map(item => [item.line, item.form, item.path]), [
    [8, 'quote', 'yes.h'], [10, 'angle', 'a//b.h'], [11, 'angle', 'next.h'], [12, 'module', 'Yes'], [14, 'angle', 'last.h']]);
  assert.deepEqual([...warnings], []);
  const spaced = '# /* a */ include <WorkshopHost/H.h>\nCOLOR"(a) b";\n#include <kept.h>\nauto s = u8R"(\n#include <no.h>\n)";\n'
    + '#pragma clang module import Pragma.Sub\n@ import Spaced;\n@import/* a */Commented;\n@import // why\n  Wrapped;\n';
  assert.deepEqual([...clangImports(spaced, warnings)].map(item => [item.line, item.path]), [
    [1, 'WorkshopHost/H.h'], [3, 'kept.h'], [7, 'Pragma'], [8, 'Spaced'], [9, 'Commented'], [10, 'Wrapped']]);
  assert.deepEqual([...warnings], []);
  for (const hidden of ['#pragma clang module load X', '_Pragma("clang module import X")', '@import "X";', '#include /* open']) {
    const found = new Set<string>();
    assert.deepEqual([...clangImports(hidden, found)], []);
    assert.ok(found.size, hidden);
  }
  const start = performance.now();
  for (const unit of ['# /* */ */', '#/**/', '@/**/', '#pragma clang ', '/*', '"', '#include ', 'R"(', '# ', '@import ', '\\\n', "'"]) [...clangImports(unit.repeat(380_000 / unit.length), warnings)];
  assert.ok(performance.now() - start < 4_000);
});

test('many C targets and includes resolve without a search per target', t => {
  const names = Array.from({ length: 900 }, (_, index) => 'T' + index);
  const files: Record<string, string> = { 'Package.swift': packageText(names.map((name, index) =>
    '.target(name: "' + name + '", dependencies: [' + (index ? '"T' + (index - 1) + '"' : '') + '])').join(', ')) };
  for (const name of names) files['Sources/' + name + '/a.c'] = '#include <x/absent.h>\n'.repeat(10);
  const root = project(t, files);
  const start = performance.now();
  assert.equal(analyze(root).truncated, false);
  assert.ok(performance.now() - start < 5_000);
});
