// Compare a static scan with records from a finished build. Pure data in, findings out.
// Collecting the records runs the manifest and compiler, so it lives in test/qualify-swift.mts.
import type { Analysis, Evidence } from './analysis.mts';
import { clangType } from './clang-syntax.mts';
import { moduleName, type SwiftCondition, type SwiftProduct, type SwiftResource } from './swift-manifest.mts';

export interface FileImports { readonly file: string; readonly modules: readonly string[] }
export interface LinkedProduct { readonly product: string; readonly modules: readonly string[] }
/** Package headers and target modules the compiler read for one C-family source, directly or not. */
export interface ClangIncludes { readonly file: string; readonly headers: readonly string[]; readonly modules: readonly string[] }
/** A build setting that can add imports or link inputs. */
export interface BuildSetting { readonly target: string; readonly kind: string; readonly value: string; readonly condition?: SwiftCondition }
export interface BuildResource extends Omit<SwiftResource, 'line'> { readonly target: string }
export interface BuildCondition { readonly target: string; readonly dependency: string; readonly condition: SwiftCondition }
export interface SwiftBuildEvidence {
  readonly clean: boolean;
  readonly isolated: boolean;
  readonly toolchain: string;
  /** SwiftPM's lowercase platform name, such as macos. */
  readonly platform: string;
  readonly configuration: string;
  readonly products: readonly SwiftProduct[];
  /** Names of test targets. */
  readonly tests: readonly string[];
  /** Package source files passed to the compiler. */
  readonly compiled: readonly string[];
  /** Direct imports the compiler reports for each file in the active configuration. */
  readonly imports: readonly FileImports[];
  readonly includes: readonly ClangIncludes[];
  readonly linker: readonly LinkedProduct[];
  /** Product files and resource bundles in the build output directory. */
  readonly staged: readonly string[];
  readonly settings: readonly BuildSetting[];
  readonly resources: readonly BuildResource[];
  readonly conditions: readonly BuildCondition[];
}
export type ReconcileRule = 'scan' | 'build' | 'products' | 'compiled' | 'imports' | 'linker' | 'staged' | 'settings' | 'resources' | 'conditions';
export interface ReconcileFinding { readonly rule: ReconcileRule; readonly detail: string }
export interface Reconciliation {
  readonly ok: boolean;
  readonly toolchain: string;
  readonly findings: readonly ReconcileFinding[];
  /** Scanned imports the compiler did not use in this configuration. */
  readonly inactive: readonly Evidence[];
  /** Targets left out of this build because every dependency on them has an inactive or undecided condition. */
  readonly skipped: readonly string[];
}

const root = 'Package.swift';
function productKey({ name, kind, targets }: SwiftProduct): string {
  return kind + ' ' + name + ' [' + [...targets].sort().join(', ') + ']';
}

function when({ platforms = [], configuration = '', traits = [] }: SwiftCondition = {}): string {
  return ' when [' + [[...platforms].sort().join(' '), configuration, [...traits].sort().join(' ')].join('; ') + ']';
}
// Trait selection is not in the build records, so a trait condition that could hold stays undecided.
function active({ platforms, configuration, traits }: SwiftCondition, build: SwiftBuildEvidence): boolean | undefined {
  if ((platforms && !platforms.includes(build.platform)) || (configuration && configuration !== build.configuration)) return false;
  return traits ? undefined : true;
}
const linked = new Set(['linkedLibrary', 'linkedFramework']);

