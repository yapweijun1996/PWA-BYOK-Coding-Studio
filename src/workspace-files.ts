import { VfsError } from './vfs/errors';
import { deflateRawSupported, quotaState, requestPersistence, storageEstimate } from './vfs/capabilities';
import { codeHighlight } from './tools/code-highlight';
import { renderUnifiedDiff } from './tools/diff-view';
import { renderFileTree } from './tools/file-tree';
import { storageSummary } from './tools/storage-summary';
import { PREVIEW_SAMPLE_ID, previewSampleFiles } from './tools/preview-sample';
import { WasmTools } from './tools/worker-client';
import { workspaceCheckpoints } from './tools/workspace-checkpoints';
import { workspacePreview, type SelectionRequest } from './tools/workspace-preview';
import { readWorkspace } from './vfs/read-lock';
import { IdbStore, openWorkspaceStore, openBestStore, opfsWritesSupported, type StoreKind } from './vfs/store';
import { Workspace } from './vfs/workspace';
import { DEFAULT_IMPORT_LIMITS, exportZip, planImport, type ImportPlan } from './vfs/zip';

const RESTORE_PREFIX = 'byok-agent-restored-';
const RESTORED_ID = /^byok-agent-restored-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const IDB_VFS_PREFIX = 'byok-vfs-';
const PREVIEW_LIMIT = 256_000;
const formatBytes = new Intl.NumberFormat('en-US');
const comparePaths = new Intl.Collator('en-US', { numeric: true }).compare;

type ArchiveSort = { column: 'path' | 'size'; direction: 'ascending' | 'descending' };
const DEFAULT_ARCHIVE_SORT: ArchiveSort = { column: 'path', direction: 'ascending' };
const normalizeLineEndings = (text: string) => text.replace(/\r\n?/g, '\n');

interface OpenFile {
  workspace: Workspace;
  path: string;
  revision: number;
  hash: string;
  text: string;
  hasBom: boolean;
}

async function editedBytes(file: OpenFile, draft: string): Promise<Uint8Array> {
  if (draft.includes('\0')) throw new Error('Text files cannot contain null bytes.');
  const limitMessage = `The edited file exceeds ${formatBytes.format(PREVIEW_LIMIT)} bytes.`;
  if (draft.length > PREVIEW_LIMIT) throw new Error(limitMessage);
  const endings = file.text.match(/\r\n|[\r\n]/g) ?? [];
  const firstEnding = endings[0] ?? '\n';
  let text: string;
  if (endings.every((ending) => ending === firstEnding)) {
    text = draft.replaceAll('\n', firstEnding);
  } else {
    // Textareas normalize all line endings. Recover the original bytes of unchanged lines.
    const { diffLines } = await import('diff');
    const changes = diffLines(normalizeLineEndings(file.text), draft, { timeout: 500 });
    if (!changes) throw new Error('Could not preserve mixed line endings in this edit. Try a smaller change.');
    let originalLine = 0;
    text = changes.map((change) => {
      if (change.removed) {
        originalLine += (change.value.match(/\n/g) ?? []).length;
        return '';
      }
      return change.value.replaceAll('\n', () => change.added ? firstEnding : (endings[originalLine++] ?? firstEnding));
    }).join('');
  }
  const bytes = new TextEncoder().encode(file.hasBom ? '\uFEFF' + text : text);
  if (bytes.byteLength > PREVIEW_LIMIT) throw new Error(limitMessage);
  return bytes;
}

