import { posix } from 'node:path';
import type { DependencyEdge, Reference } from './analysis-languages.mts';
import { goPackagePath } from './analysis-go.mts';
import type { ClangFile, Inventory, Source } from './analysis-scan.mts';
import { clangImports, clangModule, type ClangImport } from './clang-syntax.mts';
import { excludedPath } from './reviewed-source.mts';
import { moduleName, parseSwiftManifest, type SwiftCondition, type SwiftDependency, type SwiftLinkerSetting, type SwiftManifest, type SwiftProduct,
  type SwiftResource, type SwiftTarget } from './swift-manifest.mts';
import { swiftImports, swiftTokens } from './swift-syntax.mts';

export interface SwiftTargetInfo { readonly name: string; readonly path: string }
/** Linker settings and resources that one manifest target declares. */
export interface SwiftTargetSettings {
  readonly target: string;
  readonly linkerSettings: readonly SwiftLinkerSetting[];
  readonly resources: readonly SwiftResource[];
}
export interface SwiftFileInfo {
  readonly swiftTarget?: SwiftTargetInfo;
  readonly swiftPackage?: string;
  /** Products declared by this manifest. */
  readonly swiftProducts?: readonly SwiftProduct[];
  /** Targets in this manifest that declare linker settings or resources. */
  readonly swiftSettings?: readonly SwiftTargetSettings[];
}
type Destination =
  | { readonly kind: 'local'; readonly path: string }
  | { readonly kind: 'external' }
  | { readonly kind: 'unresolved'; readonly reason: NonNullable<DependencyEdge['resolutionReason']> };
interface Module {
  readonly target: SwiftTarget;
  readonly info: SwiftTargetInfo | undefined;
  readonly imports: Map<string, Destination>;
  destination: Destination;
}
interface PackageScope {
  readonly path: string;
  readonly manifest: SwiftManifest;
  readonly modules: Map<string, Module>;
  readonly dependencies: Map<string, Destination>;
  readonly products: Map<string, Destination>;
}

const external: Destination = { kind: 'external' };
const missing: Destination = { kind: 'unresolved', reason: 'missing' };
const unsupported: Destination = { kind: 'unresolved', reason: 'unsupported' };
const undeclared = 'Import of a SwiftPM target missing from the target dependencies';

// All destinations are keys in the admitted inventory. Never open a path from Swift code.
function destination(base: string, path: string, sibling: boolean, warnings: Set<string>): Destination {
  const key = posix.join(base, path).replace(/\/$/u, '');
  if (!path || path.length > 512 || /^(?:\/|~|[A-Za-z]:)|[\x00-\x1f\\]/u.test(path)
    || key === '..' || key.startsWith('../') || (sibling ? path.replace(/^(?:\.\.\/)+/u, '') : path).split('/').includes('..')) {
    warnings.add('Unsafe or escaping SwiftPM path limits analysis');
    return unsupported;
  }
  return excludedPath(key) ? { kind: 'unresolved', reason: 'excluded' } : { kind: 'local', path: key };
}

function targetDirectory(target: SwiftTarget): string {
  const parent = target.kind === 'testTarget' ? 'Tests' : target.kind === 'plugin' ? 'Plugins' : 'Sources';
  return target.path ?? parent + '/' + target.name;
}

interface Origin { readonly owner?: SwiftTargetInfo | undefined; readonly swiftPackage?: string | undefined; readonly condition?: SwiftCondition | undefined;
  /** Name of an external dependency when it differs from the specifier. */
  readonly external?: string | undefined }
function reference(from: string, line: number, specifier: string, target: Destination, { owner, swiftPackage, condition, external }: Origin = {}): Reference {
  const site = { from, line, ...(owner ? { swiftTarget: owner } : {}), ...(swiftPackage ? { swiftPackage } : {}),
    ...(condition ? { swiftCondition: condition } : {}) };
  const resolved: DependencyEdge = target.kind === 'local' ? { ...site, kind: 'local', specifier, to: target.path }
    : target.kind === 'external' ? { ...site, kind: 'external', to: external ?? specifier, ...(external && external !== specifier ? { specifier } : {}) }
    : { ...site, kind: 'unresolved', to: specifier, specifier, resolutionReason: target.reason };
  return { line, specifier, call: false, resolved };
}

