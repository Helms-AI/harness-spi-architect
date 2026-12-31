// Host input only. An MCP call cannot select a snapshot or opt into observations.
export interface KnowledgeSource {
  readonly path: string;
  readonly compare?: string;
  readonly metrics?: string;
}

export interface Descriptor {
  readonly id: string;
  readonly owner: string;
  readonly versionRange: string;
  readonly dependencies: string[];
  readonly dimensions: string[];
  readonly kinds: string[];
  readonly operations: string[];
  readonly permissions: string[];
  readonly settingsSchemaRef: string;
  readonly failure: 'deny-required' | 'omit-optional';
  readonly health: 'healthy' | 'degraded' | 'unavailable';
}

export interface Binding {
  readonly id: string;
  readonly stage: string;
  readonly origin: string;
  readonly contribution: string;
  readonly mandatory: string[];
  readonly exclusions: string[];
  readonly operations: string[];
}

export interface Provider {
  readonly id: string;
  readonly version: string;
  readonly contributions: Descriptor[];
}
export interface Parent { readonly child: string; readonly parent: string }
export interface Observation { readonly id: string; readonly latencyMs: number }
export interface KnowledgeInput {
  readonly providers: Provider[];
  readonly bindings: Binding[];
  readonly parents: Parent[];
  readonly disabled: string[];
  readonly resolvers: string[];
  readonly observations: Observation[];
}

export interface Contribution extends Omit<Descriptor, 'health'> {
  readonly provider: string;
  readonly version: string;
  readonly parent?: string;
  readonly issues: string[];
  readonly health?: string;
  readonly latencyMs?: number;
}
export interface StageBinding extends Binding {
  readonly requiredPermissions: string[];
  readonly covered: boolean;
  readonly issues: string[];
  readonly candidates: string[];
}
export interface KnowledgeGraph {
  readonly resolvers: string[];
  readonly contributions: Contribution[];
  readonly bindings: StageBinding[];
  readonly issues: string[];
}
export interface Change {
  readonly id: string;
  readonly stage: string;
  readonly action: 'disable' | 'replace' | 'upgrade' | 'rollback' | 'remove' | 'rebind' | 'add';
  readonly lostCoverage: boolean;
}
export interface KnowledgeReport {
  readonly contract: string;
  readonly version: string;
  readonly current: KnowledgeGraph;
  readonly proposed?: KnowledgeGraph;
  readonly changes: Change[];
}
