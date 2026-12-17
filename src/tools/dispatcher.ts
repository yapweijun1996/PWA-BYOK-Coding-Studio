import { VfsError } from '../vfs/errors';
import { normalizePath } from '../vfs/path';
import type { Workspace } from '../vfs/workspace';
import { ApprovalStore, hashArgs, type ApprovalRequest } from './approvals';

export interface GrepMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}
export interface SearchEngine {
  grep(input: {
    pattern: string;
    files: { path: string; text: string }[];
    literal?: boolean;
    ignore_case?: boolean;
    max_matches?: number;
  }): Promise<{ matches: GrepMatch[]; truncated: boolean; files_matched: number; files_searched: number; error?: string }>;
}

export interface ToolCall {
  name: string;
  args: unknown;
}
export type ToolResult =
  | { status: 'ok'; output: unknown }
  | { status: 'approval_required'; request: ApprovalRequest }
  | { status: 'denied'; code: string; reason: string }
  | { status: 'error'; code: string; message: string };

export const LIMITS = {
  readChars: 256_000,
  dirEntries: 1000,
  searchMatches: 200,
  searchFileBytes: 1_000_000,
  searchTotalBytes: 20_000_000,
};

const MUTATING = new Set(['write_file', 'delete_file', 'move_file']);

type Args = Record<string, unknown>;
class ArgError extends Error {}

/** Strict validation: unknown keys are rejected so a model cannot smuggle extra fields (for example an approval id). */
function parseArgs(raw: unknown, spec: Record<string, 'string' | 'string?' | 'number?' | 'boolean?'>): Args {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ArgError('arguments must be an object');
  const o = raw as Args;
  for (const k of Object.keys(o)) if (!(k in spec)) throw new ArgError(`unknown argument: ${k}`);
  for (const [k, t] of Object.entries(spec)) {
    const v = o[k];
    const optional = t.endsWith('?');
    const base = t.replace('?', '');
    if (v === undefined) {
      if (!optional) throw new ArgError(`missing argument: ${k}`);
      continue;
    }
    if (typeof v !== base) throw new ArgError(`argument ${k} must be a ${base}`);
  }
  return o;
}

/**
 * The only way tools touch a workspace. Policy lives here, never in the model or in tool text:
 * strict args, normalized paths, bounded output, and approvals for every mutation.
 * `approvalId` is a host-only parameter of dispatch(); it is not part of any tool's arguments.
 */
export class ToolDispatcher {
  constructor(
    private readonly ws: Workspace,
    readonly approvals: ApprovalStore,
    private readonly search: SearchEngine,
  ) {}

  async dispatch(call: ToolCall, host: { approvalId?: string } = {}): Promise<ToolResult> {
    try {
      switch (call.name) {
        case 'read_dir':
          return this.readDir(parseArgs(call.args, { path: 'string?' }));
        case 'read_file':
          return await this.readFile(parseArgs(call.args, { path: 'string', max_chars: 'number?' }));
        case 'search_text':
          return await this.searchText(parseArgs(call.args, { pattern: 'string', literal: 'boolean?', ignore_case: 'boolean?', path: 'string?', max_matches: 'number?' }));
        case 'write_file':
          return await this.mutate(call.name, parseArgs(call.args, { path: 'string', content: 'string' }), host.approvalId);
        case 'delete_file':
          return await this.mutate(call.name, parseArgs(call.args, { path: 'string' }), host.approvalId);
        case 'move_file':
          return await this.mutate(call.name, parseArgs(call.args, { from: 'string', to: 'string' }), host.approvalId);
        default:
          return { status: 'denied', code: 'UNKNOWN_TOOL', reason: `unknown tool: ${call.name}` };
      }
    } catch (e) {
      if (e instanceof ArgError) return { status: 'error', code: 'INVALID_ARGS', message: e.message };
      if (e instanceof VfsError) return { status: 'error', code: e.code, message: e.message };
      return { status: 'error', code: 'INTERNAL', message: String((e as Error)?.message ?? e) };
    }
  }

  isMutating(toolName: string): boolean {
    return MUTATING.has(toolName);
  }

  // ---------- read-only tools ----------

