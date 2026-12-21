import type { ModelLimits } from '../session/context';
import { mockModel } from '../tools/mock-model';
import { providerSpec, realModel } from './providers';

/** Only the loopback mock accepts URL overrides for deterministic browser tests. */
function mockSetting(name: string) {
  const value = Number(new URLSearchParams(location.search).get(name));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function selectedModel(providerId: string, apiKey: string, modelId: string) {
  const spec = providerSpec(providerId);
  if (spec) return realModel(spec.id, apiKey, modelId);
  if (providerId !== 'mock') throw new Error('Unknown model provider');
  return mockModel('http://127.0.0.1:1234/v1', {
    contextWindow: mockSetting('mockWindow'), maxTokens: mockSetting('mockMaxTokens'),
  });
}

export function limitsOf(model: { contextWindow: number; maxTokens: number }): ModelLimits {
  return { window: model.contextWindow, maxTokens: model.maxTokens };
}

/** A partially typed model name must not break the context indicator. */
export function displayLimits(providerId: string, modelId: string) {
  try { return limitsOf(selectedModel(providerId, '', modelId).model); }
  catch { return limitsOf(selectedModel(providerId, '', '').model); }
}

export function retryPolicy(mock: boolean) {
  return {
    idleMs: (mock ? mockSetting('mockIdleMs') : undefined) ?? 60_000,
    baseDelayMs: (mock ? mockSetting('mockRetryMs') : undefined) ?? 1000,
  };
}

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
  return code ? `${label} request failed (HTTP ${code}).` : `${label} request failed.`;
}
