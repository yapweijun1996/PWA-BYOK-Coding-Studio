import type { SearchEngine } from './dispatcher';
import type { ContextParams, ContextPlan, DeriveResult, LogEvent, RepairResult, ValidateResult } from '../session/types';

interface DiffPreview {
  added: number;
  removed: number;
  unified: string;
  error?: string;
}

export interface RetryParams {
  code: string;
  /** Retries already made for this request. */
  attempt: number;
  retryAfterMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}
export type RetryDecision =
  | { ok: true; retry: boolean; delayMs: number; reason: 'RETRY' | 'NOT_RETRYABLE' | 'RETRIES_EXHAUSTED' | 'RETRY_AFTER_TOO_LONG' }
  | { ok: false; code: string; message: string };

type Operations = {
  grep: { input: Parameters<SearchEngine['grep']>[0]; output: Awaited<ReturnType<SearchEngine['grep']>> };
  diff: { input: { old: string; new: string }; output: DiffPreview };
  session_validate: { input: LogEvent[]; output: ValidateResult };
  session_derive: { input: LogEvent[]; output: DeriveResult };
  session_repair: { input: { events: LogEvent[]; now: number }; output: RepairResult };
  retry_decision: { input: RetryParams; output: RetryDecision };
  session_plan: { input: { events: LogEvent[]; params: ContextParams }; output: ContextPlan };
};

export class WasmTools implements SearchEngine {
  private worker?: Worker;
  private nextId = 0;
  private fail?: (error: Error) => void;
  private queue: Promise<unknown> = Promise.resolve();

  grep(input: Operations['grep']['input'], signal?: AbortSignal) {
    return this.call('grep', input, signal);
  }

  diff(oldText: string, newText: string, signal?: AbortSignal) {
    return this.call('diff', { old: oldText, new: newText }, signal);
  }

  sessionValidate(events: LogEvent[], signal?: AbortSignal) {
    return this.call('session_validate', events, signal);
  }

  sessionDerive(events: LogEvent[], signal?: AbortSignal) {
    return this.call('session_derive', events, signal);
  }

  sessionRepair(events: LogEvent[], now: number, signal?: AbortSignal) {
    return this.call('session_repair', { events, now }, signal);
  }

  retryDecision(params: RetryParams, signal?: AbortSignal) {
    return this.call('retry_decision', params, signal);
  }

  sessionPlan(events: LogEvent[], params: ContextParams, signal?: AbortSignal) {
    return this.call('session_plan', { events, params }, signal);
  }

  dispose() {
    this.fail?.(new Error('WASM worker closed'));
    this.worker?.terminate();
    this.worker = undefined;
  }

  // Reads may run concurrently in the agent, but the worker handles one request at a time: calls wait their turn.
  // A request that is cancelled replaces the worker so expensive WASM work cannot delay the next request.
  private call<K extends keyof Operations>(
    op: K, payload: Operations[K]['input'], signal?: AbortSignal,
  ): Promise<Operations[K]['output']> {
    const turn = this.queue.then(() => this.run(op, payload, signal), () => this.run(op, payload, signal));
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private async run<K extends keyof Operations>(
    op: K, payload: Operations[K]['input'], signal?: AbortSignal,
  ): Promise<Operations[K]['output']> {
    signal?.throwIfAborted();
    const worker = this.worker ??= new Worker(new URL('../tools.worker.js', import.meta.url), { type: 'module' });
    const id = ++this.nextId;
    try {
      return await new Promise<Operations[K]['output']>((resolve, reject) => {
        const abort = () => finish(new Error('WASM request cancelled'), true);
        const timeout = setTimeout(() => finish(new Error('WASM request timed out'), true), 15_000);
        const clean = () => {
          clearTimeout(timeout);
          signal?.removeEventListener('abort', abort);
          worker.onmessage = worker.onerror = worker.onmessageerror = null;
          this.fail = undefined;
        };
        const finish = (error: Error, terminate: boolean) => {
          clean();
          if (terminate) this.dispose();
          reject(error);
        };
        this.fail = (error) => finish(error, false);
        worker.onmessage = ({ data }) => {
          if (data.id !== id) return;
          if (!data.ok) {
            finish(new Error(data.error), true);
            return;
          }
          clean();
          resolve(data.result);
        };
        worker.onerror = (event) => {
          event.preventDefault();
          finish(new Error(event.message || 'WASM worker failed'), true);
        };
        worker.onmessageerror = () => finish(new Error('Invalid WASM worker message'), true);
        signal?.addEventListener('abort', abort, { once: true });
        try {
          worker.postMessage({ id, op, payload });
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)), true);
        }
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  }
}
