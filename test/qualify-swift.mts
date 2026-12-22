#!/usr/bin/env node
// Maintainer check. Unlike analyze, this RUNS the package manifest and compiler, in a temporary copy.
import { spawnSync } from 'node:child_process';
import { cpSync, globSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { analyze } from '../lib/analysis.mts';
import { clangType } from '../lib/clang-syntax.mts';
import { moduleName, type SwiftCondition, type SwiftProduct } from '../lib/swift-manifest.mts';
import { reconcileSwift, type BuildCondition, type BuildResource, type BuildSetting, type ClangIncludes, type FileImports, type LinkedProduct, type Reconciliation, type SwiftBuildEvidence } from '../lib/swift-reconcile.mts';
import { object } from '../lib/workspace.mts';

type Run = (command: string, args: readonly string[]) => string;
const skipped = new Set(['.build', '.swiftpm', '.git', 'node_modules']);

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}
function products(text: string): SwiftProduct[] {
  const description: unknown = JSON.parse(text);
  if (!object(description) || !Array.isArray(description.products)) throw new Error('Unexpected SwiftPM package description');
  return description.products.map((item: unknown): SwiftProduct => {
    if (!object(item) || typeof item.name !== 'string' || !strings(item.targets) || !object(item.type)) throw new Error('Unexpected SwiftPM product');
    const kind = (['library', 'executable', 'plugin'] as const).find(key => object(item.type) && key in item.type);
    if (!kind) throw new Error('Unsupported SwiftPM product type');
    return { name: item.name, kind, targets: item.targets };
  });
}

function when(value: unknown): SwiftCondition | undefined {
  if (!object(value)) return undefined;
  const { platformNames, config, traits } = value;
  return {
    ...(strings(platformNames) && platformNames.length ? { platforms: [...platformNames].sort() } : {}),
    ...(typeof config === 'string' ? { configuration: config } : {}),
    ...(strings(traits) && traits.length ? { traits: [...traits].sort() } : {}),
  };
}

// Read the evaluated manifest. These settings can add imports or link inputs.
interface Declared { readonly settings: BuildSetting[]; readonly resources: BuildResource[]; readonly conditions: BuildCondition[] }
const opaque = new Set(['define', 'linkedLibrary', 'linkedFramework', 'unsafeFlags']);
function declared(text: string): Declared {
  const manifest: unknown = JSON.parse(text);
  if (!object(manifest) || !Array.isArray(manifest.targets)) throw new Error('Unexpected SwiftPM manifest');
  const result: Declared = { settings: [], resources: [], conditions: [] };
  for (const item of manifest.targets) {
    const target: unknown = item;
    if (!object(target) || typeof target.name !== 'string' || !Array.isArray(target.settings) || !Array.isArray(target.resources)
      || !Array.isArray(target.dependencies)) throw new Error('Unexpected SwiftPM target');
    const { name } = target;
    for (const setting of target.settings) {
      if (!object(setting) || !object(setting.kind)) throw new Error('Unexpected SwiftPM setting');
      const condition = when(setting.condition);
      for (const [kind, detail] of Object.entries(setting.kind)) {
        if (!opaque.has(kind)) continue;
        const value = object(detail) ? detail._0 : undefined;
        result.settings.push({ target: name, kind, value: typeof value === 'string' ? value : JSON.stringify(value ?? null), ...(condition ? { condition } : {}) });
      }
    }
    for (const resource of target.resources) {
      const rule = object(resource) && object(resource.rule) ? (['process', 'copy', 'embedInCode'] as const).find(key => object(resource.rule) && key in resource.rule) : undefined;
      if (!object(resource) || !rule || typeof resource.path !== 'string') throw new Error('Unexpected SwiftPM resource');
      result.resources.push({ target: name, rule, path: resource.path });
    }
    for (const dependency of target.dependencies) {
      // Each entry is one key, such as byName, with the name first and the condition last.
      const [values] = object(dependency) ? Object.values(dependency) : [];
      if (!Array.isArray(values) || typeof values[0] !== 'string') throw new Error('Unexpected SwiftPM dependency');
      const condition = when(values.at(-1));
      if (condition) result.conditions.push({ target: name, dependency: values[0], condition });
    }
  }
  return result;
}

function testTargets(text: string): string[] {
  const description: unknown = JSON.parse(text);
  if (!object(description) || !Array.isArray(description.targets)) throw new Error('Unexpected SwiftPM package description');
  return description.targets.flatMap((target: unknown) => object(target) && target.type === 'test' && typeof target.name === 'string' ? [target.name] : []);
}

// File lists quote or escape paths that contain spaces. The temporary paths used here never do.
function listed(file: string): string[] {
  return readFileSync(file, 'utf8').split(/\s+/u).filter(Boolean);
}

