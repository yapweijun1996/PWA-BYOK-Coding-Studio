import { VfsError } from './vfs/errors';
import { OpfsStore } from './vfs/store';
import { Workspace } from './vfs/workspace';
import { DEFAULT_IMPORT_LIMITS, exportZip, planImport, type ImportPlan } from './vfs/zip';

const RESTORE_PREFIX = 'byok-agent-restored-';
const RESTORED_ID = /^byok-agent-restored-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PREVIEW_LIMIT = 256_000;
const formatBytes = new Intl.NumberFormat('en-US');
const comparePaths = new Intl.Collator('en-US', { numeric: true }).compare;

type ArchiveSort = { column: 'path' | 'size'; direction: 'ascending' | 'descending' };
const DEFAULT_ARCHIVE_SORT: ArchiveSort = { column: 'path', direction: 'ascending' };

function searchText(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

function readLocked<T>(workspace: Workspace, read: () => Promise<T>): Promise<T> {
  return navigator.locks.request(`byok-ws:${workspace.id}`, { mode: 'shared' }, async () => {
    await workspace.refresh();
    return read();
  });
}

async function restoredWorkspaceIds(): Promise<string[]> {
  const root = await navigator.storage.getDirectory();
  const ids: string[] = [];
  for await (const [id, entry] of root.entries()) {
    if (entry.kind !== 'directory' || !RESTORED_ID.test(id)) continue;
    try {
      const handle = await (entry as FileSystemDirectoryHandle).getFileHandle('manifest');
      const manifest = JSON.parse(await (await handle.getFile()).text());
      if (manifest?.workspaceId === id && manifest.revision > 0) ids.push(id);
    } catch (error) {
      // A restore may still be staging in another tab.
      if (!(error instanceof SyntaxError) && !(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
    }
  }
  return ids.sort();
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

export function workspaceFiles(allowsExport: (path: string) => boolean) {
  const workspacePicker = document.querySelector<HTMLSelectElement>('#file-workspace')!;
  const fileFilter = document.querySelector<HTMLInputElement>('#file-filter')!;
  const fileFilterStatus = document.querySelector<HTMLElement>('#file-filter-status')!;
  const filePicker = document.querySelector<HTMLSelectElement>('#file-picker')!;
  const refreshButton = document.querySelector<HTMLButtonElement>('#refresh-files')!;
  const exportButton = document.querySelector<HTMLButtonElement>('#export-zip')!;
  const fileStatus = document.querySelector<HTMLElement>('#file-status')!;
  const preview = document.querySelector<HTMLPreElement>('#file-preview')!;
  const archiveInput = document.querySelector<HTMLInputElement>('#archive-file')!;
  const verifyButton = document.querySelector<HTMLButtonElement>('#verify-zip')!;
  const restoreButton = document.querySelector<HTMLButtonElement>('#restore-zip')!;
  const archiveStatus = document.querySelector<HTMLElement>('#archive-status')!;
  const archiveFilter = document.querySelector<HTMLInputElement>('#archive-filter')!;

  let activeWorkspace: Workspace | undefined;
  let viewedWorkspace: Workspace | undefined;
  let workspacePaths: string[] = [];
  let importPlan: ImportPlan | undefined;
  let archiveSort = DEFAULT_ARCHIVE_SORT;
  let workspaceRequest = 0;
  let fileRequest = 0;
  let restoreListRequest = 0;
  let exporting = false;

  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  const defaultFile = () => new Option('Select a file', '');

  function renderFilePicker(selected: string) {
    const query = searchText(fileFilter.value.trim());
    const paths = query
      ? workspacePaths.filter((path) => searchText(path.slice(path.lastIndexOf('/') + 1)).includes(query))
      : workspacePaths;
    filePicker.replaceChildren(defaultFile(), ...paths.map((path) => new Option(path, path)));
    if (paths.includes(selected)) filePicker.value = selected;
    filePicker.disabled = paths.length === 0;
    fileFilterStatus.hidden = !query || workspacePaths.length === 0;
    fileFilterStatus.textContent = fileFilterStatus.hidden ? '' : `Showing ${paths.length} of ${workspacePaths.length} files`;
  }

  async function refreshRestores() {
    const request = ++restoreListRequest;
    const ids = await restoredWorkspaceIds();
    if (request !== restoreListRequest) return;
    const selected = workspacePicker.value;
    workspacePicker.replaceChildren(
      new Option('Current demo workspace', ''),
      ...ids.map((id) => new Option(`Restored workspace ${id.slice(RESTORE_PREFIX.length)}`, id)),
    );
    if (ids.includes(selected)) workspacePicker.value = selected;
  }

  async function showFile() {
    const request = ++fileRequest;
    const workspace = viewedWorkspace;
    const path = filePicker.value;
    preview.hidden = true;
    preview.textContent = '';
    if (!workspace) return;
    try {
      const info = await readLocked(workspace, async () => {
        const rev = workspace.revision;
        if (!path) return { status: `Revision ${rev} · ${workspace.allPaths().length} files`, text: null };
        const entry = workspace.stat(path);
        if (!entry || entry.type !== 'file') throw new Error('File is no longer available. Refresh the list.');
        const label = `${path} · revision ${rev} · ${entry.size} bytes`;
        if (entry.size > PREVIEW_LIMIT) return { status: `${label} · file exceeds the preview limit`, text: null };
        try {
          const { text } = await workspace.readText(path);
          if (text.includes('\0')) return { status: `${label} · binary file`, text: null };
          return { status: label, text };
        } catch (error) {
          if (error instanceof VfsError && error.code === 'NOT_TEXT') {
            return { status: `${label} · binary or non-UTF-8 file`, text: null };
          }
          throw error;
        }
      });
      if (request !== fileRequest) return;
      fileStatus.textContent = info.status;
      if (info.text !== null) {
        preview.textContent = info.text;
        preview.hidden = false;
      }
    } catch (error) {
      if (request === fileRequest) fileStatus.textContent = message(error);
    }
  }

  async function showWorkspace() {
    const request = ++workspaceRequest;
    ++fileRequest;
    const path = filePicker.value;
    const id = workspacePicker.value;
    viewedWorkspace = undefined;
    workspacePaths = [];
    fileFilter.disabled = true;
    fileFilterStatus.hidden = true;
    filePicker.disabled = true;
    filePicker.replaceChildren(defaultFile());
    exportButton.disabled = true;
    preview.hidden = true;
    preview.textContent = '';
    fileStatus.textContent = 'Loading files…';
    try {
      const workspace = id ? await Workspace.open(await OpfsStore.open(id), { workspaceId: id }) : activeWorkspace;
      const paths = workspace ? await readLocked(workspace, async () => workspace.allPaths()) : [];
      if (request !== workspaceRequest) return;
      viewedWorkspace = workspace;
      workspacePaths = paths;
      fileFilter.disabled = paths.length === 0;
      renderFilePicker(path);
      exportButton.disabled = !workspace || exporting;
      if (workspace) await showFile();
      else fileStatus.textContent = 'Open a demo workspace to view its files.';
    } catch (error) {
      if (request === workspaceRequest) fileStatus.textContent = message(error);
    }
  }

  workspacePicker.onchange = () => {
    fileFilter.value = '';
    void showWorkspace();
  };
  fileFilter.oninput = () => {
    const path = filePicker.value;
    renderFilePicker(path);
    if (path !== filePicker.value) void showFile();
  };
  filePicker.onchange = showFile;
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
    if (!workspace || exporting) return;
    exporting = true;
    exportButton.disabled = true;
    const request = fileRequest;
    try {
      const { zip, revision } = await readLocked(workspace, async () => ({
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
      exportButton.disabled = !viewedWorkspace;
    }
  };

  function archiveBusy(busy: boolean) {
    archiveInput.disabled = busy;
    verifyButton.disabled = busy || !archiveInput.files?.length;
    restoreButton.disabled = busy || !importPlan;
  }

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
    if (!archive) return;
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
    if (!plan) return;
    archiveBusy(true);
    archiveStatus.textContent = 'Restoring ZIP…';
    const id = RESTORE_PREFIX + crypto.randomUUID();
    try {
      if (!navigator.locks) throw new Error('ZIP restore requires Web Locks');
      const store = await OpfsStore.open(id);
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
      await refreshRestores();
      workspacePicker.value = id;
      fileFilter.value = '';
      await showWorkspace();
    } catch (error) {
      archiveStatus.textContent = importPlan ? `Restore failed. ${message(error)}` : `Restored locally. Could not open the files panel. ${message(error)}`;
    } finally {
      archiveBusy(false);
    }
  };

  void refreshRestores().catch((error) => { archiveStatus.textContent = message(error); });
  return {
    setActiveWorkspace(workspace: Workspace | undefined) {
      if (!workspacePicker.value && activeWorkspace?.id !== workspace?.id) fileFilter.value = '';
      activeWorkspace = workspace;
      if (!workspacePicker.value) void showWorkspace();
    },
  };
}
