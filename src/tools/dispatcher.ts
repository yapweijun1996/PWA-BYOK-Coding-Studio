import { VfsError } from '../vfs/errors';
import { collisionKey, normalizePath } from '../vfs/path';
import type { Op, Workspace } from '../vfs/workspace';
import { ApprovalStore, hashArgs, type ApprovalRequest } from './approvals';
import { BOUNDS, headAndTail, sliceWindow } from './result-bound';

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
  }, signal?: AbortSignal): Promise<{ matches: GrepMatch[]; truncated: boolean; files_matched: number; files_searched: number; error?: string }>;
}

export interface ToolCall {
  name: string;
  args: unknown;
}

export type FileOperation =
  | { type: 'put'; path: string; content: string }
  | { type: 'delete'; path: string }
  | { type: 'move'; from: string; to: string };

export type ToolResult =
  | { status: 'ok'; output: unknown }
  | { status: 'approval_required'; request: ApprovalRequest; operations: readonly FileOperation[] }
  | { status: 'denied'; code: string; reason: string }
  | { status: 'error'; code: string; message: string };

export const LIMITS = {
  readChars: BOUNDS.readChunk,
  dirEntries: 1000,
  searchMatches: 200,
  searchFileBytes: 1_000_000,
  searchTotalBytes: 20_000_000,
};

export const MUTATING: ReadonlySet<string> = new Set(['write_file', 'delete_file', 'move_file', 'propose_patch']);

export const PATCH_LIMITS = { operations: 16, fileBytes: 256_000, totalBytes: 1_024_000 };
const encoder = new TextEncoder();

type Args = Record<string, unknown>;
type DispatchOptions = { approvalId?: string; signal?: AbortSignal };
class ArgError extends Error {}