function collect(root: string, scratch: string, run: Run): SwiftBuildEvidence {
  const flags = ['--package-path', root, '--scratch-path', scratch];
  const toolchain = /Swift version [\w.-]+/u.exec(run('swift', ['--version']))?.[0] ?? 'unknown';
  run('swift', ['build', ...flags]);
  const output = run('swift', ['build', ...flags, '--show-bin-path']).trim();
  const inside = (path: string, parent: string): boolean => resolve(path).startsWith(parent + sep);
  const describe = run('swift', ['package', ...flags, 'describe', '--type', 'json']);
  // Test bundles would mix with the staged products, so tests build in their own directory.
  const tests = scratch + '-tests';
  let modules = output;
  const testNames = testTargets(describe);
  if (testNames.length) {
    const testFlags = ['--package-path', root, '--scratch-path', tests];
    run('swift', ['build', ...testFlags, '--build-tests']);
    modules = run('swift', ['build', ...testFlags, '--show-bin-path']).trim();
  }
  const compiled = new Set<string>();
  for (const build of [scratch, tests]) {
    for (const file of globSync('out/Intermediates.noindex/**/*.SwiftFileList', { cwd: build })) {
      for (const path of listed(join(build, file))) if (!inside(path, build)) compiled.add(relative(root, path).split(sep).join('/'));
    }
  }
  // Clang writes one dependency file for each C-family object. SDK files can come before the source.
  const includes = new Map<string, ClangIncludes>();
  for (const build of [scratch, tests]) {
    for (const file of globSync('out/Intermediates.noindex/*.build/**/*.d', { cwd: build })) {
      const reads = readFileSync(join(build, file), 'utf8').replace(/\\\n/gu, ' ').split(/\s+/u).filter(Boolean);
      const source = reads.find(path => inside(path, root) && clangType(path)?.kind === 'source');
      if (!source) continue;
      const local = (path: string): string => relative(root, path).split(sep).join('/');
      includes.set(local(source), { file: local(source), headers: reads.filter(path => path !== source && inside(path, root)).map(local).sort(),
        modules: [...new Set(reads.flatMap(path => /\/GeneratedModuleMaps\/([^/]+)\.modulemap$/u.exec(path)?.[1] ?? []))].sort() });
    }
  }
  const sdk = run('xcrun', ['--show-sdk-path']).trim();
  const imports = [...compiled].sort().map((file): FileImports => ({ file, modules: [...new Set(run('xcrun',
    ['swiftc', '-frontend', '-emit-imported-modules', '-sdk', sdk, '-I', modules, '-D', 'DEBUG', '-D', 'SWIFT_PACKAGE', join(root, file), '-o', '-'])
    .split('\n').filter(Boolean))].sort() }));
  const built = products(describe);
  const linker = built.flatMap(({ name, targets }): LinkedProduct[] => {
    const lists = globSync(`out/Intermediates.noindex/**/${name}*-p.build/**/${name}.LinkFileList`, { cwd: scratch });
    const [file] = lists;
    if (!file || lists.length !== 1) return [];
    const linked = listed(join(scratch, file)).flatMap(path => {
      if (!inside(path, scratch)) return [path];
      return dirname(path) === output ? [moduleName(basename(path, '.o'))] : targets.map(moduleName);
    });
    return [{ product: name, modules: [...new Set(linked)].sort() }];
  });
  const staged = readdirSync(output).filter(name => !/\.(?:o|swiftmodule)$/u.test(name) && name !== 'PackageFrameworks').sort();
  return { clean: true, isolated: true, toolchain, platform: 'macos', configuration: 'debug', products: built, tests: testNames, compiled: [...compiled, ...includes.keys()].sort(), imports,
    includes: [...includes.values()].sort((a, b) => a.file < b.file ? -1 : 1), linker, staged, ...declared(run('swift', ['package', ...flags, 'dump-package'])) };
}

function qualify(source: string): { readonly report: Reconciliation; readonly evidence?: SwiftBuildEvidence } {
  if (!lstatSync(source).isDirectory()) throw new Error('--root must be a directory');
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'architect-swift-build-')));
  try {
    const root = join(temp, 'package');
    cpSync(source, root, { recursive: true, filter: path => !skipped.has(basename(path)) && !lstatSync(path).isSymbolicLink() });
    const scan = analyze(root);
    const blank = { clean: false, isolated: false, toolchain: 'not run', platform: 'macos', configuration: 'debug', products: [], tests: [], compiled: [], imports: [], includes: [], linker: [], staged: [],
      settings: [], resources: [], conditions: [] };
    if (scan.truncated) return { report: reconcileSwift(scan, blank) };
    // Fetching packages would leave the isolated copy. Check before any manifest runs.
    if (scan.edges.some(edge => edge.from === 'Package.swift' && edge.kind === 'external' && edge.to !== 'PackageDescription'))
      throw new Error('Packages with external dependencies are not supported');
    const home = join(temp, 'home');
    mkdirSync(home);
    const run: Run = (command, args) => {
      const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', timeout: 150_000, maxBuffer: 32 * 1024 * 1024,
        env: { PATH: '/usr/bin:/bin', HOME: home, CFFIXED_USER_HOME: home, TMPDIR: temp } });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(command + ' ' + (args[0] ?? '') + ' failed\n' + (result.stderr + result.stdout).slice(-2_000));
      return result.stdout;
    };
    const evidence = collect(root, join(temp, 'build'), run);
    return { report: reconcileSwift(scan, evidence), evidence };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  const { values } = parseArgs({ options: { root: { type: 'string' } } });
  if (!values.root) throw new Error('Usage: qualify-swift.mts --root <package directory>');
  const { report, evidence } = qualify(resolve(values.root));
  console.log(JSON.stringify({ ...report, ...(evidence ? { evidence } : {}) }));
  if (!report.ok) process.exitCode = 1;
} catch (error: unknown) {
  console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : 'Unexpected failure' }));
  process.exitCode = 1;
}
