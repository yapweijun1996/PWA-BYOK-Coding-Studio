import { t } from '../i18n';
import type { ChangePreview } from '../tools/agent-adapter';
import { renderUnifiedDiff } from '../tools/diff-view';

/** Own the review panel, not the approval grant or the workspace write. */
export function createChangeReview(setStatus: (text: string, state?: 'error') => void, showEditor: () => void) {
  const panel = document.querySelector<HTMLElement>('#review')!;
  const approve = document.querySelector<HTMLButtonElement>('#approve')!;
  const reject = document.querySelector<HTMLButtonElement>('#reject')!;
  const heading = document.querySelector<HTMLElement>('#review-heading')!;
  const proposal = document.querySelector<HTMLElement>('#proposal')!;
  const diff = document.querySelector<HTMLElement>('#diff')!;

  return async (preview: ChangePreview, signal?: AbortSignal): Promise<boolean> => {
    signal?.throwIfAborted();
    if (!panel.hidden) throw new Error('Another change is already under review');
    proposal.textContent = t('review.proposal', { summary: preview.summary, revision: preview.revision, added: preview.added, removed: preview.removed });
    diff.replaceChildren(...preview.files.map((file) => {
      const article = document.createElement('article');
      const title = document.createElement('h3');
      const body = document.createElement('pre');
      title.textContent = file.title;
      renderUnifiedDiff(body, file.diff || t('review.noTextChanges'));
      article.append(title, body);
      return article;
    }));
    panel.hidden = false;
    setStatus(t('status.waitingApproval'));
    showEditor();
    heading.focus();
    return new Promise<boolean>((resolve, cancel) => {
      const clear = () => {
        approve.onclick = reject.onclick = null;
        signal?.removeEventListener('abort', abort);
        panel.hidden = true;
      };
      const abort = () => {
        clear();
        cancel(signal?.reason);
      };
      const decide = (accepted: boolean) => {
        clear();
        if (accepted) setStatus(t('status.applying'));
        else setStatus(t('status.changeRejected'), 'error');
        resolve(accepted);
      };
      approve.onclick = () => decide(true);
      reject.onclick = () => decide(false);
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  };
}
