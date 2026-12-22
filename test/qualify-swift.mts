#!/usr/bin/env node
// Maintainer check. Unlike analyze, this RUNS the package manifest and compiler, in a temporary copy.
import { spawnSync } from 'node:child_process';
import { cpSync, globSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { analyze } from '../lib/analysis.mts';
import type { SwiftProduct } from '../lib/swift-manifest.mts';
import { reconcileSwift, type BuildSetting, type FileImports, type LinkedProduct, type Reconciliation, type SwiftBuildEvidence } from '../lib/swift-reconcile.mts';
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

// Read the evaluated manifest. The scanner does not report these settings.
const opaque = new Set(['define', 'linkedLibrary', 'linkedFramework', 'unsafeFlags']);
function settings(text: string): BuildSetting[] {
  const manifest: unknown = JSON.parse(text);
  if (!object(manifest) || !Array.isArray(manifest.targets)) throw new Error('Unexpected SwiftPM manifest');
  return manifest.targets.flatMap((target: unknown): BuildSetting[] => {
    if (!object(target) || typeof target.name !== 'string' || !Array.isArray(target.settings)) throw new Error('Unexpected SwiftPM target');
    const { name } = target;
    return target.settings.flatMap((item: unknown): BuildSetting[] => {
      if (!object(item) || !object(item.kind)) throw new Error('Unexpected SwiftPM setting');
      return Object.entries(item.kind).filter(([kind]) => opaque.has(kind)).map(([kind, detail]) => {
        const value = object(detail) ? detail._0 : undefined;
        return { target: name, kind, value: typeof value === 'string' ? value : JSON.stringify(value ?? null) };
      });
    });
  });
}

function hasTests(text: string): boolean {
  const description: unknown = JSON.parse(text);
  return object(description) && Array.isArray(description.targets)
    && description.targets.some((target: unknown) => object(target) && target.type === 'test');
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
  if (hasTests(describe)) {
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
      return dirname(path) === output ? [basename(path, '.o')] : targets.map(target => target.replace(/\W/gu, '_'));
    });
    return [{ product: name, modules: [...new Set(linked)].sort() }];
  });
  const staged = readdirSync(output).filter(name => !/\.(?:o|swiftmodule)$/u.test(name) && name !== 'PackageFrameworks').sort();
  return { clean: true, isolated: true, toolchain, products: built, compiled: [...compiled].sort(), imports, linker, staged,
    settings: settings(run('swift', ['package', ...flags, 'dump-package'])) };
}

function qualify(source: string): { readonly report: Reconciliation; readonly evidence?: SwiftBuildEvidence } {
  if (!lstatSync(source).isDirectory()) throw new Error('--root must be a directory');
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'architect-swift-build-')));
  try {
    const root = join(temp, 'package');
    cpSync(source, root, { recursive: true, filter: path => !skipped.has(basename(path)) && !lstatSync(path).isSymbolicLink() });
    const scan = analyze(root);
    const blank = { clean: false, isolated: false, toolchain: 'not run', products: [], compiled: [], imports: [], linker: [], staged: [], settings: [] };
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
