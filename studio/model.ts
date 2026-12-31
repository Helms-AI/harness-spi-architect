import { goPackagePath } from '../lib/analysis-go.mts';
import type { ContractSite } from '../lib/contract-evidence.mts';
import type { KnowledgeReport } from '../lib/knowledge-types.mts';
import type { CycleReview, DependencyEdge as Edge, SourceFile as FileInfo } from '../lib/analysis.mts';
export type { Edge, FileInfo };

// Validate the projection consumed by the view at both JSON and MCP boundaries.
export interface Evidence { file: string; line: number; symbol: string }
interface Integration { name: string; kind: string; evidence: Evidence[] }
interface Candidate {
  id: string; title: string; rationale: string; score: number; evidence: Evidence[];
  action?: 'reuse' | 'review' | 'propose';
}
export interface Snapshot {
  knowledge?: KnowledgeReport;
  reviewedSources?: readonly string[];
  contractSites?: readonly ContractSite[];
  processCalls?: readonly Evidence[];
  cycleReviews?: readonly CycleReview[];
  files: FileInfo[]; edges: Edge[]; cycles: string[][]; recommendations: Candidate[];
  integrations: Integration[]; languages: string[]; frameworks: string[]; warnings: string[]; truncated: boolean;
  diagrams: { dependencies: string; context: string };
}

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string');
const fields = (value: unknown): value is { [key: string]: unknown } =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const entries = (value: unknown, check: (item: { [key: string]: unknown }) => boolean): boolean =>
  Array.isArray(value) && value.every(item => fields(item) && check(item));
const location = (e: { [key: string]: unknown }): boolean =>
  typeof e.file === 'string' && Number.isSafeInteger(e.line) && typeof e.symbol === 'string';
const evidence = (value: unknown): boolean => entries(value, location);
const swiftManifest = /(^|\/)Package\.swift$/u;
const swiftName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && !/[\x00-\x1f/\\]/u.test(value);
const targetLanguages = new Set(['Swift', 'C', 'C++', 'Objective-C', 'Objective-C++']);
const swiftTarget = (value: unknown): value is NonNullable<FileInfo['swiftTarget']> =>
  fields(value) && swiftName(value.name) && typeof value.path === 'string'
    && (value.path === '.' || (!/^[A-Za-z]:/u.test(value.path)
      && value.path.split('/').every(part => swiftName(part) && part !== '.' && part !== '..')));

function knowledgeGraph(value: unknown): boolean {
  return fields(value) && strings(value.resolvers) && strings(value.issues)
    && entries(value.contributions, c => typeof c.id === 'string' && typeof c.provider === 'string'
      && typeof c.version === 'string' && typeof c.versionRange === 'string' && typeof c.owner === 'string'
      && typeof c.settingsSchemaRef === 'string' && (c.failure === 'deny-required' || c.failure === 'omit-optional')
      && (c.parent === undefined || typeof c.parent === 'string')
      && (c.health === undefined || (typeof c.health === 'string' && ['healthy', 'degraded', 'unavailable'].includes(c.health)))
      && (c.latencyMs === undefined || Number.isFinite(c.latencyMs))
      && strings(c.operations) && strings(c.permissions) && strings(c.dependencies) && strings(c.dimensions)
      && strings(c.kinds) && strings(c.issues))
    && entries(value.bindings, b => typeof b.id === 'string' && typeof b.origin === 'string' && typeof b.stage === 'string'
      && typeof b.contribution === 'string' && typeof b.covered === 'boolean' && strings(b.issues)
      && strings(b.operations) && strings(b.mandatory) && strings(b.exclusions) && strings(b.candidates)
      && strings(b.requiredPermissions));
}

function knowledge(value: unknown): boolean {
  return fields(value) && value.contract === 'project-knowledge@0.1' && value.version === '0.1.0'
    && knowledgeGraph(value.current) && (value.proposed === undefined || knowledgeGraph(value.proposed))
    && entries(value.changes, c => typeof c.id === 'string' && typeof c.stage === 'string'
      && typeof c.lostCoverage === 'boolean' && typeof c.action === 'string'
      && ['disable', 'replace', 'upgrade', 'rollback', 'remove', 'rebind', 'add'].includes(c.action));
}