export function reconcileSwift(scan: Analysis, build: SwiftBuildEvidence): Reconciliation {
  const findings: ReconcileFinding[] = [];
  const inactive: Evidence[] = [];
  const skipped: string[] = [];
  const add = (rule: ReconcileRule, detail: string): void => { findings.push({ rule, detail }); };
  function compare(rule: ReconcileRule, label: string, expected: Iterable<string>, actual: Iterable<string>): void {
    const wanted = new Set(expected);
    const found = new Set(actual);
    for (const item of wanted) if (!found.has(item)) add(rule, label + ' missing from the build: ' + item);
    for (const item of found) if (!wanted.has(item)) add(rule, label + ' missing from the scan: ' + item);
  }
  const report = (): Reconciliation => ({ ok: !findings.length, toolchain: build.toolchain, findings, inactive, skipped });

  const manifest = scan.files.find(file => file.path === root);
  if (scan.ok === false || scan.truncated || !manifest?.swiftPackage) {
    add('scan', scan.warnings.join('. ') || 'The scan has no root Package.swift');
    return report();
  }
  if (!build.clean || !build.isolated) add('build', 'The records must come from a clean, isolated build');

  for (const { target, kind, value } of build.settings) {
    if (!linked.has(kind)) add('settings', target + ' sets ' + kind + ' ' + value + ', which the scan does not cover');
  }
  const declaredSettings = manifest.swiftSettings ?? [];
  compare('settings', 'Linker setting', declaredSettings.flatMap(({ target, linkerSettings }) => linkerSettings
    .flatMap(({ kind, name, condition }) => name ? [target + ' ' + kind + ' ' + name + when(condition)] : [])),
  build.settings.filter(({ kind }) => linked.has(kind)).map(({ target, kind, value, condition }) => target + ' ' + kind + ' ' + value + when(condition)));
  compare('resources', 'Resource', declaredSettings.flatMap(({ target, resources }) => resources.map(({ rule, path }) => target + ' ' + rule + ' ' + path)),
    build.resources.map(({ target, rule, path }) => target + ' ' + rule + ' ' + path));
  compare('conditions', 'Dependency condition', scan.edges.flatMap(edge => edge.from === root && edge.swiftCondition && edge.swiftTarget
    ? [edge.swiftTarget.name + ' ' + (edge.specifier ?? edge.to) + when(edge.swiftCondition)] : []),
  build.conditions.map(({ target, dependency, condition }) => target + ' ' + dependency + when(condition)));

  // A manifest dependency is always linked unless its condition is inactive or undecided. Imports may be.
  const possible = new Map<string, Set<string>>();
  const certain = new Map<string, Set<string>>();
  for (const edge of scan.edges) {
    if (edge.kind !== 'local' || !edge.swiftTarget) continue;
    for (const graph of edge.from === root && active(edge.swiftCondition ?? {}, build) ? [possible, certain] : [possible]) {
      const targets = graph.get(edge.swiftTarget.path);
      if (targets) targets.add(edge.to);
      else graph.set(edge.swiftTarget.path, new Set([edge.to]));
    }
  }
  function reach(graph: ReadonlyMap<string, ReadonlySet<string>>, from: Iterable<string>): ReadonlySet<string> {
    const reached = new Set(from);
    for (const path of reached) for (const next of graph.get(path) ?? []) reached.add(next);
    return reached;
  }

  const names = new Map<string, string>();
  const owners = new Map<string, string>();
  for (const { path, swiftTarget } of scan.files) {
    if (!swiftTarget) continue;
    names.set(swiftTarget.path, swiftTarget.name);
    owners.set(path, swiftTarget.path);
  }
  const paths = new Map([...names].map(([path, name]) => [name, path]));

  const declared = manifest.swiftProducts ?? [];
  // SwiftPM leaves out a target when only an inactive condition leads to it.
  const conditional = new Set(scan.edges.flatMap(edge => edge.swiftCondition && !active(edge.swiftCondition, build) && edge.kind === 'local' ? [edge.to] : []));
  const always = reach(certain, [...names].filter(([path, name]) => !conditional.has(path)
    || declared.some(item => item.targets.includes(name))).map(([path]) => path));
  const built = new Set(build.compiled.map(file => owners.get(file)));
  for (const [path, name] of names) if (!always.has(path) && !built.has(path)) skipped.push(name);
  const absent = new Set(skipped.map(name => paths.get(name)));
  const members: string[] = [];
  const clang = new Map<string, string>();
  for (const [path, target] of owners) {
    const kind = clangType(path)?.kind;
    if (absent.has(target)) continue;
    if (kind === 'source') clang.set(path, target);
    else if (!kind) members.push(path);
  }

  // SwiftPM creates a product for an executable target that no declared product covers.
  const implicit = build.products.filter(({ name, kind, targets }) => kind === 'executable' && targets.length === 1
    && targets[0] === name && paths.has(name) && !declared.some(item => item.targets.includes(name)));
  compare('products', 'Product', [...declared, ...implicit].map(productKey), build.products.map(productKey));
  compare('compiled', 'Source', [...members, ...clang.keys()], build.compiled);

  const imports = new Map(build.imports.map(item => [item.file, new Set(item.modules)]));
  for (const path of members) {
    const active = imports.get(path);
    if (!active) { add('imports', 'No compiler import record for ' + path); continue; }
    const scanned = scan.edges.filter(edge => edge.from === path);
    const known = new Set(scanned.map(edge => edge.specifier ?? edge.to));
    for (const name of active) if (!known.has(name)) add('imports', path + ' imports ' + name + ' in the build but not in the scan');
    for (const edge of scanned) {
      const symbol = edge.specifier ?? edge.to;
      if (!active.has(symbol)) inactive.push({ file: path, line: edge.line, symbol });
    }
  }

  // Compiler records for C sources include indirect headers, so check them against the reachable targets.
  const includes = new Map(build.includes.map(item => [item.file, item]));
  for (const [path, target] of clang) {
    const record = includes.get(path);
    if (!record) { add('imports', 'No compiler include record for ' + path); continue; }
    const reached = reach(possible, [target]);
    for (const header of record.headers) {
      const owner = owners.get(header);
      if (!owner || !reached.has(owner)) add('imports', path + ' reads ' + header + ' in the build but not in the scan');
    }
    for (const name of record.modules) {
      const owner = paths.get(name);
      if (!owner || !reached.has(owner)) add('imports', path + ' reads module ' + name + ' in the build but not in the scan');
    }
  }

  const linker = new Map(build.linker.map(item => [item.product, item.modules]));
  const products = [...declared, ...implicit];
  for (const product of products) {
    const actual = linker.get(product.name);
    if (!actual) { add('linker', 'No linker record for ' + product.name); continue; }
    const start = [...names].filter(([, name]) => product.targets.includes(name)).map(([path]) => path);
    const modules = (graph: typeof possible): string[] => {
      const reached = reach(graph, start);
      return [...names].filter(([path]) => reached.has(path)).map(([, name]) => moduleName(name));
    };
    const required = modules(certain);
    const optional = new Set(modules(possible).filter(name => !required.includes(name)));
    compare('linker', 'Linker input for ' + product.name, required, actual.filter(name => !optional.has(name)));
  }

  // SwiftPM stages one bundle for each target with resources. Test targets build in their own directory.
  const { swiftPackage } = manifest;
  const bundles = declaredSettings.filter(({ target, resources }) => resources.length && !build.tests.includes(target) && !skipped.includes(target))
    .map(({ target }) => swiftPackage + '_' + target + '.bundle');
  compare('staged', 'Staged file', [...products.map(({ name, kind }) => kind === 'library' ? 'lib' + name + '.a' : name), ...bundles], build.staged);
  return report();
}
