import type { Workspace } from './workspace';

export function readWorkspace<T>(workspace: Workspace, read: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  return navigator.locks.request(`byok-ws:${workspace.id}`, { mode: 'shared', signal }, async () => {
    await workspace.refresh();
    signal?.throwIfAborted();
    return read();
  });
}