export function isSnapshot(data: unknown): data is Snapshot {
  return fields(data) && strings(data.languages) && strings(data.frameworks) && strings(data.warnings)
    && (data.knowledge === undefined || knowledge(data.knowledge))
    && (data.reviewedSources === undefined || (strings(data.reviewedSources) && data.reviewedSources.length <= 64))
    && typeof data.truncated === 'boolean' && Array.isArray(data.cycles) && data.cycles.every(strings)
    && (data.contractSites === undefined || entries(data.contractSites, s => location(s)
      && typeof s.contract === 'string' && (s.kind === 'identifier' || s.kind === 'registration' || s.kind === 'provider'
        || s.kind === 'test' || s.kind === 'consumer' || s.kind === 'event')))
    && (data.processCalls === undefined || evidence(data.processCalls))
    && (data.cycleReviews === undefined || entries(data.cycleReviews, r => strings(r.members)
      && typeof r.containsStaticCycle === 'boolean' && evidence(r.dynamicImports) && evidence(r.typeImports)))
    && fields(data.diagrams) && typeof data.diagrams.dependencies === 'string' && typeof data.diagrams.context === 'string'
    && entries(data.files, f => typeof f.path === 'string' && typeof f.language === 'string' && Number.isSafeInteger(f.lines)
      && (f.swiftPackage === undefined || (f.language === 'Swift' && swiftName(f.swiftPackage) && swiftManifest.test(f.path)))
      && (f.swiftTarget === undefined || (targetLanguages.has(f.language) && swiftTarget(f.swiftTarget)
        && (f.swiftTarget.path === '.' || f.path.startsWith(f.swiftTarget.path + '/')))))
    && entries(data.edges, e => typeof e.from === 'string' && typeof e.to === 'string' && Number.isSafeInteger(e.line)
      && (e.swiftTarget === undefined || swiftTarget(e.swiftTarget))
      && (e.swiftPackage === undefined || (swiftName(e.swiftPackage) && swiftManifest.test(e.from)))
      && (e.specifier === undefined || typeof e.specifier === 'string')
      && (e.dynamic === undefined || typeof e.dynamic === 'boolean')
      && (e.typeOnly === undefined || typeof e.typeOnly === 'boolean')
      && (e.targetOnly === undefined || (e.kind === 'local' && (e.targetOnly === 'asset' || e.targetOnly === 'protected')))
      && (e.resolutionReason === undefined || e.resolutionReason === 'excluded'
        || e.resolutionReason === 'unsupported' || e.resolutionReason === 'missing')
      && (e.kind === 'local' || e.kind === 'external' || e.kind === 'unresolved'))
    && entries(data.recommendations, c => typeof c.id === 'string' && typeof c.title === 'string'
      && (c.action === undefined || c.action === 'reuse' || c.action === 'review' || c.action === 'propose')
      && typeof c.rationale === 'string' && Number.isFinite(c.score) && evidence(c.evidence))
    && entries(data.integrations, i => typeof i.name === 'string' && typeof i.kind === 'string' && evidence(i.evidence));
}

export type Neighbourhood = { incoming: Edge[]; outgoing: Edge[] } & (
  | { kind: 'file'; file: FileInfo; packagePath: string | undefined }
  | { kind: 'package'; members: FileInfo[]; swiftTarget: FileInfo['swiftTarget'] }
);

// Only scanned files establish Go packages and Swift targets. Keep declaration
// edges on Package.swift as well as the target they describe.
export function dependencyGraph(report: Pick<Snapshot, 'files' | 'edges'>): ReadonlyMap<string, Neighbourhood> {
  const graph = new Map<string, Neighbourhood>();
  for (const file of report.files) {
    const packagePath = file.language === 'Go' ? goPackagePath(file.path) : file.swiftTarget?.path;
    graph.set(file.path, { kind: 'file', file, packagePath, incoming: [], outgoing: [] });
    if (!packagePath) continue;
    const owner = graph.get(packagePath);
    if (owner?.kind === 'package') owner.members.push(file);
    else graph.set(packagePath, { kind: 'package', members: [file], swiftTarget: file.swiftTarget, incoming: [], outgoing: [] });
  }
  for (const edge of report.edges) {
    const source = graph.get(edge.from);
    source?.outgoing.push(edge);
    if (source?.kind === 'file') {
      const target = source.file.swiftTarget ?? edge.swiftTarget;
      const path = source.packagePath ?? edge.swiftTarget?.path;
      const owner = path && graph.get(path);
      if (owner && owner.kind === 'package' && owner.swiftTarget?.name === target?.name) owner.outgoing.push(edge);
    }
    if (edge.kind === 'local') graph.get(edge.to)?.incoming.push(edge);
  }
  return graph;
}
