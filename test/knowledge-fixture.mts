import type { Descriptor, KnowledgeInput } from '../lib/knowledge-types.mts';

export const zone = 'sample.org/orbit';
export const root = 'sample.org/index';
export const leaf = 'sample.org/search';
export const spare = 'other.org/search';
export const sibling = 'sample.org/history';
const ops = ['describe', 'lookup', 'expand'];
export function descriptor(id: string): Descriptor {
  return {
    id, owner: 'publisher', versionRange: '^0.1.0', dependencies: [],
    dimensions: [zone], kinds: ['sample.org/decision'], operations: [...ops],
    permissions: ['sample.org/read'], settingsSchemaRef: 'settings-v1', health: 'healthy', failure: 'deny-required',
  };
}
type Editable<T> = { -readonly [Key in keyof T]: Editable<T[Key]> };
export interface Configuration extends Editable<KnowledgeInput> {
  contract: string;
  version: string;
}
export function configuration(): Configuration {
  return {
    contract: 'project-knowledge@0.1', version: '0.1.0', resolvers: [zone],
    providers: [
      { id: 'primary', version: '1.2.0', contributions: [{ ...descriptor(root), operations: ['describe'] }, descriptor(leaf), descriptor(sibling)] },
      { id: 'backup', version: '1.0.0', contributions: [descriptor(spare)] },
    ],
    parents: [{ child: leaf, parent: root }], disabled: [],
    bindings: [
      { id: 'source', stage: 'retrieval', origin: 'team', contribution: leaf, mandatory: [zone], exclusions: [], operations: ['lookup'] },
      { id: 'archive', stage: 'history', origin: 'project', contribution: sibling, mandatory: [zone], exclusions: [], operations: ['expand'] },
    ],
    observations: [{ id: leaf, latencyMs: 12345 }],
  };
}
