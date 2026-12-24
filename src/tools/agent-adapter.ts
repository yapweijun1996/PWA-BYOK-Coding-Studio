import type { AgentTool } from '@earendil-works/pi-agent-core';
import { arr, bool, lit, num, obj, opt, str, union } from '@earendil-works/pi-schema';
import { t } from '../i18n';
import type { Workspace } from '../vfs/workspace';
import type { ApprovalRequest } from './approvals';
import { PATCH_LIMITS, type FileOperation, type ToolDispatcher, type ToolResult } from './dispatcher';
import { BOUNDS, headAndTail, sliceWindow } from './result-bound';
import type { SpillStore } from './spill-store';
import { firstChangedLine } from './diff-view';
import type { WasmTools } from './worker-client';

const encoder = new TextEncoder();
const filePath = obj({ path: str() });
const fileContent = str({ maxLength: PATCH_LIMITS.fileBytes });

const tools = [
  { name: 'read_dir', label: 'List directory', description: 'List a relative directory', parameters: obj({ path: opt(str()) }) },
  { name: 'read_file', label: 'Read file', description: 'Read a UTF-8 text file', parameters: obj({ path: str(), offset: opt(num()), max_chars: opt(num()) }) },
  { name: 'read_spill', label: 'Read saved output', description: 'Read a window of a tool result that was too large to return inline', parameters: obj({ id: str(), offset: opt(num()), max_chars: opt(num()) }) },
  {
    name: 'search_text', label: 'Search files', description: 'Search text in the current workspace',
    parameters: obj({ pattern: str(), literal: opt(bool()), ignore_case: opt(bool()), path: opt(str()), max_matches: opt(num()) }),
  },
  { name: 'write_file', label: 'Write file', description: 'Propose the full UTF-8 content of one file', parameters: obj({ path: str(), content: fileContent }) },
  { name: 'delete_file', label: 'Delete file', description: 'Propose deleting one file', parameters: filePath },
  { name: 'move_file', label: 'Move file', description: 'Propose moving one file to a new relative path', parameters: obj({ from: str(), to: str() }) },
  {
    name: 'propose_patch', label: 'Propose patch', description: 'Review a batch of complete UTF-8 file changes and apply it in one commit if approved',
    parameters: obj({
      operations: arr(union([
        obj({ type: lit('put'), path: str(), content: fileContent }),
        obj({ type: lit('delete'), path: str() }),
        obj({ type: lit('move'), from: str(), to: str() }),
      ]), { minItems: 1, maxItems: PATCH_LIMITS.operations }),
    }),
  },
];

interface FilePreview {
  title: string;
  diff: string;
}

/**
 * One edit or deletion of an existing file: the first changed line and the hunks the user approved, unless they are too long to keep.
 * Kept in the `details` of the result, which are logged and never sent to the model.
 */
export interface Edit { path: string; line: number; diff?: string }

export interface ChangePreview {
  summary: string;
  revision: number;
  files: FilePreview[];
  edits: Edit[];
  added: number;
  removed: number;
}

type Review = (preview: ChangePreview, signal?: AbortSignal) => Promise<boolean>;

