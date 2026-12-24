import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { applyDocumentLocale, errorText, t } from '../i18n';
import { Shell } from './Shell';

const container = document.getElementById('root');
if (!container) throw new Error('Studio root element missing');

applyDocumentLocale();
// Render the static layout once, then attach the existing TypeScript controllers to its DOM ids.
const root = createRoot(container);
flushSync(() => root.render(<Shell />));
void import('../agent-workspace').catch((error: unknown) => {
  console.error(error);
  const status = document.querySelector<HTMLElement>('#status');
  if (status) status.textContent = t('app.startFailed', { message: errorText(error) });
});
