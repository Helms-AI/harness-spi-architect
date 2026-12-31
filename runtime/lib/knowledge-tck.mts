import { isDeepStrictEqual } from 'node:util';
import { KNOWLEDGE_BEHAVIOR, type KnowledgeCase } from '../catalog/src/knowledge-behavior.mts';
import type { KnowledgeFixture, KnowledgeRead, KnowledgeReply } from '../catalog/src/knowledge-behavior.mts';
export type { KnowledgeFixture, KnowledgeRead, KnowledgeReply } from '../catalog/src/knowledge-behavior.mts';
export { KNOWLEDGE_BEHAVIOR, KNOWLEDGE_BEHAVIOR_PATH } from '../catalog/src/knowledge-behavior.mts';

export interface KnowledgeObservation {
  readonly learning: number;
  readonly commands: number;
  readonly publications: number;
  readonly persisted: string;
}

export interface KnowledgeProbe {
  readonly signal: AbortSignal;
  readonly dispatch: (providerId: string) => void;
}

export interface KnowledgeSubject {
  readonly invoke: (request: KnowledgeRead, probe: KnowledgeProbe) => Promise<KnowledgeReply>;
  readonly snapshot: () => KnowledgeObservation | Promise<KnowledgeObservation>;
}

export type KnowledgeFactory = (fixture: KnowledgeFixture) => KnowledgeSubject;

export interface KnowledgeFailure {
  readonly id: string;
  readonly attempt: number;
  readonly reason: 'routing' | 'reply' | 'budget' | 'state' | 'adapter';
}

export interface KnowledgeReport {
  readonly ok: boolean;
  readonly attempts: number;
  readonly failures: readonly KnowledgeFailure[];
}

export interface KnowledgeRunOptions {
  /** Independent watchdog for an unresponsive harness. This never counts as the expected provider timeout. */
  readonly attemptTimeoutMs?: number;
}

function ordered(reply: KnowledgeReply): KnowledgeReply {
  if (reply.kind !== 'result') return reply;
  const cards = reply.result.cards.toSorted((a, b) => a.ref.localeCompare(b.ref, 'en'));
  return { ...reply, result: { ...reply.result, cards } };
}

async function checkRead(
  subject: KnowledgeSubject, vector: KnowledgeCase, controller: AbortController,
): Promise<KnowledgeFailure['reason'] | undefined> {
  const dispatches: string[] = [];
  const before = structuredClone(await subject.snapshot());
  controller.signal.throwIfAborted();
  if (vector.interruption === 'before-dispatch') controller.abort();
  const reply = await subject.invoke(structuredClone(vector.request), {
    signal: controller.signal,
    dispatch: id => {
      dispatches.push(id);
      if (vector.interruption === 'deadline-at-dispatch') controller.abort(new DOMException('Deadline', 'TimeoutError'));
    },
  });
  const after = await subject.snapshot();
  if (!isDeepStrictEqual(before, after)) return 'state';
  if (!isDeepStrictEqual(dispatches, vector.dispatches)) return 'routing';
  if (reply.kind === 'result' && Buffer.byteLength(JSON.stringify(reply.result)) > vector.request.params.maxTokens) {
    return 'budget';
  }
  if (!isDeepStrictEqual(ordered(reply), ordered(vector.expected))) return 'reply';
  return undefined;
}

/** Run only against isolated adapters. Results contain case IDs and failure classes, never returned card content. */
export async function runKnowledgeConformance(
  create: KnowledgeFactory, options: KnowledgeRunOptions = {},
): Promise<KnowledgeReport> {
  const failures: KnowledgeFailure[] = [];
  let attempts = 0;
  for (const vector of KNOWLEDGE_BEHAVIOR.cases) {
    const fixture = structuredClone({ ...KNOWLEDGE_BEHAVIOR.fixture, ...vector.setup });
    let subject: KnowledgeSubject | undefined;
    for (let attempt = 1; attempt <= vector.repeat; attempt++) {
      attempts++;
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        subject ??= create(fixture);
        const watchdog = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Adapter did not finish'));
            controller.abort();
          }, options.attemptTimeoutMs ?? 5000);
        });
        const reason = await Promise.race([watchdog, checkRead(subject, vector, controller)]);
        if (reason) failures.push({ id: vector.id, attempt, reason });
      } catch {
        failures.push({ id: vector.id, attempt, reason: 'adapter' });
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  return { ok: failures.length === 0, attempts, failures };
}
