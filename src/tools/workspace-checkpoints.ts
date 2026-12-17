import { VfsError } from '../vfs/errors';
import type { Workspace } from '../vfs/workspace';

type History = Awaited<ReturnType<Workspace['history']>>;
type Restore = { revision: number; action: 'checkpoint' | 'undo' };

export function workspaceCheckpoints(
  getWorkspace: () => Workspace | undefined,
  getWorkspaceName: () => string,
  onRestored: (workspace: Workspace) => Promise<void>,
) {
  const open = document.querySelector<HTMLButtonElement>('#open-checkpoints')!;
  const dialog = document.querySelector<HTMLDialogElement>('#checkpoints-dialog')!;
  const close = document.querySelector<HTMLButtonElement>('#close-checkpoints')!;
  const current = document.querySelector<HTMLElement>('#checkpoints-current')!;
  const status = document.querySelector<HTMLElement>('#checkpoints-status')!;
  const label = document.querySelector<HTMLInputElement>('#checkpoint-label')!;
  const picker = document.querySelector<HTMLSelectElement>('#checkpoint-revision')!;
  const save = document.querySelector<HTMLButtonElement>('#save-checkpoint')!;
  const restore = document.querySelector<HTMLButtonElement>('#restore-checkpoint')!;
  const undo = document.querySelector<HTMLButtonElement>('#undo-workspace')!;
  const confirmPanel = document.querySelector<HTMLElement>('#confirm-checkpoint')!;
  const confirmText = document.querySelector<HTMLElement>('#checkpoint-confirm-text')!;
  const confirm = document.querySelector<HTMLButtonElement>('#apply-checkpoint')!;
  const cancel = document.querySelector<HTMLButtonElement>('#cancel-checkpoint')!;
  let workspace: Workspace | undefined;
  let history: History | undefined;
  let pending: Restore | undefined;
  let busy = false;

  function updateControls() {
    const unavailable = busy || !history || Boolean(pending);
    const currentSaved = history?.snapshots.some(({ revision }) => revision === history?.revision);
    close.disabled = busy;
    label.disabled = save.disabled = unavailable || Boolean(currentSaved);
    picker.disabled = unavailable || !history?.snapshots.length;
    restore.disabled = unavailable || !picker.value || Number(picker.value) === history?.revision;
    undo.disabled = unavailable || history?.undoRevision === undefined;
    confirmPanel.hidden = !pending;
    confirm.disabled = cancel.disabled = busy;
  }

  async function load(target: Workspace) {
    history = await target.history();
    current.textContent = `${getWorkspaceName()} · Revision ${history.revision}`;
    const selected = picker.value;
    picker.replaceChildren(new Option('Choose a checkpoint', ''), ...[...history.snapshots].reverse().map(
      ({ label, revision }) => new Option(`r${revision} · ${label}`, String(revision)),
    ));
    if (history.snapshots.some(({ revision }) => String(revision) === selected)) picker.value = selected;
  }

  async function run(action: (target: Workspace) => Promise<void>) {
    const target = workspace;
    if (busy || !target) return;
    busy = true;
    status.textContent = '';
    updateControls();
    try {
      await action(target);
    } catch (error) {
      const conflict = error instanceof VfsError && error.code === 'CONFLICT';
      status.textContent = conflict ? 'Workspace changed in another tab. Review the updated revision and try again.'
        : error instanceof Error ? error.message : String(error);
      if (conflict) {
        history = undefined;
        try {
          await load(target);
        } catch {
          status.textContent = 'Could not refresh checkpoints. Close and reopen this dialog to retry.';
        }
      }
    } finally {
      busy = false;
      updateControls();
    }
  }

  open.onclick = () => {
    workspace = getWorkspace();
    if (!workspace) return;
    history = pending = undefined;
    current.textContent = 'Loading checkpoints…';
    picker.value = '';
    label.value = '';
    dialog.showModal();
    void run(load);
  };
  close.onclick = () => dialog.close();
  dialog.oncancel = (event) => { if (busy) event.preventDefault(); };
  dialog.onclose = () => { workspace = undefined; };
  picker.onchange = updateControls;
  document.querySelector<HTMLFormElement>('#create-checkpoint')!.onsubmit = (event) => {
    event.preventDefault();
    if (save.disabled || !history) return;
    const base = history.revision;
    void run(async (target) => {
      const revision = await target.snapshot(label.value.trim() || 'Checkpoint', base);
      label.value = '';
      await load(target);
      picker.value = String(revision);
      status.textContent = `Checkpoint saved at revision ${revision}.`;
    });
  };

  function propose(revision: number, action: Restore['action']) {
    if (!history) return;
    pending = { revision, action };
    confirmText.textContent = `Restore all files from revision ${revision} as a new revision. Undo can restore the current state.`;
    updateControls();
    cancel.focus();
  }

  restore.onclick = () => propose(Number(picker.value), 'checkpoint');
  undo.onclick = () => {
    if (history?.undoRevision !== undefined) propose(history.undoRevision, 'undo');
  };
  cancel.onclick = () => {
    const button = pending?.action === 'undo' ? undo : restore;
    pending = undefined;
    updateControls();
    button.focus();
  };
  confirm.onclick = () => {
    if (!history || !pending) return;
    const { revision, action } = pending;
    const baseRevision = history.revision;
    pending = undefined;
    void run(async (target) => {
      const applied = action === 'undo' ? await target.undo(baseRevision)
        : await target.restore(revision, { baseRevision, trackUndo: true });
      await onRestored(target);
      await load(target);
      status.textContent = `Restored revision ${revision} as revision ${applied.revision}.`;
      close.focus();
    });
  };
}
