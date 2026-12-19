// The real model providers a user can bring a key for. One table is the source of truth for the label, the default model,
// what to tell the user about the key, and how to build the pi-ai model. Everything runs in the browser: the key stays in
// tab memory and goes straight to the provider.
import { createModels } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';

export type RealProviderId = 'openai' | 'openrouter' | 'anthropic';

export interface ProviderSpec {
  id: RealProviderId;
  label: string;
  keyLabel: string;
  defaultModel: string;
  /** Where the live list of models this key can use is read from. */
  modelsUrl: string;
  /** Extra request headers for that call. */
  modelsHeaders(key: string): Record<string, string>;
}

export const PROVIDERS: readonly ProviderSpec[] = [
  { id: 'openai', label: 'OpenAI', keyLabel: 'OpenAI API key', defaultModel: 'gpt-4.1-mini',
    modelsUrl: 'https://api.openai.com/v1/models', modelsHeaders: (key) => ({ authorization: `Bearer ${key}` }) },
  { id: 'anthropic', label: 'Anthropic', keyLabel: 'Anthropic API key', defaultModel: 'claude-sonnet-5-5',
    modelsUrl: 'https://api.anthropic.com/v1/models?limit=1000',
    modelsHeaders: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }) },
  { id: 'openrouter', label: 'OpenRouter', keyLabel: 'OpenRouter API key', defaultModel: 'anthropic/claude-sonnet-5.5',
    modelsUrl: 'https://openrouter.ai/api/v1/models/user', modelsHeaders: (key) => ({ authorization: `Bearer ${key}` }) },
];

export const providerSpec = (id: string): ProviderSpec | undefined => PROVIDERS.find((p) => p.id === id);

const MODEL_ID = /^[\w.:~/-]{1,100}$/;

/** Builds the model for one provider; an empty `modelId` means the provider's default. */
export function realModel(id: RealProviderId, apiKey: string, modelId = '') {
  const spec = providerSpec(id)!;
  const wanted = modelId.trim() || spec.defaultModel;
  if (!MODEL_ID.test(wanted)) throw new Error(`"${wanted.slice(0, 40)}" is not a valid model id`);
  const models = createModels();
  if (id === 'openai') models.setProvider(openaiProvider());
  else if (id === 'anthropic') models.setProvider(anthropicProvider());
  else models.setProvider(openrouterProvider());
  const model = models.getModel(id, wanted);
  if (!model) throw new Error(`${spec.label} has no model "${wanted}" in this app's catalog`);
  return { models, model, opts: { apiKey } };
}

function catalog(id: RealProviderId) {
  const models = createModels();
  models.setProvider(id === 'openai' ? openaiProvider() : id === 'anthropic' ? anthropicProvider() : openrouterProvider());
  return models.getModels(id);
}

/** The chat models this app can drive for a provider, from pi-ai's catalog (it knows each model's limits and API). */
export const catalogModelIds = (id: RealProviderId): string[] => catalog(id).map((m) => m.id).sort();

export interface LoadedModels {
  /** Catalog models the key can use. */
  usable: string[];
  /** Models the provider offers that this app has no catalog entry for, so they cannot be used here. */
  unknown: number;
}

/** Asks the provider which models the key can use and keeps those the catalog also knows. Throws a short message on failure. */
export async function loadModels(id: RealProviderId, apiKey: string, signal?: AbortSignal): Promise<LoadedModels> {
  const spec = providerSpec(id)!;
  let response: Response;
  try {
    response = await fetch(spec.modelsUrl, { headers: { accept: 'application/json', ...spec.modelsHeaders(apiKey) }, signal });
  } catch {
    throw new Error(`Could not reach ${spec.label}. Check the connection.`);
  }
  if (response.status === 401 || response.status === 403) throw new Error(`${spec.label} rejected the key (HTTP ${response.status}).`);
  if (!response.ok) throw new Error(`${spec.label} could not list models (HTTP ${response.status}).`);
  const body = await response.json().catch(() => undefined) as { data?: { id?: unknown }[] } | undefined;
  if (!Array.isArray(body?.data)) throw new Error(`${spec.label} returned an unexpected model list.`);
  const offered = new Set(body.data.map((m) => m?.id).filter((v): v is string => typeof v === 'string'));
  const known = new Set(catalogModelIds(id));
  const usable = [...known].filter((m) => offered.has(m)).sort();
  return { usable, unknown: [...offered].filter((m) => !known.has(m)).length };
}

/** The vendor part of an id such as `deepseek/deepseek-chat` (OpenRouter); empty for providers whose ids have none. */
export const vendorOf = (modelId: string): string => (modelId.includes('/') ? modelId.split('/')[0]!.replace(/^~/, '') : '');