  private readDir(a: Args): ToolResult {
    const entries = this.ws.list(normalizePath((a.path as string | undefined) ?? '', { allowRoot: true }));
    return { status: 'ok', output: { entries: entries.slice(0, LIMITS.dirEntries), truncated: entries.length > LIMITS.dirEntries, revision: this.ws.revision } };
  }

  private async readFile(a: Args): Promise<ToolResult> {
    const max = Math.min(Math.max(1, Math.floor((a.max_chars as number | undefined) ?? LIMITS.readChars)), LIMITS.readChars);
    const { text, hash, revision } = await this.ws.readText(a.path as string);
    return { status: 'ok', output: { path: normalizePath(a.path as string), content: text.slice(0, max), truncated: text.length > max, hash, revision } };
  }

  private async searchText(a: Args): Promise<ToolResult> {
    const dir = normalizePath((a.path as string | undefined) ?? '', { allowRoot: true });
    const prefix = dir === '' ? '' : dir + '/';
    const files: { path: string; text: string }[] = [];
    let total = 0;
    let skipped = 0;
    for (const p of this.ws.allPaths()) {
      if (!p.startsWith(prefix)) continue;
      const st = this.ws.stat(p);
      if (!st || st.type !== 'file' || st.size > LIMITS.searchFileBytes || total + st.size > LIMITS.searchTotalBytes) {
        skipped++;
        continue;
      }
      try {
        files.push({ path: p, text: (await this.ws.readText(p)).text });
        total += st.size;
      } catch {
        skipped++; // binary or non-UTF-8: not searchable text
      }
    }
    const max = Math.min(Math.max(1, Math.floor((a.max_matches as number | undefined) ?? LIMITS.searchMatches)), LIMITS.searchMatches);
    const r = await this.search.grep({
      pattern: a.pattern as string,
      files,
      literal: (a.literal as boolean | undefined) ?? false,
      ignore_case: (a.ignore_case as boolean | undefined) ?? false,
      max_matches: max,
    });
    if (r.error) return { status: 'error', code: 'SEARCH_FAILED', message: r.error };
    return { status: 'ok', output: { matches: r.matches, truncated: r.truncated, filesSearched: r.files_searched, filesSkipped: skipped, revision: this.ws.revision } };
  }

  // ---------- mutating tools: approval required ----------

  private normalizedArgs(tool: string, a: Args): Args {
    if (tool === 'move_file') return { from: normalizePath(a.from as string), to: normalizePath(a.to as string) };
    if (tool === 'write_file') return { path: normalizePath(a.path as string), content: a.content as string };
    return { path: normalizePath(a.path as string) };
  }

  private summary(tool: string, n: Args): string {
    if (tool === 'write_file') {
      const bytes = new TextEncoder().encode(n.content as string).byteLength;
      return `write ${n.path as string}: ${bytes} bytes (${this.ws.stat(n.path as string) ? 'overwrite' : 'create'})`;
    }
    if (tool === 'delete_file') return `delete ${n.path as string}`;
    return `move ${n.from as string} -> ${n.to as string}`;
  }

  private async mutate(tool: string, raw: Args, approvalId: string | undefined): Promise<ToolResult> {
    const n = this.normalizedArgs(tool, raw);
    const argsHash = await hashArgs(tool, n);

    if (!approvalId) {
      const request = this.approvals.request({ tool, args: n, argsHash, workspaceId: this.ws.id, revision: this.ws.revision, summary: this.summary(tool, n) });
      return { status: 'approval_required', request };
    }

    await this.ws.refresh();
    const verdict = this.approvals.consume(approvalId, { argsHash, workspaceId: this.ws.id, revision: this.ws.revision });
    if (!verdict.ok) return { status: 'denied', code: verdict.code, reason: verdict.reason };

    // The approval is spent. A second CAS check inside commit() closes the window between check and write.
    const opts = { baseRevision: this.ws.revision };
    const enc = new TextEncoder();
    const result =
      tool === 'write_file'
        ? await this.ws.commit([{ type: 'put', path: n.path as string, bytes: enc.encode(n.content as string) }], opts)
        : tool === 'delete_file'
          ? await this.ws.commit([{ type: 'delete', path: n.path as string }], opts)
          : await this.ws.commit([{ type: 'move', from: n.from as string, to: n.to as string }], opts);
    return { status: 'ok', output: { revision: result.revision, changes: result.changes } };
  }
}