/** Optional record of the approval flow (session log). A failing hook fails the call closed. */
export interface ApprovalAudit {
  asked(request: ApprovalRequest): Promise<void>;
  decided(id: string, outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'): Promise<void>;
}

type Outcome = Exclude<ToolResult, { status: 'approval_required' }>;

/** Oversized output keeps a head and tail inline and the whole text in the spill store; a failed save keeps it all inline. */
async function modelResult(result: Outcome, spill?: SpillStore) {
  if (result.status !== 'ok') return toolError(result.code, result.status === 'error' ? result.message : result.reason);
  const text = JSON.stringify(result.output);
  if (text.length > BOUNDS.resultChars && spill) {
    const id = await spill.save(text);
    if (id) {
      const { head, tail, omitted } = headAndTail(text, BOUNDS.spillHead, BOUNDS.spillTail);
      const notice = { truncated: true, totalChars: text.length, omitted, spill: { id, nextOffset: head.length }, head, tail,
        hint: 'Call read_spill with this id and an offset to read the omitted part.' };
      return { details: { spill: id }, content: [{ type: 'text' as const, text: JSON.stringify(notice) }] };
    }
  }
  return { details: {}, content: [{ type: 'text' as const, text }] };
}

async function readSpill(spill: SpillStore | undefined, args: unknown) {
  const { id, offset, max_chars } = (args ?? {}) as { id?: unknown; offset?: unknown; max_chars?: unknown };
  const text = typeof id === 'string' ? await spill?.read(id) : undefined;
  if (text === undefined) return toolError('SPILL_NOT_FOUND', 'No saved output with this id');
  const max = Math.min(Math.max(1, Math.floor(typeof max_chars === 'number' ? max_chars : BOUNDS.readChunk)), BOUNDS.readChunk);
  const { content, start, end } = sliceWindow(text, Math.floor(typeof offset === 'number' ? offset : 0), max);
  const out = { id, content, offset: start, totalChars: text.length, ...(end < text.length ? { nextOffset: end } : {}) };
  return { details: {}, content: [{ type: 'text' as const, text: JSON.stringify(out) }] };
}

function toolError(code: string, message: string) {
  return { isError: true, details: { code }, content: [{ type: 'text' as const, text: JSON.stringify({ code, message }) }] };
}

async function previewChange(
  workspace: Workspace, worker: WasmTools, request: ApprovalRequest,
  operations: readonly FileOperation[], signal?: AbortSignal,
): Promise<ChangePreview> {
  await workspace.refresh();
  if (workspace.revision !== request.revision) throw new Error('Workspace changed before the preview was ready');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const preview: ChangePreview = { summary: t('review.patch', { count: operations.length }), revision: request.revision, files: [], edits: [], added: 0, removed: 0 };
  let totalBytes = 0;
  let loggedDiff = 0;
  for (const operation of operations) {
    signal?.throwIfAborted();
    const path = operation.type === 'move' ? operation.from : operation.path;
    const entry = workspace.stat(path);
    if (entry?.type === 'dir' || (!entry && operation.type !== 'put')) throw new Error(`Expected a file at ${path}`);
    if (operation.type === 'move' && workspace.stat(operation.to)) throw new Error(`Move destination already exists: ${operation.to}`);

    const nextBytes = operation.type === 'put' ? encoder.encode(operation.content) : new Uint8Array();
    const oldSize = entry?.size ?? 0;
    const newSize = operation.type === 'move' ? oldSize : nextBytes.length;
    totalBytes += oldSize + newSize;
    if (oldSize > PATCH_LIMITS.fileBytes || newSize > PATCH_LIMITS.fileBytes || totalBytes > PATCH_LIMITS.totalBytes) {
      throw new Error('The complete diff exceeds the review limit');
    }
    const oldBytes = entry ? (await workspace.readBytes(path)).bytes : new Uint8Array();
    if (oldBytes.includes(0) || nextBytes.includes(0)) throw new Error(`Binary changes cannot be reviewed: ${path}`);
    const oldText = decoder.decode(oldBytes);
    // Both preview and commit use the same UTF-8 encoding for proposed text.
    const newText = operation.type === 'move' ? oldText : decoder.decode(nextBytes);
    const diff = await worker.diff(oldText, newText, signal);
    if (diff.error) throw new Error(diff.error);
    const title = operation.type === 'move' ? t('review.moveTitle', { from: path, to: operation.to })
      : t(operation.type === 'delete' ? 'review.deleteTitle' : entry ? 'review.editTitle' : 'review.createTitle', { path });
    // request.summary is English for the session log; the panel gets the same facts in the user's language.
    if (request.tool !== 'propose_patch') {
      preview.summary = operation.type === 'move' ? t('review.move', { from: path, to: operation.to })
        : operation.type === 'delete' ? t('review.delete', { path })
          : t(entry ? 'review.write' : 'review.create', { path, bytes: nextBytes.length });
    }
    preview.files.push({ title, diff: diff.unified });
    const line = operation.type !== 'move' && entry ? firstChangedLine(diff.unified) : undefined;
    if (line) {
      const hunks = diff.unified.slice(diff.unified.indexOf('@@ '));
      const keep = loggedDiff + hunks.length <= BOUNDS.loggedDiff;
      if (keep) loggedDiff += hunks.length;
      preview.edits.push({ path, line, ...(keep ? { diff: hunks } : {}) });
    }
    preview.added += diff.added;
    preview.removed += diff.removed;
  }
  await workspace.refresh();
  if (workspace.revision !== request.revision) throw new Error('Workspace changed before the preview was ready');
  return preview;
}

export function workspaceTools(
  dispatcher: ToolDispatcher, workspace: Workspace, worker: WasmTools, review: Review, audit?: ApprovalAudit, spill?: SpillStore,
): AgentTool[] {
  const availableTools = dispatcher.canWrite ? tools : tools.filter((tool) => !dispatcher.isMutating(tool.name));
  return availableTools.map((tool) => ({
    ...tool,
    // Reads may overlap. Any mutating call in a step makes the whole step run in order, so a write is
    // never reordered against the reads around it.
    executionMode: dispatcher.isMutating(tool.name) ? 'sequential' as const : 'parallel' as const,
    async execute(_id, args, signal) {
      if (tool.name === 'read_spill') return readSpill(spill, args);
      const call = { name: tool.name, args };
      const result = await dispatcher.dispatch(call, { signal });
      if (result.status !== 'approval_required') return modelResult(result, spill);

      const { request } = result;
      let decided = true; // nothing to decide until the ask is logged
      const decide = async (outcome: Parameters<ApprovalAudit['decided']>[1]) => {
        if (decided) return;
        decided = true;
        await audit?.decided(request.id, outcome);
      };
      try {
        await audit?.asked(request);
        decided = false;
        const preview = await previewChange(workspace, worker, request, result.operations, signal);
        if (!await review(preview, signal)) {
          await decide('rejected');
          return toolError('REJECTED', 'The user rejected the proposed change');
        }
        signal?.throwIfAborted();
        if (!dispatcher.approvals.grant(request.id)) {
          await decide('unavailable');
          return toolError('NOT_GRANTED', 'The proposal is no longer pending');
        }
        await decide('allowed-once');
        const applied = await dispatcher.dispatch(call, { approvalId: request.id, signal });
        if (applied.status === 'approval_required') return toolError('NOT_GRANTED', 'The change requires a new approval');
        const output = await modelResult(applied, spill);
        return applied.status === 'ok' && preview.edits.length ? { ...output, details: { ...output.details, lines: preview.edits } } : output;
      } catch (error) {
        if (signal?.aborted) {
          await decide('cancelled').catch(() => undefined);
          return toolError('CANCELLED', 'The user stopped the tool call');
        }
        await decide('unavailable').catch(() => undefined);
        return toolError('PREVIEW_FAILED', error instanceof Error ? error.message : String(error));
      } finally {
        dispatcher.approvals.deny(request.id);
      }
    },
  }));
}
