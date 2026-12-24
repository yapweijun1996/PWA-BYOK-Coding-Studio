import { t } from '../i18n';
import type { ModelLimits } from '../session/context';
import { providerSpec, realModel } from './providers';

export function selectedModel(providerId: string, apiKey: string, modelId: string) {
  const spec = providerSpec(providerId);
  if (!spec) throw new Error(t('provider.unknown'));
  return realModel(spec.id, apiKey, modelId);
}

export function limitsOf(model: { contextWindow: number; maxTokens: number }): ModelLimits {
  return { window: model.contextWindow, maxTokens: model.maxTokens };
}

/** A partially typed model name must not break the context indicator. */
export function displayLimits(providerId: string, modelId: string) {
  try { return limitsOf(selectedModel(providerId, '', modelId).model); }
  catch { return limitsOf(selectedModel(providerId, '', '').model); }
}

/** A silent model request ends after `idleMs`; retries back off from `baseDelayMs`. */
export const RETRY_POLICY = { idleMs: 60_000, baseDelayMs: 1000 };

export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Do not display raw provider errors, which may contain request data. */
export function requestError(label: string, message: string): string {
  const code = message.match(/\b(?:400|401|403|404|429|500|502|503)\b/)?.[0];
  return code ? t('provider.requestFailedHttp', { provider: label, code }) : t('provider.requestFailed', { provider: label });
}