/** Strict validation: unknown keys are rejected so a model cannot smuggle extra fields (for example an approval id). */
function parseArgs(raw: unknown, spec: Record<string, 'string' | 'string?' | 'number?' | 'boolean?' | 'array'>): Args {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ArgError('arguments must be an object');
  const o = raw as Args;
  for (const k of Object.keys(o)) if (!Object.hasOwn(spec, k)) throw new ArgError(`unknown argument: ${k}`);
  for (const [k, t] of Object.entries(spec)) {
    const v = o[k];
    const optional = t.endsWith('?');
    const base = t.replace('?', '');
    if (v === undefined) {
      if (!optional) throw new ArgError(`missing argument: ${k}`);
      continue;
    }
    const valid = base === 'array' ? Array.isArray(v) : typeof v === base;
    if (!valid) throw new ArgError(`argument ${k} must be a ${base}`);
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
    private readonly allowsPath: (path: string) => boolean = () => true,
    private readonly options: { allowWrites?: boolean; trackUndo?: boolean } = {},
  ) {}

  get canWrite(): boolean {
    return this.options.allowWrites !== false;
  }

  async dispatch(call: ToolCall, host: DispatchOptions = {}): Promise<ToolResult> {
    try {
      host.signal?.throwIfAborted();
      if (!this.canWrite && this.isMutating(call.name)) {
        return { status: 'denied', code: 'READ_ONLY', reason: 'This agent mode only reads workspace files' };
      }
      await this.ws.refresh();
      host.signal?.throwIfAborted();
      switch (call.name) {
        case 'read_dir':
          return this.readDir(parseArgs(call.args, { path: 'string?' }));
        case 'read_file':
          return await this.readFile(parseArgs(call.args, { path: 'string', max_chars: 'number?', offset: 'number?' }));
        case 'search_text':
          return await this.searchText(parseArgs(call.args, { pattern: 'string', literal: 'boolean?', ignore_case: 'boolean?', path: 'string?', max_matches: 'number?' }), host.signal);
        case 'write_file':
          return await this.mutate(call.name, [this.normalizeOperation('put', call.args)], host);
        case 'delete_file':
          return await this.mutate(call.name, [this.normalizeOperation('delete', call.args)], host);
        case 'move_file':
          return await this.mutate(call.name, [this.normalizeOperation('move', call.args)], host);
        case 'propose_patch':
          return await this.mutate(call.name, this.normalizePatch(call.args), host);
        default:
          return { status: 'denied', code: 'UNKNOWN_TOOL', reason: `unknown tool: ${call.name}` };
      }
    } catch (e) {
      if (host.signal?.aborted && e === host.signal.reason) {
        return { status: 'denied', code: 'CANCELLED', reason: 'Tool call cancelled' };
      }
      if (e instanceof ArgError) return { status: 'error', code: 'INVALID_ARGS', message: e.message };
      if (e instanceof VfsError) return { status: 'error', code: e.code, message: e.message };
      return { status: 'error', code: 'INTERNAL', message: String((e as Error)?.message ?? e) };
    }
  }

  isMutating(toolName: string): boolean {
    return MUTATING.has(toolName);
  }

  // ---------- read-only tools ----------

  private checkedPath(path: string, allowRoot = false): string {
    const normalized = normalizePath(path, { allowRoot });
    if (normalized && !this.allowsPath(normalized)) throw new VfsError('ACCESS_DENIED', 'Path is outside the tool scope');
    return normalized;
  }

  private readDir(a: Args): ToolResult {
    const dir = this.checkedPath((a.path as string | undefined) ?? '', true);
    const entries = this.ws.list(dir).filter((entry) => this.allowsPath(dir ? `${dir}/${entry.name}` : entry.name));
    return { status: 'ok', output: { entries: entries.slice(0, LIMITS.dirEntries), truncated: entries.length > LIMITS.dirEntries, revision: this.ws.revision } };
  }

  /**
   * A read returns at most one chunk. Without offset or max_chars a larger file gives its head and tail plus the
   * offset to continue from; with them the exact window is returned, so any part of a file can be read.
   */
  private async readFile(a: Args): Promise<ToolResult> {
    const path = this.checkedPath(a.path as string);
    const { text, hash, revision } = await this.ws.readText(path);
    const windowed = a.offset !== undefined || a.max_chars !== undefined;
    if (!windowed && text.length > LIMITS.readChars) {
      const { head, tail, omitted } = headAndTail(text, BOUNDS.readHead, LIMITS.readChars - BOUNDS.readHead);
      return { status: 'ok', output: { path, content: head, tail, truncated: true, totalChars: text.length, nextOffset: head.length, omitted, hash, revision } };
    }
    const max = Math.min(Math.max(1, Math.floor((a.max_chars as number | undefined) ?? LIMITS.readChars)), LIMITS.readChars);
    const offset = Math.max(0, Math.floor((a.offset as number | undefined) ?? 0));
    const { content, start, end } = sliceWindow(text, offset, max);
    return {
      status: 'ok',
      output: { path, content, offset: start, truncated: end < text.length, totalChars: text.length, ...(end < text.length ? { nextOffset: end } : {}), hash, revision },
    };
  }

  private async searchText(a: Args, signal?: AbortSignal): Promise<ToolResult> {
    const dir = this.checkedPath((a.path as string | undefined) ?? '', true);
    const prefix = dir === '' ? '' : dir + '/';
    const files: { path: string; text: string }[] = [];
    let total = 0;
    let skipped = 0;
    for (const p of this.ws.allPaths()) {
      signal?.throwIfAborted();
      if (!p.startsWith(prefix) || !this.allowsPath(p)) continue;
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
    }, signal);
    if (r.error) return { status: 'error', code: 'SEARCH_FAILED', message: r.error };
    return { status: 'ok', output: { matches: r.matches, truncated: r.truncated, filesSearched: r.files_searched, filesSkipped: skipped, revision: this.ws.revision } };
  }

  // ---------- mutating tools: approval required ----------

  private normalizeOperation(type: unknown, raw: unknown): FileOperation {
    switch (type) {
      case 'put': {
        const a = parseArgs(raw, { path: 'string', content: 'string' });
        return { type, path: this.checkedPath(a.path as string), content: a.content as string };
      }
      case 'delete': {
        const a = parseArgs(raw, { path: 'string' });
        return { type, path: this.checkedPath(a.path as string) };
      }
      case 'move': {
        const a = parseArgs(raw, { from: 'string', to: 'string' });
        return { type, from: this.checkedPath(a.from as string), to: this.checkedPath(a.to as string) };
      }
      default:
        throw new ArgError('Unknown patch operation');
    }
  }

  private normalizePatch(raw: unknown): FileOperation[] {
    const { operations } = parseArgs(raw, { operations: 'array' }) as { operations: unknown[] };
    if (operations.length === 0 || operations.length > PATCH_LIMITS.operations) {
      throw new ArgError(`A patch requires 1 to ${PATCH_LIMITS.operations} operations`);
    }
    const normalized: FileOperation[] = [];
    const paths = new Set<string>();
    let totalBytes = 0;
    for (const operation of operations) {
      if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
        throw new ArgError('A patch operation must be an object');
      }
      const { type, ...args } = operation as Args;
      const file = this.normalizeOperation(type, args);
      if (file.type === 'put') {
        const size = encoder.encode(file.content).byteLength;
        totalBytes += size;
        if (size > PATCH_LIMITS.fileBytes || totalBytes > PATCH_LIMITS.totalBytes) {
          throw new VfsError('LIMIT_EXCEEDED', 'Patch content exceeds the review limits');
        }
      }
      for (const path of file.type === 'move' ? [file.from, file.to] : [file.path]) {
        const key = collisionKey(path);
        if (paths.has(key)) throw new ArgError('Each path may appear only once in a patch');
        paths.add(key);
      }
      normalized.push(file);
    }
    for (const path of paths) {
      for (let slash = path.lastIndexOf('/'); slash !== -1; slash = path.lastIndexOf('/', slash - 1)) {
        if (paths.has(path.slice(0, slash))) throw new ArgError('A patch cannot change both a path and its descendant');
      }
    }
    return normalized;
  }

  private async mutate(tool: string, operations: FileOperation[], { approvalId, signal }: DispatchOptions): Promise<ToolResult> {
    const first = operations[0]!;
    const isPatch = tool === 'propose_patch';
    const { type, ...singleArgs } = first;
    const args = isPatch ? { operations } : singleArgs;
    const argsHash = await hashArgs(tool, args);
    signal?.throwIfAborted();

    if (!approvalId) {
      const summary = isPatch ? `Patch with ${operations.length} operations` : this.summarizeOperation(first);
      const request = this.approvals.request({ tool, args, argsHash, workspaceId: this.ws.id, revision: this.ws.revision, summary });
      return { status: 'approval_required', request, operations };
    }

    await this.ws.refresh();
    signal?.throwIfAborted();
    const verdict = this.approvals.consume(approvalId, { argsHash, workspaceId: this.ws.id, revision: this.ws.revision });
    if (!verdict.ok) return { status: 'denied', code: verdict.code, reason: verdict.reason };

    // The approval is spent. A second CAS check inside commit() closes the window between check and write.
    const opts = { baseRevision: this.ws.revision, signal, trackUndo: this.options.trackUndo };
    const ops = operations.map((operation): Op => operation.type === 'put'
      ? { type: 'put', path: operation.path, bytes: encoder.encode(operation.content) }
      : operation);
    const result = await this.ws.commit(ops, opts);
    return { status: 'ok', output: { revision: result.revision, changes: result.changes } };
  }

  private summarizeOperation(operation: FileOperation): string {
    if (operation.type === 'move') return `move ${operation.from} -> ${operation.to}`;
    if (operation.type === 'delete') return `delete ${operation.path}`;
    const bytes = encoder.encode(operation.content).byteLength;
    return `write ${operation.path}: ${bytes} bytes (${this.ws.stat(operation.path) ? 'overwrite' : 'create'})`;
  }
}