// A package's target names are visible only in its own scope. Establish ownership
// before resolving references, so traversal order cannot affect sibling packages.
export class SwiftPackages {
  readonly #scopes = new Map<string, PackageScope>();
  readonly #owners = new Map<string, Module>();
  readonly #declarations = new Map<string, Reference[]>();
  readonly #warnings: Set<string>;
  #diagnostics = 0;
  readonly #directories = new Map<string, Module>();
  readonly #headers = new Map<string, Module>();
  /** Modules by the path other targets use to include their public headers. */
  readonly #publicHeaders = new Map<string, Module[]>();
  // Files arrive grouped by target. Keep one result, because a set per target grows quadratically.
  #reached: { readonly from: Module; readonly modules: ReadonlySet<Module> } | undefined;
  readonly #clang: Source[] = [];

  constructor({ sources, skippedDirectories, clangFiles, clangSource }: Inventory, warnings: Set<string>) {
    this.#warnings = warnings;
    const files = sources.filter(source => source.language === 'Swift');
    let remaining = 10_000;
    for (const file of files) {
      if (file.path !== file.swiftManifest) continue;
      const issues = new Set<string>();
      const manifest = parseSwiftManifest(swiftTokens(file.text, issues), issues);
      this.#report(file, issues);
      remaining -= manifest.packages.length + manifest.targets.length + manifest.products.length;
      for (const { dependencies, linkerSettings, resources, headerPaths } of manifest.targets) {
        remaining -= dependencies.length + (linkerSettings?.length ?? 0) + (resources?.length ?? 0) + (headerPaths?.length ?? 0);
      }
      for (const product of manifest.products) remaining -= product.targets.length;
      if (remaining < 0) {
        warnings.add('SwiftPM declaration limit reached');
        break;
      }
      this.#scopes.set(file.path, { path: file.path, manifest, modules: new Map(), dependencies: new Map(), products: new Map() });
    }
    for (const scope of this.#scopes.values()) this.#index(scope);
    if (!this.#scopes.size) return;
    for (const file of sources) {
      const go = goPackagePath(file.path);
      const colliding = go && this.#directories.get(go);
      if (colliding) {
        colliding.destination = unsupported;
        warnings.add('SwiftPM target shares its directory with a Go package');
      }
    }
    for (const path of skippedDirectories) {
      let dir = posix.dirname(path);
      while (!this.#directories.has(dir) && dir !== '.') dir = posix.dirname(dir);
      if (this.#directories.has(dir)) warnings.add('Skipped directory or link in a SwiftPM target limits analysis');
    }
    for (const file of files) {
      if (!file.swiftManifest || file.swiftManifest === file.path) continue;
      const scope = this.#scopes.get(file.swiftManifest);
      if (!scope) continue;
      const owner = this.#owner(scope, file.path);
      if (!owner) warnings.add('Swift source outside recognized SwiftPM targets limits module resolution');
      if (owner?.info && owner.destination !== unsupported) {
        owner.destination = { kind: 'local', path: owner.info.path };
        this.#owners.set(file.path, owner);
      }
    }
    this.#own(clangFiles, clangSource);
    for (const scope of this.#scopes.values()) this.#products(scope);
    for (const scope of this.#scopes.values()) this.#resolve(scope);
  }

  /** C-family files that belong to a target. */
  get clangSources(): readonly Source[] { return this.#clang; }

  #owner(scope: PackageScope, path: string): Module | undefined {
    let owner: Module | undefined;
    let dir = path;
    do {
      dir = posix.dirname(dir);
      const candidate = this.#directories.get(dir);
      if (candidate && scope.modules.get(moduleName(candidate.target.name)) === candidate) {
        if (owner) {
          this.#warnings.add('Overlapping SwiftPM target paths limit module resolution');
          owner.destination = candidate.destination = unsupported;
          return undefined;
        }
        owner = candidate;
      }
    } while (dir !== '.');
    return owner;
  }

  // A C target needs a source file. SwiftPM cannot link a target that has only headers,
  // and it rejects a target that mixes Swift with C sources.
  #own(files: readonly ClangFile[], read: Inventory['clangSource']): void {
    const swift = new Set(this.#owners.values());
    const targets = new Map<Module, ClangFile[]>();
    for (const file of files) {
      const scope = this.#scopes.get(file.swiftManifest);
      const owner = scope && this.#owner(scope, file.path);
      if (!owner) continue;
      if (!swift.has(owner)) {
        const members = targets.get(owner);
        if (members) members.push(file);
        else targets.set(owner, [file]);
      } else if (file.kind === 'source' || file.kind === 'assembly') this.#warnings.add('SwiftPM target mixes Swift and C sources');
    }
    for (const [owner, members] of targets) {
      if (!owner.info || owner.destination === unsupported || !members.some(file => file.kind === 'source')) continue;
      owner.destination = { kind: 'local', path: owner.info.path };
      const visible = posix.join(owner.info.path, owner.target.publicHeaders ?? 'include') + '/';
      for (const file of members) {
        if (file.kind === 'assembly') this.#warnings.add('Unsupported assembly source in a C target limits analysis');
        else {
          const source = read(file);
          if (!source) { this.#warnings.add('Skipped, oversized or unreadable C source in a SwiftPM target limits analysis'); continue; }
          // SwiftPM uses only a map in the public header directory. It must keep the target's module name.
          if (file.kind === 'moduleMap' && (file.path !== visible + 'module.modulemap' || clangModule(source.text) !== moduleName(owner.target.name))) {
            this.#warnings.add('Unsupported module map in a C target limits module resolution');
          }
          this.#clang.push(source);
          this.#owners.set(file.path, owner);
          this.#headers.set(file.path, owner);
          if (!file.path.startsWith(visible)) continue;
          const name = file.path.slice(visible.length);
          const providers = this.#publicHeaders.get(name);
          if (providers) providers.push(owner);
          else this.#publicHeaders.set(name, [owner]);
        }
      }
    }
  }

  #report(file: Source, issues: ReadonlySet<string>): void {
    for (const issue of issues) {
      if (++this.#diagnostics <= 32) this.#warnings.add(file.path + ' — ' + issue);
      else this.#warnings.add('Additional Swift diagnostics omitted');
    }
  }

  #index(scope: PackageScope): void {
    const base = posix.dirname(scope.path);
    for (const target of scope.manifest.targets) {
      const name = moduleName(target.name);
      const directory = target.kind === 'binaryTarget' || target.kind === 'systemLibrary' ? unsupported
        : destination(base, targetDirectory(target), false, this.#warnings);
      const info = directory.kind === 'local' ? { name: target.name, path: directory.path } : undefined;
      const item: Module = { target, info, imports: new Map(), destination: info ? missing : directory };
      const previous = scope.modules.get(name);
      const shared = info && this.#directories.get(info.path);
      if (previous || shared) {
        this.#warnings.add('Ambiguous SwiftPM module name or target directory');
        item.destination = unsupported;
        if (previous) previous.destination = unsupported;
        if (shared) shared.destination = unsupported;
      }
      scope.modules.set(name, item);
      if (info) this.#directories.set(info.path, item);
    }
    for (const pkg of scope.manifest.packages) {
      const id = pkg.name.toLowerCase();
      // Preserve distinct remote identities even if two packages export the same module.
      let target: Destination = pkg.path === undefined ? { kind: 'external' } : destination(base, pkg.path, true, this.#warnings);
      if (target.kind === 'local') {
        const path = posix.join(target.path, 'Package.swift');
        target = this.#scopes.has(path) && path !== scope.path ? { kind: 'local', path } : missing;
      }
      scope.dependencies.set(id, scope.dependencies.has(id) ? unsupported : target);
    }
  }

  #namedTarget(scope: PackageScope, name: string): Destination | undefined {
    const local = scope.modules.get(moduleName(name));
    return local?.target.name === name ? local.destination : undefined;
  }

  #products(scope: PackageScope): void {
    for (const product of scope.manifest.products) {
      const targets = product.targets.map(name => this.#namedTarget(scope, name) ?? missing);
      const duplicate = scope.products.has(product.name);
      if (duplicate || targets.some(target => target.kind !== 'local')) {
        this.#warnings.add('Ambiguous or unresolved SwiftPM product declaration');
      }
      scope.products.set(product.name, !duplicate && targets.length === 1 ? targets[0] ?? missing : unsupported);
    }
  }

  #dependency(scope: PackageScope, dep: SwiftDependency): Destination {
    if (dep.kind !== 'product') {
      const local = this.#namedTarget(scope, dep.name);
      if (local || dep.kind === 'target') return local ?? missing;
    }
    if (!dep.package) {
      // Unqualified dependencies need one provable provider. A remote package
      // has no inspected product list and cannot establish uniqueness.
      let match: Destination | undefined;
      for (const pkg of scope.dependencies.values()) {
        if (pkg.kind !== 'local') return missing;
        const product = this.#scopes.get(pkg.path)?.products.get(dep.name);
        if (!product) continue;
        if (match) return unsupported;
        match = product;
      }
      return match ?? missing;
    }
    const pkg = scope.dependencies.get(dep.package.toLowerCase());
    if (pkg?.kind !== 'local') return pkg ?? missing;
    return this.#scopes.get(pkg.path)?.products.get(dep.name) ?? missing;
  }

  #resolve(scope: PackageScope): void {
    const declarations: Reference[] = [];
    this.#declarations.set(scope.path, declarations);
    for (const pkg of scope.manifest.packages) {
      declarations.push(reference(scope.path, pkg.line, pkg.name, scope.dependencies.get(pkg.name.toLowerCase()) ?? missing));
    }
    for (const target of scope.manifest.targets) {
      const owner = scope.modules.get(moduleName(target.name));
      if (owner?.destination.kind !== 'local') this.#warnings.add('SwiftPM target has no unambiguous source directory');
      for (const dep of target.dependencies) {
        const resolved = this.#dependency(scope, dep);
        declarations.push(reference(scope.path, dep.line, dep.name, resolved, { owner: owner?.info, swiftPackage: dep.package, condition: dep.condition }));
        const imported = resolved.kind === 'local' ? this.#directories.get(resolved.path)?.target.name : dep.name;
        if (!imported || !owner) continue;
        const name = moduleName(imported);
        const previous = owner.imports.get(name) ?? scope.modules.get(name)?.destination;
        if (previous === unsupported || (previous && previous !== resolved && previous.kind !== 'unresolved' && resolved.kind !== 'unresolved')) {
          this.#warnings.add('Ambiguous SwiftPM dependency and module name');
          owner.imports.set(name, unsupported);
        } else owner.imports.set(name, resolved);
      }
    }
  }

  // Follow declared target dependencies, including products of local packages.
  #reachable(from: Module): ReadonlySet<Module> {
    if (this.#reached?.from === from) return this.#reached.modules;
    const seen = new Set<Module>([from]);
    this.#reached = { from, modules: seen };
    for (const module of seen) {
      for (const target of module.imports.values()) {
        const next = target.kind === 'local' ? this.#directories.get(target.path) : undefined;
        if (next) seen.add(next);
      }
    }
    return seen;
  }

  // SwiftPM builds imports of transitive dependencies. Without any declared path the build
  // fails or depends on target order, so keep the edge as evidence and warn.
  #module(scope: PackageScope | undefined, owner: Module | undefined, name: string, issues: Set<string>): Destination {
    const local = scope?.modules.get(name);
    const declared = owner?.imports.get(name);
    if (owner && local?.destination.kind === 'local' && !declared && !this.#reachable(owner).has(local)) issues.add(undeclared);
    return declared === unsupported ? unsupported : local?.destination ?? declared ?? external;
  }

  // Search the including directory, the target's own header paths, then public headers of its dependencies.
  // An undefined result is an include inside the same target, which is not a dependency.
  #header(file: Source, scope: PackageScope, owner: Module, targetPath: string, { form, path }: ClangImport, issues: Set<string>): Destination | undefined {
    if (path.length > 512 || /^(?:\/|[A-Za-z]:)|[\x00-\x1f\\]/u.test(path) || (form === 'angle' && posix.normalize(path).startsWith('..'))) {
      issues.add('Unsupported C include syntax skipped');
      return undefined;
    }
    const reachable = this.#reachable(owner);
    const providers = this.#publicHeaders.get(posix.normalize(path)) ?? [];
    const roots = [...(form === 'quote' ? [posix.dirname(file.path)] : []),
      ...(owner.target.headerPaths ?? []).map(dir => posix.join(targetPath, dir))];
    const target = roots.map(dir => this.#headers.get(posix.join(dir, path))).find(module => module !== undefined)
      ?? providers.find(module => module === owner) ?? providers.find(module => reachable.has(module))
      ?? providers.find(module => scope.modules.get(moduleName(module.target.name)) === module);
    if (target) {
      if (target === owner) return undefined;
      if (!reachable.has(target)) issues.add(undeclared);
      return target.destination;
    }
    const generated = /^(?:.*\/)?([^/]+)-Swift\.h$/u.exec(path)?.[1];
    if (generated && scope.modules.has(generated)) return this.#module(scope, owner, generated, issues);
    return form === 'quote' ? missing : external;
  }

  info(file: Source): SwiftFileInfo {
    const manifest = this.#scopes.get(file.path)?.manifest;
    const swiftPackage = manifest?.name;
    const swiftProducts = manifest?.products.length ? manifest.products : undefined;
    const swiftSettings = manifest?.targets.filter(target => target.linkerSettings || target.resources)
      .map(({ name, linkerSettings = [], resources = [] }): SwiftTargetSettings => ({ target: name, linkerSettings, resources }));
    const owner = this.#owners.get(file.path);
    const swiftTarget = owner?.destination.kind === 'local' ? owner.info : undefined;
    return { ...(swiftPackage ? { swiftPackage } : {}), ...(swiftProducts ? { swiftProducts } : {}),
      ...(swiftSettings?.length ? { swiftSettings } : {}), ...(swiftTarget ? { swiftTarget } : {}) };
  }

  *references(file: Source): Generator<Reference> {
    const scope = file.swiftManifest && file.path !== file.swiftManifest ? this.#scopes.get(file.swiftManifest) : undefined;
    const owner = this.#owners.get(file.path);
    const issues = new Set<string>();
    const { swiftTarget } = this.info(file);
    if (file.language !== 'Swift') {
      if (!scope || !owner || !swiftTarget) return;
      for (const include of clangImports(file.text, issues)) {
        const target = include.form === 'module' ? this.#module(scope, owner, include.path, issues)
          : this.#header(file, scope, owner, swiftTarget.path, include, issues);
        // A framework or package header names its module first, as in <Foundation/NSObject.h>.
        if (target) yield reference(file.path, include.line, include.path, target, { owner: swiftTarget, external: include.path.split('/')[0] });
      }
      this.#report(file, issues);
      return;
    }
    for (const ref of swiftImports(swiftTokens(file.text, issues), issues)) {
      yield reference(file.path, ref.line, ref.specifier, this.#module(scope, owner, ref.specifier, issues), { owner: swiftTarget });
    }
    this.#report(file, issues);
    yield* this.#declarations.get(file.path) ?? [];
  }
}
