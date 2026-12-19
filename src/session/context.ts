// Context management host side (HARNESS-REFERENCE-PLAN Phase C). The Rust engine plans (`session_plan`);
// this file performs the plan: it appends the events, asks the model for a summary, and re-derives the history.
import type { SessionDb } from './db';
import type { DeriveOk, SessionEngine } from './open';
import type { SessionRecorder } from './recorder';
import type { ContextParams, ContextPlan, LogEvent, LogMessage } from './types';

export interface ModelLimits {
  window: number;
  maxTokens: number;
}

export type ContextEngine = SessionEngine & {
  sessionPlan(events: LogEvent[], params: ContextParams, signal?: AbortSignal): Promise<ContextPlan>;
};

export type Summarize = (span: LogMessage[], signal?: AbortSignal) => Promise<string>;

export interface ManageOptions {
  db: SessionDb;
  recorder: SessionRecorder;
  engine: ContextEngine;
  sessionId: string;
  limits: ModelLimits;
  /** `overflow`: the provider refused the request, so compact even if the estimate looked fine. */
  reason: 'pressure' | 'overflow';
  extraTokens?: number;
  summarize: Summarize;
  signal?: AbortSignal;
}

export interface ManageResult {
  derived: DeriveOk;
  pruned: number;
  compactions: number;
  /** Why a compaction was not applied (the model failed, or the span could not be summarised). */
  problem?: string;
}

/** Cheap estimate for text the engine has not seen yet (a pending user message). Matches the engine's four characters per token. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 4) + 4;

const OVERFLOW = /context[_ ]length|context window|maximum context|too many tokens|prompt is too long|input is too long/i;
/** One place that recognises a provider's "request too large" answer (Phase D replaces this with the failure-code mapper). */
export const isContextOverflow = (message: string | undefined) => !!message && OVERFLOW.test(message);

// Pruning is cheap and repeats until nothing is left to prune. One summary per call: summarising a summary again
// loses detail, and if one summary is not enough the next request compacts again with newer evidence.
const MAX_ROUNDS = 3;

export async function manageContext(o: ManageOptions): Promise<ManageResult> {
  let pruned = 0;
  let compactions = 0;
  let problem: string | undefined;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    o.signal?.throwIfAborted();
    const events = await o.db.loadEvents(o.sessionId);
    const plan = await o.engine.sessionPlan(events, {
      window: o.limits.window, maxTokens: o.limits.maxTokens, extraTokens: o.extraTokens, force: o.reason === 'overflow' && compactions === 0,
    }, o.signal);
    if (!plan.ok) throw new Error(`Context plan failed (${plan.code}): ${plan.message}`);
    if (plan.action === 'none') {
      if (plan.reason === 'NOTHING_TO_COMPACT' && o.reason === 'overflow') problem = 'The conversation is too short to compact';
      break;
    }
    if (plan.action === 'prune') {
      await o.recorder.record({ type: 'context/prune', data: { seqs: plan.seqs } });
      pruned += plan.seqs.length;
      continue;
    }
    await o.recorder.record({ type: 'compaction/start', data: { reason: o.reason, firstSeq: plan.firstSeq, lastSeq: plan.lastSeq } });
    let summary: string;
    try {
      summary = await o.summarize(plan.messages, o.signal);
    } catch (error) {
      await o.recorder.record({ type: 'compaction/end', data: { outcome: 'cancelled' } });
      if (o.signal?.aborted) throw error;
      problem = error instanceof Error ? error.message : String(error);
      break;
    }
    await o.recorder.record({ type: 'compaction/end', data: { outcome: 'applied', summary } });
    compactions++;
    break;
  }
  await o.recorder.flush();
  const events = await o.db.loadEvents(o.sessionId);
  const derived = await o.engine.sessionDerive(events);
  if (!derived.ok) throw new Error(`Session cannot be derived (${derived.code}): ${derived.message}`);
  return { derived, pruned, compactions, problem };
}

// ---------- summary request ----------

export const SUMMARY_SYSTEM = 'You are a conversation summarizer for a coding agent. Summarize the conversation below so the agent can '
  + 'continue the work without it. Keep the user goals, decisions, files read or changed (with paths), results, errors and open tasks. '
  + 'Do not invent anything. Reply with the summary only.';

const RESULT_CLIP = 1500;

const textOf = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.flatMap((p) => p && typeof p === 'object' && (p as { type?: string }).type === 'text' ? [String((p as { text?: unknown }).text ?? '')] : []).join('\n') : '';

/** Plain-text rendering of a span for the summary request. Tool output is clipped: the summary needs outcomes, not file bodies. */
export function renderTranscript(messages: LogMessage[]): string {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const calls = (Array.isArray(m.content) ? m.content : [])
        .filter((p): p is { name: string; arguments: unknown } => !!p && (p as { type?: string }).type === 'toolCall')
        .map((p) => `[called ${p.name} ${JSON.stringify(p.arguments)}]`);
      return ['Assistant:', textOf(m.content), ...calls].filter(Boolean).join('\n');
    }
    if (m.role === 'toolResult') {
      const text = textOf(m.content);
      return `Tool result (${String(m.toolName ?? 'tool')}${m.isError ? ', error' : ''}):\n${text.length > RESULT_CLIP ? text.slice(0, RESULT_CLIP) + ' [clipped]' : text}`;
    }
    return `${m.role === 'user' ? 'User' : 'System note'}:\n${textOf(m.content)}`;
  }).join('\n\n');
}

interface SummaryModels<M> {
  completeSimple(model: M, context: { systemPrompt: string; messages: { role: 'user'; content: string; timestamp: number }[] }, options?: Record<string, unknown>): Promise<{
    stopReason: string; errorMessage?: string; content: { type: string; text?: string }[];
  }>;
}

/** Summarises with the session's own model and options (the key stays in the host). */
export function modelSummarizer<M>(models: SummaryModels<M>, model: M, opts: Record<string, unknown>, maxTokens: number): Summarize {
  return async (span, signal) => {
    const reply = await models.completeSimple(model, {
      systemPrompt: SUMMARY_SYSTEM,
      messages: [{ role: 'user', content: renderTranscript(span), timestamp: Date.now() }],
    }, { ...opts, signal, maxTokens: Math.min(maxTokens, 1500) });
    if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw new Error(reply.errorMessage || 'The summary request failed');
    const text = reply.content.flatMap((p) => p.type === 'text' && p.text ? [p.text] : []).join('\n').trim();
    if (!text) throw new Error('The summary was empty');
    return text;
  };
}
