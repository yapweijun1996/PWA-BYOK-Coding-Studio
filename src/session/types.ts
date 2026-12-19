// Session log format v1. The Rust engine (crates/studio-core/src/session.rs) and this file describe the same contract.
// Released formats are immutable: change the shape only by adding SESSION_FORMAT_VERSION + 1 and one vN -> vN+1 migration.
// See docs/ARCHITECTURE.md section 11.

export const SESSION_FORMAT_VERSION = 1;

/** A pi-ai / pi-agent-core message (system, user, assistant or toolResult). The engine treats the body as opaque JSON. */
export type LogMessage = { role: 'system' | 'user' | 'assistant' | 'toolResult'; [key: string]: unknown };

export type AgentMode = 'ask' | 'plan' | 'code';
export type TurnEndReason = 'completed' | 'aborted' | 'error' | 'interrupted';
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

export interface EventData {
  'session/start': { format: number; workspaceId: string };
  /** One agent run: from the user's Send to the end of the run. */
  'turn/start': { mode: AgentMode; provider: string; model: string };
  'turn/end': { reason: TurnEndReason };
  /** One model request plus the tools it called (pi-agent-core `turn_start` / `turn_end`). */
  'step/start': Record<string, never>;
  'step/end': Record<string, never>;
  /** The leading system message is logged once, right after session/start. Later ones announce tool or mode changes. */
  'system/message': { message: LogMessage };
  'user/message': { message: LogMessage };
  /** Enters model history. */
  'assistant/message': { message: LogMessage };
  /** An assistant message that ended in `error` or `aborted`. Log only: it never enters model history. */
  'assistant/attempt': { message: LogMessage };
  /** The tool was dispatched. The arguments live in the assistant message. */
  'tool/call': { toolCallId: string; name: string };
  'tool/result': { message: LogMessage };
  'approval/asked': { approvalId: string; tool: string; argsHash: string; revision: number; summary: string };
  'approval/decided': { approvalId: string; outcome: ApprovalOutcome };
  /** Between turns only. Replaces the content of these tool results (event seqs) with a placeholder in the derived history. */
  'context/prune': { seqs: number[] };
  /** Between turns only. Brackets the summary request; the messages of events firstSeq..lastSeq are replaced when it ends applied. */
  'compaction/start': { reason: 'pressure' | 'overflow'; firstSeq: number; lastSeq: number };
  /** `applied` needs a summary. `cancelled` changes nothing (also written by repair for a start that never ended). */
  'compaction/end': { outcome: 'applied'; summary: string } | { outcome: 'cancelled' };
  /**
   * Written with `ignorable: true`: why the next request is a retry. Between turns, after the failed turn's `turn/end`.
   * The failed attempt itself is the preceding `assistant/attempt`.
   */
  /**
   * Written with `ignorable: true`: the model's whole task list (the newest write wins). Not part of model history.
   * The host reads it with `latestTodos`.
   */
  'todo/write': { items: { content: string; status: 'pending' | 'in_progress' | 'completed' }[] };
  'llm/retry': { attempt: number; code: string; status?: number; delayMs: number };
}

export type EventType = keyof EventData;

export type LogEvent<T extends EventType = EventType> = {
  [K in T]: {
    /** Contiguous from 1. */
    seq: number;
    type: K;
    /** Milliseconds since the epoch, supplied by the host. The engine never reads a clock. */
    time: number;
    data: EventData[K];
    /** A reader that does not know this type may skip it. Without this flag it must refuse the session. */
    ignorable?: true;
  };
}[T];

/** What the host passes to append(); the recorder adds `seq` and `time`. */
export type NewEvent<T extends EventType = EventType> = { [K in T]: { type: K; data: EventData[K]; ignorable?: true } }[T];

export type EngineError = {
  ok: false;
  /** FORMAT_TOO_NEW, FORMAT_INVALID, SEQ_GAP, UNKNOWN_EVENT, BAD_EVENT, BAD_NESTING, BAD_JSON. */
  code: string;
  message: string;
  seq?: number;
};

export type ValidateResult = { ok: true; count: number; nextSeq: number } | EngineError;

export interface TurnSummary {
  startSeq: number;
  /** Absent while the turn is open. */
  endSeq?: number;
  mode: AgentMode;
  provider: string;
  model: string;
  /** Absent while the turn is open. */
  reason?: TurnEndReason;
}

export interface OrphanToolCall {
  toolCallId: string;
  name: string;
}

export interface PendingApproval {
  approvalId: string;
  tool: string;
  summary: string;
}

export type DeriveResult =
  | {
      ok: true;
      /** Model history in order: system, user, assistant and toolResult messages. `assistant/attempt` is excluded. */
      messages: LogMessage[];
      turns: TurnSummary[];
      /** Tool calls of derived assistant messages that have no tool result yet. Empty after repair. */
      orphans: OrphanToolCall[];
      /** Approvals asked and not decided. Empty after repair. */
      pendingApprovals: PendingApproval[];
      open: { turn: boolean; step: boolean; compaction?: true };
      /** Number of applied compactions; absent when none. */
      compactions?: number;
      /** Mode of the latest turn, if any. */
      lastMode?: AgentMode;
      nextSeq: number;
    }
  | EngineError;

export interface ContextParams {
  /** The model's context window in tokens. */
  window: number;
  /** Tokens reserved for the answer. */
  maxTokens: number;
  /** Estimated tokens of a user message that is about to be added. */
  extraTokens?: number;
  /** Plan even below the trigger (used after the provider reported an overflow). */
  force?: boolean;
}

export type ContextPlan =
  | { ok: true; tokens: number; trigger: number; window: number; action: 'none'; reason?: 'NOTHING_TO_COMPACT' }
  | { ok: true; tokens: number; trigger: number; window: number; action: 'prune'; seqs: number[] }
  | { ok: true; tokens: number; trigger: number; window: number; action: 'compact'; firstSeq: number; lastSeq: number; messages: LogMessage[] }
  | EngineError;

export type RepairResult = { ok: true; append: LogEvent[] } | EngineError;
