import contract from './project-knowledge.json' with { type: 'json' };
import { excludedPath } from './reviewed-source.mts';
import { digest, fields, parse, word, type Workspace } from './workspace.mts';
import { validateOutputSchema } from '../runtime/lib/tck.mts';
import type { ContractJsonSchema } from '../runtime/lib/types.mts';
import { isValidSemver, isValidSemverRange } from '../runtime/lib/semver.mts';

import type { Descriptor, Binding, Provider, Parent, Observation, KnowledgeInput } from './knowledge-types.mts';

const ref = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u;
const name = /^[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9._-]*$/u;
function id(raw: unknown): string { return word(raw, ref, 'reference'); }
function key(raw: unknown): string { return word(raw, name, 'dimension or contribution'); }
function array<T>(raw: unknown, item: (v: unknown) => T): T[] {
  if (!Array.isArray(raw) || raw.length > 64) throw Error('Invalid collection');
  return raw.map(item);
}

// The pinned, published JSON schema is the validation boundary. The runtime validator
// handles strict fields, types, enums, maximum sizes and patterns but omits minItems.
function descriptor(raw: unknown): Descriptor {
  const schema = contract.models.KnowledgeContribution as ContractJsonSchema;
  if (validateOutputSchema(raw, schema).length) throw Error('Invalid descriptor');
  const validated = raw as Descriptor;
  if (!validated.operations.length || !isValidSemverRange(validated.versionRange))
    throw Error('Invalid operations or range');
  return validated;
}
function provider(raw: unknown): Provider {
  const p = fields(raw, ['id', 'version', 'contributions']);
  const version = id(p.version);
  const contributions = array(p.contributions, descriptor);
  if (!isValidSemver(version) || !contributions.length) throw Error('Invalid provider');
  return { id: id(p.id), version, contributions };
}
function binding(raw: unknown): Binding {
  const b = fields(raw, ['id', 'stage', 'origin', 'contribution', 'mandatory', 'exclusions', 'operations']);
  const operations = array(b.operations, id);
  if (!operations.length) throw Error('Missing required operation');
  return { id: id(b.id), stage: id(b.stage), origin: id(b.origin), contribution: key(b.contribution),
    mandatory: array(b.mandatory, key), exclusions: array(b.exclusions, key), operations };
}
function parent(raw: unknown): Parent {
  const p = fields(raw, ['child', 'parent']);
  return { child: key(p.child), parent: key(p.parent) };
}
function observation(raw: unknown): Observation {
  const o = fields(raw, ['id', 'latencyMs']);
  if (typeof o.latencyMs !== 'number' || !Number.isFinite(o.latencyMs) || o.latencyMs < 0)
    throw Error('Invalid observation');
  return { id: key(o.id), latencyMs: o.latencyMs };
}

export function readKnowledge(ws: Workspace, path: string, metrics?: string): KnowledgeInput {
  try {
    if (!path.endsWith('.json') || excludedPath(path)) throw Error('Invalid path');
    const text = ws.read(path);
    if (metrics !== undefined && digest(text) !== metrics) throw Error('Snapshot changed');
    const value = fields(parse(text), [
      'contract', 'version', 'providers', 'bindings', 'parents', 'disabled', 'resolvers', 'observations',
    ]);
    if (value.contract !== contract.id || value.version !== contract.version) throw Error('Incompatible channel');
    const providers = array(value.providers, provider);
    if (providers.reduce((n, p) => n + p.contributions.length, 0) > 256) throw Error('Oversized graph');
    return {
      providers, bindings: array(value.bindings, binding), parents: array(value.parents, parent),
      disabled: array(value.disabled, key), resolvers: array(value.resolvers, key),
      observations: metrics ? array(value.observations ?? [], observation) : [],
    };
  } catch {
    // Do not echo errors containing private values or paths.
    throw Error('Invalid knowledge snapshot or observation digest');
  }
}
