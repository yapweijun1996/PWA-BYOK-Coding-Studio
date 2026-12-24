// Open or create the active session of a workspace: validate, repair, derive. The Rust engine does the judging.
import { t } from '../i18n';
import type { SessionDb, SessionInfo } from './db';
import { SessionRecorder } from './recorder';
import type { DeriveResult, EngineError, LogEvent, RepairResult, ValidateResult } from './types';

/** The part of WasmTools the session flow needs. */
export interface SessionEngine {
  sessionValidate(events: LogEvent[], signal?: AbortSignal): Promise<ValidateResult>;
  sessionDerive(events: LogEvent[], signal?: AbortSignal): Promise<DeriveResult>;
  sessionRepair(events: LogEvent[], now: number, signal?: AbortSignal): Promise<RepairResult>;
}

export type DeriveOk = Extract<DeriveResult, { ok: true }>;

export type OpenedSession =
  | { status: 'open'; info: SessionInfo; events: LogEvent[]; derived: DeriveOk; nextSeq: number }
  | { status: 'refused'; info: SessionInfo; error: EngineError };

export interface OpenOptions {
  db: SessionDb;
  engine: SessionEngine;
  workspaceId: string;
  now: number;
  /**
   * Take exclusive ownership of a session (the page uses a Web Lock held for the tab's lifetime). Only the owner may repair
   * or append, so two tabs on one workspace never share a log. Default: every session can be claimed.
   */
  claim?: (sessionId: string) => Promise<boolean>;
  /** The id of the session this tab runs or has just created, to open instead of the last used one. */
  prefer?: string;
}

export async function openSession({ db, engine, workspaceId, now, claim = async () => true, prefer }: OpenOptions): Promise<OpenedSession> {
  // Only one session is a candidate: if another tab owns it, this tab starts its own rather than reviving an old one.
  const sessions = await db.sessionsOf(workspaceId);
  const candidate = sessions.find(({ id }) => id === prefer) ?? sessions[0];
  let info: SessionInfo | undefined = candidate && (await claim(candidate.id)) ? candidate : undefined;
  if (!info) {
    info = await db.createSession(workspaceId, now);
    if (!(await claim(info.id))) throw new Error(t('sessionError.claim'));
  }
  let events = await db.loadEvents(info.id);
  const valid = await engine.sessionValidate(events);
  if (!valid.ok) return { status: 'refused', info, error: valid };

  const repair = await engine.sessionRepair(events, now);
  if (!repair.ok) return { status: 'refused', info, error: repair };
  for (const event of repair.append) await db.append(info.id, event);
  if (repair.append.length > 0) events = await db.loadEvents(info.id);

  const derived = await engine.sessionDerive(events);
  if (!derived.ok) return { status: 'refused', info, error: derived };
  return { status: 'open', info, events, derived, nextSeq: derived.nextSeq };
}

/** Start a fresh empty session. The caller builds a recorder with nextSeq 2. */
export function newSession({ db, workspaceId, now }: { db: SessionDb; workspaceId: string; now: number }): Promise<SessionInfo> {
  return db.createSession(workspaceId, now);
}

export function makeRecorder(opened: Extract<OpenedSession, { status: 'open' }>, db: SessionDb, secrets: () => string[]): SessionRecorder {
  return new SessionRecorder({ db, sessionId: opened.info.id, nextSeq: opened.nextSeq, secrets });
}
