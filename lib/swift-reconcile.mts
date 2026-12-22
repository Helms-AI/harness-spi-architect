// Compare a static scan with records from a finished build. Pure data in, findings out.
// Collecting the records runs the manifest and compiler, so it lives in test/qualify-swift.mts.
import type { Analysis, Evidence } from './analysis.mts';
import type { SwiftProduct } from './swift-manifest.mts';

export interface FileImports { readonly file: string; readonly modules: readonly string[] }
export interface LinkedProduct { readonly product: string; readonly modules: readonly string[] }
/** A build setting that can add imports or link inputs no source scan can see. */
export interface BuildSetting { readonly target: string; readonly kind: string; readonly value: string }
export interface SwiftBuildEvidence {
  readonly clean: boolean;
  readonly isolated: boolean;
  readonly toolchain: string;
  readonly products: readonly SwiftProduct[];
  /** Package source files passed to the compiler. */
  readonly compiled: readonly string[];
  /** Direct imports the compiler reports for each file in the active configuration. */
  readonly imports: readonly FileImports[];
  readonly linker: readonly LinkedProduct[];
  /** Product files and resource bundles in the build output directory. */
  readonly staged: readonly string[];
  readonly settings: readonly BuildSetting[];
}
export type ReconcileRule = 'scan' | 'build' | 'products' | 'compiled' | 'imports' | 'linker' | 'staged' | 'settings';
export interface ReconcileFinding { readonly rule: ReconcileRule; readonly detail: string }
export interface Reconciliation {
  readonly ok: boolean;
  readonly toolchain: string;
  readonly findings: readonly ReconcileFinding[];
  /** Scanned imports the compiler did not use in this configuration. */
  readonly inactive: readonly Evidence[];
}

const root = 'Package.swift';
function moduleName(name: string): string {
  return name.replace(/[^\p{L}\p{N}_]/gu, '_').replace(/^[0-9]/u, '_');
}
function productKey({ name, kind, targets }: SwiftProduct): string {
  return kind + ' ' + name + ' [' + [...targets].sort().join(', ') + ']';
}

export function reconcileSwift(scan: Analysis, build: SwiftBuildEvidence): Reconciliation {
  const findings: ReconcileFinding[] = [];
  const inactive: Evidence[] = [];
  const add = (rule: ReconcileRule, detail: string): void => { findings.push({ rule, detail }); };
  function compare(rule: ReconcileRule, label: string, expected: Iterable<string>, actual: Iterable<string>): void {
    const wanted = new Set(expected);
    const found = new Set(actual);
    for (const item of wanted) if (!found.has(item)) add(rule, label + ' missing from the build: ' + item);
    for (const item of found) if (!wanted.has(item)) add(rule, label + ' missing from the scan: ' + item);
  }
  const report = (): Reconciliation => ({ ok: !findings.length, toolchain: build.toolchain, findings, inactive });

  const manifest = scan.files.find(file => file.path === root);
  if (scan.ok === false || scan.truncated || !manifest?.swiftPackage) {
    add('scan', scan.warnings.join('. ') || 'The scan has no root Package.swift');
    return report();
  }
  if (!build.clean || !build.isolated) add('build', 'The records must come from a clean, isolated build');

  for (const { target, kind, value } of build.settings) add('settings', target + ' sets ' + kind + ' ' + value + ', which the scan does not cover');

  const members: string[] = [];
  const names = new Map<string, string>();
  for (const { path, swiftTarget } of scan.files) {
    if (!swiftTarget) continue;
    members.push(path);
    names.set(swiftTarget.path, swiftTarget.name);
  }
  const paths = new Map([...names].map(([path, name]) => [name, path]));

  const declared = manifest.swiftProducts ?? [];
  // SwiftPM creates a product for an executable target that no declared product covers.
  const implicit = build.products.filter(({ name, kind, targets }) => kind === 'executable' && targets.length === 1
    && targets[0] === name && paths.has(name) && !declared.some(item => item.targets.includes(name)));
  compare('products', 'Product', [...declared, ...implicit].map(productKey), build.products.map(productKey));
  compare('compiled', 'Source', members, build.compiled);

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

  // Every linked module must be reachable from the product's targets in the static graph.
  const outgoing = new Map<string, string[]>();
  for (const edge of scan.edges) {
    if (edge.kind !== 'local' || !edge.swiftTarget) continue;
    outgoing.set(edge.swiftTarget.path, [...outgoing.get(edge.swiftTarget.path) ?? [], edge.to]);
  }
  const linker = new Map(build.linker.map(item => [item.product, item.modules]));
  const products = [...declared, ...implicit];
  for (const product of products) {
    const linked = linker.get(product.name);
    if (!linked) { add('linker', 'No linker record for ' + product.name); continue; }
    const reached = new Set<string>();
    const work = [...names].filter(([, name]) => product.targets.includes(name)).map(([path]) => path);
    for (let path = work.pop(); path !== undefined; path = work.pop()) {
      if (reached.has(path)) continue;
      reached.add(path);
      work.push(...outgoing.get(path) ?? []);
    }
    compare('linker', 'Linker input for ' + product.name, [...names].filter(([path]) => reached.has(path)).map(([, name]) => moduleName(name)), linked);
  }

  const { swiftPackage } = manifest;
  const bundles = new Set([...names.values()].map(name => swiftPackage + '_' + name + '.bundle'));
  compare('staged', 'Staged file', products.map(({ name, kind }) => kind === 'library' ? 'lib' + name + '.a' : name),
    build.staged.filter(file => !bundles.has(file)));
  return report();
}
