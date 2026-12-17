import { sha256Hex } from '../vfs/hash';

export interface ApprovalRequest {
  id: string;
  tool: string;
  /** Normalized arguments the human is approving. */
  args: unknown;
  argsHash: string;
  workspaceId: string;
  /** Workspace revision the proposal was made against. */
  revision: number;
  summary: string;
}

type State = 'PENDING' | 'GRANTED' | 'DENIED' | 'CONSUMED';
interface Entry {
  req: ApprovalRequest;
  state: State;
  expiresAt: number;
  nonce: string;
}

export type ConsumeResult = { ok: true } | { ok: false; code: 'UNKNOWN' | 'NOT_GRANTED' | 'EXPIRED' | 'USED' | 'ARGS_CHANGED' | 'STALE_REVISION' | 'WRONG_WORKSPACE'; reason: string };

/** Stable JSON: object keys sorted, so equal arguments always hash equally. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(o[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

export async function hashArgs(tool: string, args: unknown): Promise<string> {
  return sha256Hex(new TextEncoder().encode(canonicalJson({ tool, args })));
}

/**
 * One-time, argument-bound approvals (PRD SC-09). Only host code (the UI) may call grant()/deny().
 * The model can never grant: it has no reference to this object and cannot pass an approval id.
 */
export class ApprovalStore {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  request(req: Omit<ApprovalRequest, 'id'>): ApprovalRequest {
    const full: ApprovalRequest = { ...req, id: crypto.randomUUID() };
    this.entries.set(full.id, { req: full, state: 'PENDING', expiresAt: 0, nonce: crypto.randomUUID() });
    return full;
  }

  pending(): ApprovalRequest[] {
    return [...this.entries.values()].filter((e) => e.state === 'PENDING').map((e) => e.req);
  }

  grant(id: string, ttlMs = 60_000): boolean {
    const e = this.entries.get(id);
    if (!e || e.state !== 'PENDING') return false;
    e.state = 'GRANTED';
    e.expiresAt = this.now() + ttlMs;
    return true;
  }

  deny(id: string): boolean {
    const e = this.entries.get(id);
    if (!e || e.state !== 'PENDING') return false;
    e.state = 'DENIED';
    return true;
  }

  /**
   * Validate and burn an approval immediately before acting. Any mismatch fails closed, and a granted
   * approval that is used once can never be used again, even for identical arguments.
   */
  consume(id: string, expected: { argsHash: string; workspaceId: string; revision: number }): ConsumeResult {
    const e = this.entries.get(id);
    if (!e) return { ok: false, code: 'UNKNOWN', reason: 'no such approval' };
    if (e.state === 'CONSUMED') return { ok: false, code: 'USED', reason: 'approval was already used' };
    if (e.state !== 'GRANTED') return { ok: false, code: 'NOT_GRANTED', reason: `approval is ${e.state}` };
    if (this.now() > e.expiresAt) return { ok: false, code: 'EXPIRED', reason: 'approval expired' };
    if (e.req.workspaceId !== expected.workspaceId) return { ok: false, code: 'WRONG_WORKSPACE', reason: 'approval belongs to another workspace' };
    if (e.req.argsHash !== expected.argsHash) return { ok: false, code: 'ARGS_CHANGED', reason: 'arguments differ from what was approved' };
    if (e.req.revision !== expected.revision) return { ok: false, code: 'STALE_REVISION', reason: 'workspace changed since the proposal; propose again' };
    e.state = 'CONSUMED';
    return { ok: true };
  }
}
