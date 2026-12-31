import type { KnowledgeReport, KnowledgeGraph } from '../lib/knowledge-types.mts';
import { disclosure, el, list, section } from './components.ts';

function details(body: HTMLElement, label: string, values: readonly string[]): void {
  if (values.length) body.append(el('p', 'caption', label + ' · ' + values.join(', ')));
}

function configuration(graph: KnowledgeGraph): HTMLElement {
  const body = el('div');
  details(body, 'Registered resolvers', graph.resolvers);
  details(body, 'Configuration issues', graph.issues);
  body.append(el('h3', '', 'Bindings'), list(graph.bindings, b => {
    const row = el('article');
    row.append(el('h3', '', b.stage + ' · ' + b.id), el('code', '', b.contribution),
      el('p', '', 'Inherited from ' + b.origin + ' · ' + (b.covered ? 'Covered' : 'Blocked')));
    details(row, 'Needs attention', b.issues);
    details(row, 'Required operations', b.operations);
    details(row, 'Required dimensions', b.mandatory);
    details(row, 'Permissions including dependencies', b.requiredPermissions);
    details(row, 'Excluded', b.exclusions);
    details(row, 'Compatible candidates', b.candidates);
    return row;
  }, 'No configured bindings.'));
  body.append(el('h3', '', 'Contributions'), list(graph.contributions, c => {
    const row = el('article');
    row.append(el('h3', '', c.provider + ' ' + c.version), el('code', '', c.id),
      el('p', '', 'Owner ' + c.owner + ' · Contract range ' + c.versionRange));
    if (c.parent) row.append(el('p', '', 'Nested under ' + c.parent));
    details(row, 'Needs attention', c.issues);
    details(row, 'Operations', c.operations);
    details(row, 'Dependencies', c.dependencies);
    details(row, 'Dimensions', c.dimensions);
    details(row, 'Required permissions', c.permissions);
    details(row, 'Kinds', c.kinds);
    if (c.health) row.append(el('p', '', 'Health · ' + c.health));
    if (c.latencyMs !== undefined) row.append(el('p', '', 'Latency · ' + c.latencyMs + ' ms'));
    return row;
  }, 'No declared contributions.'));
  return body;
}

export function knowledgeReview(report: KnowledgeReport): HTMLElement {
  const body = section('Project knowledge', report.contract + ' · ' + report.version + ' · Read-only inspection');
  if (report.proposed) {
    body.append(el('h3', '', 'Proposed impact'), list(report.changes, change =>
      el('p', '', change.stage + ' · ' + change.id + ' · ' + change.action
        + (change.lostCoverage ? ' · Coverage lost' : '')), 'No affected bindings.'),
      disclosure('Proposed configuration', configuration(report.proposed)));
  }
  body.append(configuration(report.current));
  return body;
}
