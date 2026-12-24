import { t } from '../i18n';
import { openWorkspaceStore, type StoreKind } from '../vfs/store';
import { Workspace } from '../vfs/workspace';
import type { SelectionRequest } from '../tools/workspace-preview';

export interface AgentTarget { workspace: Workspace; kind: StoreKind }

export async function openWorkspace(id: string): Promise<AgentTarget> {
  if (!navigator.locks) throw new Error(t('workspace.noLocks'));
  // Serialize backend discovery through the first manifest and seed, separately from VFS commit locks.
  return navigator.locks.request(`studio-open:${id}`, async () => {
    // A missing browser API can hide an entire backend from discovery. A hint may veto a switch,
    // never select a store or overrule an existing manifest.
    const binding = `studio-backend:${id}`;
    let previous: string | null = null;
    try { previous = localStorage.getItem(binding); } catch { /* Manifest discovery still applies. */ }
    const opened = await openWorkspaceStore(id);
    if (previous && previous !== opened.kind) {
      if ('close' in opened.store && typeof opened.store.close === 'function') opened.store.close();
      throw new Error(t('workspace.backendGone'));
    }
    const workspace = await Workspace.open(opened.store, { workspaceId: id });
    try { localStorage.setItem(binding, opened.kind); } catch { /* Browser storage preferences may block hints. */ }
    if (workspace.revision === 0) {
      await workspace.writeFile('src/a.js', new TextEncoder().encode('export const answer = 42;\n'), { baseRevision: 0 });
    }
    return { workspace, kind: opened.kind };
  });
}

export function matchesPick(target: AgentTarget | undefined, viewed: Workspace | undefined, pick: SelectionRequest) {
  return !!target && target.workspace === viewed && viewed.id === pick.workspaceId && viewed.revision === pick.revision;
}

export function selectionPrompt(request: SelectionRequest) {
  const selector = `<${request.tag}${request.classes ? ` class="${request.classes}"` : ''}>`;
  const scope = request.scope === 'all' ? t('composer.scopeAll') : t('composer.scopeOne');
  const values = { selector, path: request.path, line: request.line, revision: request.revision, scope };
  return request.rule && request.ruleMatches && request.ruleMatches > 1
    ? t('composer.selectionPromptShared', { ...values, rule: request.rule, count: request.ruleMatches })
    : t('composer.selectionPrompt', values);
}