function searchText(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

interface LocalWorkspace {
  id: string;
  kind: StoreKind;
}

async function localWorkspaceIds(): Promise<LocalWorkspace[]> {
  const kinds = new Map<string, StoreKind>();
  if (opfsWritesSupported() && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      for await (const [id, entry] of root.entries()) {
        if (entry.kind !== 'directory' || (id !== PREVIEW_SAMPLE_ID && !RESTORED_ID.test(id))) continue;
        try {
          const handle = await (entry as FileSystemDirectoryHandle).getFileHandle('manifest');
          const manifest = JSON.parse(await (await handle.getFile()).text());
          if (manifest?.workspaceId === id && manifest.revision > 0) kinds.set(id, 'opfs');
        } catch (error) {
          // A restore may still be staging in another tab.
          if (!(error instanceof SyntaxError) && !(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
        }
      }
    } catch {
      // OPFS may disappear or be blocked; IDB workspaces are still listed below.
    }
  }
  if (typeof indexedDB.databases === 'function') {
    try {
      const dbs = await indexedDB.databases();
      const candidates = dbs
        .map((db) => db.name)
        .filter((name): name is string => typeof name === 'string' && name.startsWith(IDB_VFS_PREFIX))
        .map((name) => name.slice(IDB_VFS_PREFIX.length))
        .filter((id) => id === PREVIEW_SAMPLE_ID || RESTORED_ID.test(id));
      for (const id of candidates) {
        if (kinds.has(id)) continue;
        try {
          const store = await IdbStore.open(id);
          try {
            const bytes = await store.get('manifest');
            if (!bytes) continue;
            const manifest = JSON.parse(new TextDecoder('utf-8').decode(bytes));
            if (manifest?.workspaceId === id && manifest.revision > 0) kinds.set(id, 'idb');
          } finally {
            store.close();
          }
        } catch {
          // A database may be mid-create or unreadable; leave it out of the picker.
        }
      }
    } catch {
      // indexedDB.databases() is optional; OPFS and the active workspace still work.
    }
  }
  return [...kinds].map(([id, kind]) => ({ id, kind })).sort((a, b) => a.id.localeCompare(b.id));
}

function renderArchivePreview(plan?: ImportPlan, filter = '', sort = DEFAULT_ARCHIVE_SORT) {
  const panel = document.querySelector<HTMLElement>('#archive-preview')!;
  const files = document.querySelector<HTMLTableSectionElement>('#archive-files')!;
  const status = document.querySelector<HTMLElement>('#archive-exclusions-status')!;
  const exclusions = document.querySelector<HTMLUListElement>('#archive-exclusions')!;
  const filterStatus = document.querySelector<HTMLElement>('#archive-filter-status')!;
  const pathHeader = document.querySelector<HTMLElement>('#archive-path-header')!;
  const sizeHeader = document.querySelector<HTMLElement>('#archive-size-header')!;

  files.replaceChildren();
  exclusions.replaceChildren();
  exclusions.hidden = true;
  status.textContent = '';
  filterStatus.hidden = true;
  filterStatus.textContent = '';
  panel.hidden = !plan;
  pathHeader.removeAttribute('aria-sort');
  sizeHeader.removeAttribute('aria-sort');
  const activeHeader = sort.column === 'path' ? pathHeader : sizeHeader;
  activeHeader.setAttribute('aria-sort', sort.direction);
  if (!plan) return;

  const query = searchText(filter.trim());
  const matchingFiles = query ? plan.files.filter((file) => searchText(file.path).includes(query)) : plan.files;
  if (query) {
    filterStatus.textContent = `Showing ${matchingFiles.length} of ${plan.files.length} files`;
    filterStatus.hidden = false;
  }
  const direction = sort.direction === 'ascending' ? 1 : -1;
  const sortedFiles = [...matchingFiles].sort(
    sort.column === 'path'
      ? (a, b) => direction * comparePaths(a.path, b.path)
      : (a, b) => direction * (a.bytes.byteLength - b.bytes.byteLength) || comparePaths(a.path, b.path),
  );
  const rows = document.createDocumentFragment();
  for (const file of sortedFiles) {
    const row = document.createElement('tr');
    row.insertCell().textContent = file.path;
    row.insertCell().textContent = formatBytes.format(file.bytes.byteLength);
    rows.append(row);
  }
  if (matchingFiles.length === 0) {
    const row = document.createElement('tr');
    const cell = row.insertCell();
    cell.colSpan = 2;
    cell.textContent = plan.files.length ? 'No files match the path filter.' : 'This archive has no files to restore.';
    rows.append(row);
  }
  files.append(rows);

  if (plan.excluded === null) {
    status.textContent = 'No usable exclusion list was supplied.';
  } else if (plan.excluded.length === 0) {
    status.textContent = 'The workspace manifest declares no exclusions.';
  } else {
    const matchingExclusions = query ? plan.excluded.filter((path) => searchText(path).includes(query)) : plan.excluded;
    if (matchingExclusions.length === 0) {
      status.textContent = 'No declared exclusions match the path filter.';
      return;
    }
    status.textContent = 'Exclusions declared by the workspace manifest';
    const items = document.createDocumentFragment();
    for (const path of matchingExclusions) {
      const item = document.createElement('li');
      item.textContent = path;
      items.append(item);
    }
    exclusions.append(items);
    exclusions.hidden = false;
  }
}

export function workspaceFiles({ allowsExport, onWorkspaceChange, onFileSelected, onEditingChange, onClosePreview, onSelectionRequest }: {
  allowsExport: (path: string) => boolean;
  onWorkspaceChange: (workspace?: Workspace, kind?: StoreKind) => void;
  onFileSelected: () => void;
  onEditingChange: (editing: boolean) => void;
  onClosePreview: () => void;
  onSelectionRequest?: (request: SelectionRequest) => void;
}) {
  const workspacePicker = document.querySelector<HTMLSelectElement>('#file-workspace')!;
  const fileFilter = document.querySelector<HTMLInputElement>('#file-filter')!;
  const fileFilterStatus = document.querySelector<HTMLElement>('#file-filter-status')!;
  const fileList = document.querySelector<HTMLUListElement>('#file-list')!;
  const fileListEmpty = document.querySelector<HTMLElement>('#file-list-empty')!;
  const fileName = document.querySelector<HTMLElement>('#editor-file-name')!;
  const fileEmpty = document.querySelector<HTMLElement>('#file-empty p')!;
  const editorEmpty = document.querySelector<HTMLElement>('#file-empty')!;
  const refreshButton = document.querySelector<HTMLButtonElement>('#refresh-files')!;
  const exportButton = document.querySelector<HTMLButtonElement>('#export-zip')!;
  const checkpointsButton = document.querySelector<HTMLButtonElement>('#open-checkpoints')!;
  const fileStatus = document.querySelector<HTMLElement>('#file-status')!;
  const editor = document.querySelector<HTMLElement>('#file-editor')!;
  const preview = document.querySelector<HTMLTextAreaElement>('#file-preview')!;
  const syntax = codeHighlight(preview, document.querySelector<HTMLPreElement>('#code-highlight')!);
  const lineForm = document.querySelector<HTMLFormElement>('#file-line-form')!;
  const lineInput = document.querySelector<HTMLInputElement>('#file-line-input')!;
  const lineButton = document.querySelector<HTMLButtonElement>('#open-line-form')!;
  const editorPane = document.querySelector<HTMLElement>('#editor-pane')!;
  const gutter = document.querySelector<HTMLElement>('#file-gutter')!;
  const lineNumbers = document.querySelector<HTMLElement>('#file-line-numbers')!;
  const unlockButton = document.querySelector<HTMLButtonElement>('#unlock-file')!;
  const diffButton = document.querySelector<HTMLButtonElement>('#preview-file-diff')!;
  const diffPanel = document.querySelector<HTMLElement>('#file-diff-panel')!;
  const diffStatus = document.querySelector<HTMLElement>('#file-diff-status')!;
  const diffText = document.querySelector<HTMLPreElement>('#file-diff')!;
  const saveButton = document.querySelector<HTMLButtonElement>('#save-file')!;
  const cancelButton = document.querySelector<HTMLButtonElement>('#cancel-file-edit')!;
  const copyDraftButton = document.querySelector<HTMLButtonElement>('#copy-file-draft')!;
  const archiveInput = document.querySelector<HTMLInputElement>('#archive-file')!;
  const archiveDialog = document.querySelector<HTMLDialogElement>('#archive-dialog')!;
  const verifyButton = document.querySelector<HTMLButtonElement>('#verify-zip')!;
  const restoreButton = document.querySelector<HTMLButtonElement>('#restore-zip')!;
  const archiveStatus = document.querySelector<HTMLElement>('#archive-status')!;
  const archiveFilter = document.querySelector<HTMLInputElement>('#archive-filter')!;
  const storageStatus = document.querySelector<HTMLElement>('#storage-status')!;
  const conflictDialog = document.querySelector<HTMLDialogElement>('#conflict-dialog')!;
  const conflictNote = document.querySelector<HTMLElement>('#conflict-note')!;
  const conflictBase = document.querySelector<HTMLElement>('#conflict-base')!;
  const conflictCurrent = document.querySelector<HTMLElement>('#conflict-current')!;
  const conflictDraft = document.querySelector<HTMLElement>('#conflict-draft')!;
  const conflictCopy = document.querySelector<HTMLButtonElement>('#conflict-copy')!;
  const conflictCopyStatus = document.querySelector<HTMLElement>('#conflict-copy-status')!;
  const recoveryDialog = document.querySelector<HTMLDialogElement>('#recovery-dialog')!;
  const recoveryNote = document.querySelector<HTMLElement>('#recovery-note')!;
  const recoveryList = document.querySelector<HTMLUListElement>('#recovery-list')!;
  document.querySelector<HTMLButtonElement>('#recovery-close')!.onclick = () => recoveryDialog.close();

  let activeWorkspace: Workspace | undefined;
  let activeWorkspaceKind: StoreKind | undefined;
  let viewedWorkspace: Workspace | undefined;
  let viewedKind: StoreKind | undefined;
  const recoveryNotices = new Set<string>();
  let workspacePaths: string[] = [];
  let selectedFilePath = '';
  let openedFile: OpenFile | undefined;
  let editBaseline = '';
  let editing = false;
  let agentWriting = false;
  let saving = false;
  let lineCount = 1;
  let diffRequest: AbortController | undefined;
  let diffTimer: number | undefined;
  const diffWorker = new WasmTools();
  let archiveWorking = false;
  let importPlan: ImportPlan | undefined;
  let archiveSort = DEFAULT_ARCHIVE_SORT;
  let workspaceRequest = 0;
  let fileRequest = 0;
  let restoreListRequest = 0;
  let exporting = false;
  let deflateSupported = false;
  const expandedFolders = new Map<string, Set<string>>();

  const message = (error: unknown) => error instanceof Error ? error.message : String(error);

  async function updateStorageStatus() {
    const estimate = await storageEstimate();
    if (!estimate) {
      storageStatus.textContent = '';
      storageStatus.title = '';
      return;
    }
    const persisted = await navigator.storage?.persisted?.().catch(() => false);
    const state = quotaState(estimate.usage, estimate.quota);
    const summary = storageSummary(estimate.usage, estimate.quota, Boolean(persisted));
    storageStatus.dataset.state = state === 'ok' ? (persisted ? 'ready' : '') : state;
    storageStatus.textContent = state === 'critical' ? `Storage ${summary.percent}% full · export a ZIP now`
      : state === 'warning' ? `Storage ${summary.percent}% full · export a backup`
      : summary.text;
    storageStatus.title = summary.title;
  }

  let pendingLine: { path: string; line: number } | undefined;
  const sitePreview = workspacePreview({ allowsPath: allowsExport, openSample: openPreviewSample, onClose: onClosePreview, openSource, onSelectionRequest });
  function publishWorkspace(workspace?: Workspace, kind?: StoreKind) {
    sitePreview.setWorkspace(workspace);
    onWorkspaceChange(workspace, kind);
  }

  function updateCheckpointButton() {
    checkpointsButton.disabled = !viewedWorkspace || editing || agentWriting || archiveWorking;
  }

  workspaceCheckpoints(
    () => viewedWorkspace,
    () => workspacePicker.selectedOptions[0]?.textContent ?? 'Workspace',
    async (workspace) => { if (workspace === viewedWorkspace) await showWorkspace(); },
  );

  function showLineNumbers() {
    if (editor.hidden) return;
    const lineHeight = Number.parseFloat(getComputedStyle(preview).lineHeight);
    const scroll = Math.max(0, preview.scrollTop);
    const first = Math.min(lineCount - 1, Math.floor(scroll / lineHeight));
    const visible = Math.min(lineCount - first, Math.ceil(preview.clientHeight / lineHeight) + 1);
    lineNumbers.style.transform = `translateY(${first * lineHeight - scroll}px)`;
    lineNumbers.textContent = Array.from({ length: visible }, (_, index) => first + index + 1).join('\n');
  }

  function updateLineNumbers() {
    const text = preview.value;
    lineCount = 1;
    for (let newline = text.indexOf('\n'); newline !== -1; newline = text.indexOf('\n', newline + 1)) lineCount++;
    lineInput.max = String(lineCount);
    gutter.style.width = `calc(${Math.max(2, String(lineCount).length)}ch + 1rem)`;
    showLineNumbers();
  }

  function syncEditorScroll() {
    showLineNumbers();
    syntax.syncScroll();
  }
  function setLineFormOpen(open: boolean) {
    lineForm.hidden = !open;
    lineButton.setAttribute('aria-expanded', String(open));
  }
  function openLineForm() {
    if (editor.hidden) return;
    setLineFormOpen(true);
    lineInput.focus();
    lineInput.select();
  }
  function closeLineForm() {
    setLineFormOpen(false);
    preview.focus();
  }
  lineButton.onclick = () => lineForm.hidden ? openLineForm() : closeLineForm();
  editorPane.onkeydown = (event) => {
    if (event.isComposing || editor.hidden) return;
    if (event.key === 'Escape' && !lineForm.hidden) {
      event.preventDefault();
      closeLineForm();
    } else if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'g') {
      // Ctrl on every platform: Cmd+G stays the browser's find-next on macOS.
      event.preventDefault();
      openLineForm();
    }
  };
  preview.onscroll = syncEditorScroll;
  new ResizeObserver(syncEditorScroll).observe(preview);
  lineForm.onsubmit = (event) => {
    event.preventDefault();
    const line = lineInput.valueAsNumber;
    if (editor.hidden || !Number.isInteger(line) || line < 1 || line > lineCount) return;
    const text = preview.value;
    let offset = 0;
    for (let current = 1; current < line; current++) offset = text.indexOf('\n', offset) + 1;
    // Close first so the scroll position is computed against the full editor height.
    closeLineForm();
    preview.setSelectionRange(offset, offset);
    preview.scrollLeft = 0;
    preview.scrollTop = (line - 1) * Number.parseFloat(getComputedStyle(preview).lineHeight);
    syncEditorScroll();
  };

  function updateDiff() {
    window.clearTimeout(diffTimer);
    diffRequest?.abort();
    diffText.hidden = true;
    diffText.textContent = '';
    const file = openedFile;
    if (diffPanel.hidden || !file) return;
    const draft = preview.value;
    if (draft === editBaseline) {
      diffStatus.textContent = 'No draft changes.';
      return;
    }
    const request = new AbortController();
    diffRequest = request;
    diffStatus.textContent = 'Comparing draft…';
    diffTimer = window.setTimeout(async () => {
      try {
        const bytes = await editedBytes(file, draft);
        request.signal.throwIfAborted();
        const before = file.hasBom ? '\uFEFF' + file.text : file.text;
        const after = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
        const diff = await diffWorker.diff(before, after, request.signal);
        if (request.signal.aborted) return;
        if (diff.error) throw new Error(diff.error);
        diffStatus.textContent = `Draft diff from revision ${file.revision} · +${diff.added} −${diff.removed}`;
        renderUnifiedDiff(diffText, diff.unified);
        diffText.hidden = !diff.unified;
      } catch (error) {
        if (!request.signal.aborted) diffStatus.textContent = `Diff unavailable. ${message(error)}`;
      }
    }, 150);
  }

  function setDiffOpen(open: boolean) {
    diffPanel.hidden = !open;
    diffButton.textContent = open ? 'Hide Diff' : 'Preview Diff';
    diffButton.setAttribute('aria-expanded', String(open));
    updateDiff();
    if (!open) diffWorker.dispose();
  }

  function renderFileList(selected: string) {
    const query = searchText(fileFilter.value.trim());
    const paths = query
      ? workspacePaths.filter((path) => searchText(path.slice(path.lastIndexOf('/') + 1)).includes(query))
      : workspacePaths;
    selectedFilePath = paths.includes(selected) ? selected : (paths.find(allowsExport) ?? '');
    const workspaceId = viewedWorkspace?.id;
    let expanded = workspaceId ? expandedFolders.get(workspaceId) : undefined;
    if (!expanded) {
      expanded = new Set();
      for (let slash = selectedFilePath.lastIndexOf('/'); slash > 0; slash = selectedFilePath.lastIndexOf('/', slash - 1)) {
        expanded.add(selectedFilePath.slice(0, slash));
      }
      if (workspaceId && paths.length) expandedFolders.set(workspaceId, expanded);
    }
    renderFileTree(fileList, paths, selectedFilePath, expanded, Boolean(query));
    fileListEmpty.hidden = paths.length > 0;
    fileListEmpty.textContent = query ? 'No matching files.' : 'This workspace is empty.';
    fileFilterStatus.hidden = !query || workspacePaths.length === 0;
    fileFilterStatus.textContent = fileFilterStatus.hidden ? '' : `Showing ${paths.length} of ${workspacePaths.length} files`;
  }

  async function refreshRestores() {
    const request = ++restoreListRequest;
    const ids = await localWorkspaceIds();
    if (request !== restoreListRequest) return;
    const selected = workspacePicker.value;
    workspacePicker.replaceChildren(
      new Option('My workspace', ''),
      ...ids.map(({ id }) => new Option(id === PREVIEW_SAMPLE_ID ? 'Preview sample' : `Restored workspace ${id.slice(RESTORE_PREFIX.length)}`, id)),
    );
    if (ids.some(({ id }) => id === selected)) workspacePicker.value = selected;
  }

  async function openPreviewSample() {
    if (editing || agentWriting || archiveWorking) return;
    const request = workspaceRequest;
    const opened = await openWorkspaceStore(PREVIEW_SAMPLE_ID);
    const sample = await Workspace.open(opened.store, { workspaceId: PREVIEW_SAMPLE_ID });
    if (sample.revision === 0) {
      try {
        await sample.commit(previewSampleFiles(), { baseRevision: 0 });
      } catch (error) {
        if (!(error instanceof VfsError) || error.code !== 'CONFLICT') throw error;
      }
    }
    await refreshRestores();
    if (request !== workspaceRequest || editing || agentWriting || archiveWorking) return;
    workspacePicker.value = PREVIEW_SAMPLE_ID;
    fileFilter.value = '';
    await showWorkspace();
  }

  async function showFile() {
    // The pending jump belongs to this open request only: take it now so no other outcome can leave it behind.
    const jump = pendingLine;
    pendingLine = undefined;
    if (editing) return;
    const request = ++fileRequest;
    const workspace = viewedWorkspace;
    const path = selectedFilePath;
    openedFile = undefined;
    unlockButton.disabled = true;
    editor.hidden = true;
    setLineFormOpen(false);
    editorEmpty.hidden = false;
    fileEmpty.textContent = path ? 'Loading file…' : 'Open a file from the sidebar.';
    fileName.textContent = path || 'No file open';
    fileName.title = path;
    preview.value = '';
    syntax.update('');
    if (!workspace) return;
    try {
      const info = await readWorkspace(workspace, async () => {
        const rev = workspace.revision;
        if (!path) return { status: `Revision ${rev} · ${workspace.allPaths().length} files`, file: undefined };
        const entry = workspace.stat(path);
        if (!entry || entry.type !== 'file') throw new Error('File is no longer available. Refresh the list.');
        const label = `${path} · revision ${rev} · ${entry.size} bytes`;
        if (entry.size > PREVIEW_LIMIT) return { status: `${label} · file exceeds the preview limit`, file: undefined };
        const { bytes, hash, revision } = await workspace.readBytes(path);
        if (bytes.includes(0)) return { status: `${label} · binary file`, file: undefined };
        try {
          const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
          const hasBom = decoded.startsWith('\uFEFF');
          const text = hasBom ? decoded.slice(1) : decoded;
          return { status: `Read-only · ${label}`, file: { workspace, path, revision, hash, text, hasBom } };
        } catch (error) {
          if (error instanceof TypeError) {
            return { status: `${label} · binary or non-UTF-8 file`, file: undefined };
          }
          throw error;
        }
      });
      if (request !== fileRequest) return;
      publishWorkspace(workspace, viewedKind);
      fileStatus.textContent = info.status;
      openedFile = info.file;
      if (openedFile) {
        preview.value = openedFile.text;
        lineInput.value = '';
        preview.scrollTop = 0;
        preview.scrollLeft = 0;
        editor.hidden = false;
        editorEmpty.hidden = true;
        updateLineNumbers();
        syntax.update(path);
        unlockButton.disabled = archiveWorking || agentWriting;
        pendingLine = jump;
        applyPendingLine();
        pendingLine = undefined;
      } else if (path) fileEmpty.textContent = 'Text preview unavailable.';
    } catch (error) {
      if (request === fileRequest) {
        fileStatus.textContent = message(error);
        fileEmpty.textContent = 'Could not read this file.';
      }
    }
  }

  async function showWorkspace() {
    if (editing) return;
    const request = ++workspaceRequest;
    ++fileRequest;
    const path = selectedFilePath;
    const id = workspacePicker.value;
    if (viewedWorkspace?.id !== (id || activeWorkspace?.id)) sitePreview.setWorkspace();
    viewedWorkspace = undefined;
    viewedKind = undefined;
    updateCheckpointButton();
    openedFile = undefined;
    unlockButton.disabled = true;
    workspacePaths = [];
    fileFilter.disabled = true;
    fileFilterStatus.hidden = true;
    selectedFilePath = '';
    fileList.replaceChildren();
    fileListEmpty.hidden = false;
    fileListEmpty.textContent = 'Loading files…';
    exportButton.disabled = true;
    editor.hidden = true;
    setLineFormOpen(false);
    editorEmpty.hidden = false;
    fileEmpty.textContent = 'Loading workspace…';
    fileName.textContent = 'No file open';
    fileName.title = '';
    preview.value = '';
    syntax.update('');
    fileStatus.textContent = 'Loading files…';
    try {
      const opened = id ? await openWorkspaceStore(id) : undefined;
      const workspace = opened ? await Workspace.open(opened.store, { workspaceId: id }) : activeWorkspace;
      const kind = opened?.kind ?? activeWorkspaceKind;
      const paths = workspace ? await readWorkspace(workspace, () => workspace.allPaths()) : [];
      if (request !== workspaceRequest) return;
      viewedWorkspace = workspace;
      viewedKind = kind;
      updateCheckpointButton();
      publishWorkspace(workspace, kind);
      // Orphan collection is routine after commits replace blobs; only missing data needs a modal.
      if (workspace && workspace.missingBlobs.length > 0) {
        const noticeKey = `${workspace.id}:${workspace.revision}`;
        if (!recoveryNotices.has(noticeKey)) {
          recoveryNotices.add(noticeKey);
          const missing = new Set(workspace.missingBlobs);
          const missingPaths = paths.filter((path) => {
            const entry = workspace.stat(path);
            if (!entry || entry.type !== 'file') return false;
            return missing.has(entry.hash);
          });
          recoveryNote.textContent = `Saved revision ${workspace.revision} references data that is missing from local storage. ${missingPaths.length || workspace.missingBlobs.length} file${missingPaths.length === 1 ? '' : 's'} cannot open; restore a ZIP backup. Edits to other files can continue.`;
          recoveryList.replaceChildren(...missingPaths.map((path) => {
            const item = document.createElement('li');
            item.textContent = path;
            return item;
          }));
          recoveryList.hidden = missingPaths.length === 0;
          recoveryDialog.showModal();
        }
      }
      workspacePaths = paths;
      fileFilter.disabled = paths.length === 0;
      renderFileList(path);
      exportButton.disabled = !workspace || exporting || !deflateSupported;
      if (workspace) await showFile();
      else {
        fileStatus.textContent = '';
        fileEmpty.textContent = 'Open a workspace to view its files.';
      }
      void updateStorageStatus();
    } catch (error) {
      if (request === workspaceRequest) {
        publishWorkspace();
        fileStatus.textContent = message(error);
        fileListEmpty.textContent = 'Could not load workspace files.';
        fileEmpty.textContent = 'Could not open the workspace.';
      }
    }
  }

  workspacePicker.onchange = () => {
    fileFilter.value = '';
    void showWorkspace();
  };
  fileFilter.oninput = () => {
    const path = selectedFilePath;
    renderFileList(path);
    if (path !== selectedFilePath) void showFile();
  };
  function applyPendingLine() {
    if (!pendingLine || pendingLine.path !== selectedFilePath || editor.hidden) return;
    lineInput.value = String(Math.min(pendingLine.line, lineCount));
    pendingLine = undefined;
    lineForm.dispatchEvent(new Event('submit', { cancelable: true }));
  }

  function openSource(path: string, line: number) {
    if (editing) {
      fileStatus.textContent = 'Finish or cancel the current edit before opening another location.';
      return;
    }
    if (!workspacePaths.includes(path)) {
      fileStatus.textContent = 'That file is no longer available. Refresh the list.';
      return;
    }
    if (fileFilter.value) fileFilter.value = '';
    onFileSelected();
    pendingLine = { path, line };
    if (path === selectedFilePath && openedFile) {
      applyPendingLine();
      pendingLine = undefined;
      return;
    }
    renderFileList(path);
    void showFile();
  }
  fileList.onclick = (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('.file-entry') : null;
    const path = button?.dataset.path;
    if (!button || !path || editing) return;
    onFileSelected();
    if (path === selectedFilePath) return;
    fileList.querySelector('[aria-current]')?.removeAttribute('aria-current');
    button.setAttribute('aria-current', 'true');
    selectedFilePath = path;
    void showFile();
  };

  function warnBeforeLeaving(event: BeforeUnloadEvent) {
    if (preview.value === editBaseline) return;
    event.preventDefault();
    event.returnValue = '';
  }

  function setEditing(enabled: boolean) {
    editing = enabled;
    preview.readOnly = !enabled;
    unlockButton.hidden = enabled;
    diffButton.hidden = !enabled;
    saveButton.hidden = !enabled;
    cancelButton.hidden = !enabled;
    copyDraftButton.hidden = true;
    saveButton.disabled = !enabled || preview.value === editBaseline;
    cancelButton.disabled = false;
    workspacePicker.disabled = enabled;
    refreshButton.disabled = enabled;
    fileFilter.disabled = enabled || workspacePaths.length === 0;
    fileList.inert = enabled;
    exportButton.disabled = enabled || !viewedWorkspace || exporting || !deflateSupported;
    archiveBusy(archiveWorking);
    onEditingChange(enabled);
    if (enabled) {
      window.addEventListener('beforeunload', warnBeforeLeaving);
    } else {
      window.removeEventListener('beforeunload', warnBeforeLeaving);
      setDiffOpen(false);
    }
  }

  unlockButton.onclick = () => {
    if (!openedFile || editing || archiveWorking || agentWriting) return;
    editBaseline = preview.value;
    setEditing(true);
    fileStatus.textContent = `Editing ${openedFile.path} · revision ${openedFile.revision}`;
    preview.focus();
  };
  diffButton.onclick = () => setDiffOpen(diffPanel.hidden === true);
  preview.oninput = () => {
    saveButton.disabled = !editing || saving || preview.value === editBaseline;
    updateLineNumbers();
    syntax.update(selectedFilePath);
    if (!diffPanel.hidden) updateDiff();
  };
  preview.onkeydown = (event) => {
    if (!editing || event.isComposing || event.altKey || event.shiftKey
      || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
    event.preventDefault();
    if (!event.repeat && !saveButton.disabled) saveButton.click();
  };
  cancelButton.onclick = async () => {
    if (!editing || saving) return;
    setEditing(false);
    await showFile();
    unlockButton.focus();
  };
  document.querySelector<HTMLButtonElement>('#conflict-close')!.onclick = () => conflictDialog.close();
  conflictCopy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(conflictDraft.textContent ?? '');
      conflictCopyStatus.textContent = 'Copied.';
    } catch {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(conflictDraft);
      selection?.removeAllRanges();
      selection?.addRange(range);
      conflictCopyStatus.textContent = 'Draft selected. Use your copy shortcut.';
    }
  };
  async function showSaveConflict(file: OpenFile, draft: string) {
    let current = '';
    let currentRevision = file.workspace.revision;
    let detail = '';
    try {
      const latest = await readWorkspace(file.workspace, async () => {
        const revision = file.workspace.revision;
        const entry = file.workspace.stat(file.path);
        if (!entry || entry.type !== 'file') return { revision, text: '(This file was deleted in the newest revision.)' };
        const { bytes, hash, revision: readRevision } = await file.workspace.readBytes(file.path);
        if (hash !== entry.hash) throw new Error('The newest file changed while it was being read. Refresh again.');
        if (entry.size > PREVIEW_LIMIT) return { revision: readRevision, text: `(The newest file is ${formatBytes.format(entry.size)} bytes, above the preview limit.)` };
        return { revision: readRevision, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replace(/^\uFEFF/, '') };
      });
      current = latest.text;
      currentRevision = latest.revision;
    } catch (error) {
      detail = ` Could not read the newest file: ${message(error)}`;
    }
    conflictNote.textContent = `Your save was based on revision ${file.revision}; the workspace is now at revision ${currentRevision}. Copy your draft if needed, then cancel the edit to load the newest file.${detail}`;
    conflictBase.textContent = file.hasBom ? `\uFEFF${file.text}` : file.text;
    conflictCurrent.textContent = current || '(Could not read the newest file.)';
    conflictDraft.textContent = draft;
    conflictCopyStatus.textContent = '';
    conflictDialog.showModal();
  }
  copyDraftButton.onclick = async () => {
    if (!editing || saving) return;
    try {
      await navigator.clipboard.writeText(preview.value);
      if (editing) fileStatus.textContent = 'Draft copied. Cancel to reload the saved file.';
    } catch {
      if (!editing) return;
      preview.focus();
      preview.select();
      fileStatus.textContent = 'Draft selected. Use your copy shortcut, then cancel to reload.';
    }
  };
  saveButton.onclick = async () => {
    const file = openedFile;
    if (!editing || saving || !file || preview.value === editBaseline) return;
    saving = true;
    const draft = preview.value;
    preview.readOnly = true;
    saveButton.disabled = true;
    cancelButton.disabled = true;
    copyDraftButton.disabled = true;
    fileStatus.textContent = 'Saving…';
    try {
      const bytes = await editedBytes(file, draft);
      const { revision } = await file.workspace.writeFile(file.path, bytes, {
        baseRevision: file.revision,
        expectHash: file.hash,
        trackUndo: true,
      });
      setEditing(false);
      publishWorkspace(file.workspace, viewedKind);
      await showFile();
      if (selectedFilePath === file.path && file.workspace === viewedWorkspace) {
        fileStatus.textContent = `Saved ${file.path} · revision ${revision} · ${bytes.byteLength} bytes`;
        unlockButton.focus();
      }
      void updateStorageStatus();
    } catch (error) {
      copyDraftButton.hidden = false;
      fileStatus.textContent = error instanceof VfsError && error.code === 'CONFLICT'
        ? 'Workspace changed. Compare the versions, copy your draft, then cancel to load the latest file.'
        : `Save failed. ${message(error)}`;
      if (error instanceof VfsError && error.code === 'CONFLICT') await showSaveConflict(file, draft);
    } finally {
      saving = false;
      if (editing) {
        preview.readOnly = false;
        saveButton.disabled = preview.value === editBaseline;
        cancelButton.disabled = false;
        copyDraftButton.disabled = false;
      }
    }
  };
  refreshButton.onclick = async () => {
    try {
      await refreshRestores();
      await showWorkspace();
    } catch (error) {
      fileStatus.textContent = message(error);
    }
  };
  exportButton.onclick = async () => {
    const workspace = viewedWorkspace;
    if (!workspace || exporting || editing || !deflateSupported) return;
    exporting = true;
    exportButton.disabled = true;
    const request = fileRequest;
    try {
      const { zip, revision } = await readWorkspace(workspace, async () => ({
        zip: await exportZip(workspace, { exclude: workspace.allPaths().filter((path) => !allowsExport(path)) }),
        revision: workspace.revision,
      }));
      const url = URL.createObjectURL(new Blob([zip.slice().buffer], { type: 'application/zip' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `${workspace.id}-r${revision}.zip`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      if (request === fileRequest) fileStatus.textContent = `ZIP ready · revision ${revision}`;
    } catch (error) {
      if (request === fileRequest) fileStatus.textContent = `Export failed. ${message(error)}`;
    } finally {
      exporting = false;
      exportButton.disabled = editing || !viewedWorkspace || !deflateSupported;
      void updateStorageStatus();
    }
  };

  function archiveBusy(busy: boolean) {
    archiveWorking = busy;
    archiveInput.disabled = busy || !deflateSupported;
    verifyButton.disabled = busy || !deflateSupported || !archiveInput.files?.length;
    restoreButton.disabled = busy || editing || !importPlan || !deflateSupported;
    unlockButton.disabled = busy || agentWriting || !openedFile;
    updateCheckpointButton();
    sitePreview.setEditing(editing || agentWriting || busy);
  }

  document.querySelector<HTMLButtonElement>('#open-archive')!.onclick = () => archiveDialog.showModal();
  document.querySelector<HTMLButtonElement>('#close-archive')!.onclick = () => archiveDialog.close();

  function sortArchive(column: ArchiveSort['column']) {
    const direction = column === archiveSort.column
      ? (archiveSort.direction === 'ascending' ? 'descending' : 'ascending')
      : (column === 'size' ? 'descending' : 'ascending');
    archiveSort = { column, direction };
    renderArchivePreview(importPlan, archiveFilter.value, archiveSort);
  }

  document.querySelector<HTMLButtonElement>('#archive-sort-path')!.onclick = () => sortArchive('path');
  document.querySelector<HTMLButtonElement>('#archive-sort-size')!.onclick = () => sortArchive('size');
  archiveInput.onchange = () => {
    importPlan = undefined;
    archiveFilter.value = '';
    archiveSort = DEFAULT_ARCHIVE_SORT;
    renderArchivePreview();
    archiveStatus.textContent = '';
    archiveBusy(false);
  };
  archiveFilter.oninput = () => renderArchivePreview(importPlan, archiveFilter.value, archiveSort);
  verifyButton.onclick = async () => {
    const archive = archiveInput.files?.[0];
    if (!archive || !deflateSupported) return;
    archiveBusy(true);
    importPlan = undefined;
    renderArchivePreview();
    archiveStatus.textContent = 'Verifying ZIP…';
    try {
      if (archive.size > DEFAULT_IMPORT_LIMITS.maxArchiveBytes) throw new Error('ZIP exceeds 64 MiB');
      importPlan = await planImport(new Uint8Array(await archive.arrayBuffer()));
      const checks = importPlan.verified ? 'Workspace manifest and SHA-256 verified' : 'ZIP structure and CRC verified · Workspace manifest absent';
      const bytes = importPlan.files.reduce((sum, file) => sum + file.bytes.byteLength, 0);
      archiveStatus.textContent = `${checks} · ${importPlan.files.length} files · ${formatBytes.format(bytes)} bytes uncompressed`;
      renderArchivePreview(importPlan, archiveFilter.value, archiveSort);
    } catch (error) {
      archiveStatus.textContent = `ZIP verification failed. ${message(error)}`;
    } finally {
      archiveBusy(false);
    }
  };
  restoreButton.onclick = async () => {
    const plan = importPlan;
    if (!plan || editing) return;
    archiveBusy(true);
    archiveStatus.textContent = 'Restoring ZIP…';
    const id = RESTORE_PREFIX + crypto.randomUUID();
    try {
      if (!navigator.locks) throw new Error('ZIP restore requires Web Locks');
      const opened = await openBestStore(id);
      const store = opened.store;
      const workspace = await Workspace.open(store, { workspaceId: id });
      if (workspace.revision !== 0) throw new Error('Restore destination already exists');
      try {
        await workspace.commit(plan.files.map(({ path, bytes }) => ({ type: 'put', path, bytes })), { baseRevision: 0 });
      } catch (error) {
        // Remove only the new, unpublished destination from this restore.
        await workspace.refresh().then(async () => {
          if (workspace.revision === 0) await store.destroy();
        }).catch(() => {});
        throw error;
      }
      importPlan = undefined;
      archiveFilter.value = '';
      archiveSort = DEFAULT_ARCHIVE_SORT;
      renderArchivePreview();
      archiveInput.value = '';
      archiveStatus.textContent = `Restored ${plan.files.length} files into a new workspace · revision ${workspace.revision}`;
      void updateStorageStatus();
      await refreshRestores();
      workspacePicker.value = id;
      fileFilter.value = '';
      await showWorkspace();
      archiveDialog.close();
      workspacePicker.focus();
    } catch (error) {
      archiveStatus.textContent = importPlan ? `Restore failed. ${message(error)}` : `Restored locally. Could not open the files panel. ${message(error)}`;
    } finally {
      archiveBusy(false);
    }
  };

  void (async () => {
    deflateSupported = await deflateRawSupported();
    if (!deflateSupported) {
      archiveStatus.textContent = 'ZIP compression (deflate-raw) is unavailable in this browser. ZIP export and restore are disabled; local editing still works.';
      archiveInput.title = 'ZIP compression is unavailable in this browser';
    }
    exportButton.title = deflateSupported ? '' : 'ZIP compression is unavailable in this browser';
    verifyButton.title = exportButton.title;
    exportButton.disabled = editing || !viewedWorkspace || exporting || !deflateSupported;
    archiveBusy(archiveWorking);
  })();
  void (async () => {
    await requestPersistence();
    await updateStorageStatus();
  })();
  void refreshRestores().catch((error) => { archiveStatus.textContent = message(error); });
  return {
    get viewed() { return viewedWorkspace; },
    openPreview() {
      sitePreview.open(selectedFilePath);
    },
    setAgentWriting(writing: boolean) {
      agentWriting = writing;
      archiveBusy(archiveWorking);
    },
    setActiveWorkspace(workspace: Workspace | undefined, kind?: StoreKind) {
      if (!workspacePicker.value && activeWorkspace?.id !== workspace?.id) fileFilter.value = '';
      activeWorkspace = workspace;
      activeWorkspaceKind = kind;
      if (!workspacePicker.value) return showWorkspace();
    },
  };
}
