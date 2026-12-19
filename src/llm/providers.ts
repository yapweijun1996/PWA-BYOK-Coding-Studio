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

/** Whether text can be a model id at all. */
// Dot segments are refused so a typed name can never turn into a different URL path.
export const isValidModelId = (text: string): boolean => MODEL_ID.test(text) && !text.split('/').some((part) => part === '' || part === '.' || part === '..');

/** Builds the model for one provider; an empty `modelId` means the provider's default. */
export function realModel(id: RealProviderId, apiKey: string, modelId = '') {
  const spec = providerSpec(id)!;
  const wanted = modelId.trim() || spec.defaultModel;
  if (!isValidModelId(wanted)) throw new Error(`"${wanted.slice(0, 40)}" is not a valid model id`);
  const models = createModels();
  if (id === 'openai') models.setProvider(openaiProvider());
  else if (id === 'anthropic') models.setProvider(anthropicProvider());
  else models.setProvider(openrouterProvider());
  const model = models.getModel(id, wanted) ?? extraModels.get(`${id}:${wanted}`) ?? customModel(id, wanted);
  return { models, model, opts: { apiKey } };
}

function catalog(id: RealProviderId) {
  const models = createModels();
  models.setProvider(id === 'openai' ? openaiProvider() : id === 'anthropic' ? anthropicProvider() : openrouterProvider());
  return models.getModels(id);
}

/** Whether the app knows this model's real limits (catalog, or learned from the provider's own listing). */
export const isKnownModel = (id: RealProviderId, modelId: string): boolean =>
  catalog(id).some((m) => m.id === modelId) || extraModels.has(`${id}:${modelId}`);

/** What a model the app has no data for is assumed to allow. Conservative, so context management still has a window to work with. */
export const CUSTOM_LIMITS = { contextWindow: 128_000, maxTokens: 16_384 };

/**
 * A model typed by the user that the catalog and the provider's listing do not cover (a very new model, a private route).
 * It borrows API, base URL and compat settings from a known model of the same provider and assumes `CUSTOM_LIMITS`.
 */
function customModel(id: RealProviderId, modelId: string): CatalogModel {
  const all = catalog(id);
  const spec = providerSpec(id)!;
  const template = id === 'openrouter'
    ? all.find((m) => m.api === 'openai-completions' && !m.reasoning && vendorOf(m.id) === vendorOf(modelId)) ?? all.find((m) => m.api === 'openai-completions' && !m.reasoning)
    : all.find((m) => m.id === spec.defaultModel);
  if (!template) throw new Error(`${spec.label} has no model to base "${modelId}" on`);
  return {
    ...template, id: modelId, name: modelId, reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...CUSTOM_LIMITS,
  } as CatalogModel;
}

/** The chat models this app can drive for a provider, from pi-ai's catalog (it knows each model's limits and API). */
export const catalogModelIds = (id: RealProviderId): string[] => catalog(id).map((m) => m.id).sort();

// Models the provider offers that pi-ai's catalog does not list yet (OpenRouter adds models daily). They are built from the
// provider's own /models answer (context length, output limit, price, modalities) on top of a catalog model of the same
// API, and are only accepted when the provider says they support tools, which the agent needs.
type CatalogModel = ReturnType<typeof catalog>[number];
const extraModels = new Map<string, CatalogModel>();
const EXTRAS_STORAGE = 'studio-extra-models';

/** Catalog models plus those learned from Load models, sorted. */
export const modelChoices = (id: RealProviderId): string[] =>
  [...new Set([...catalogModelIds(id), ...[...extraModels.values()].filter((m) => m.provider === id).map((m) => m.id)])].sort();

interface ListedModel {
  id: string;
  name?: string;
  context_length?: number;
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string; input_cache_write?: string };
  top_provider?: { max_completion_tokens?: number | null };
  supported_parameters?: string[];
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
}

const perMillion = (value: string | undefined) => { const n = Math.round(Number(value) * 1e12) / 1e6; return Number.isFinite(n) && n >= 0 ? n : 0; };

/** Builds a usable model from an OpenRouter list entry, or undefined when the agent cannot use it. */
export function modelFromListing(entry: ListedModel): CatalogModel | undefined {
  const window = entry.context_length;
  if (!window || window <= 0 || !entry.supported_parameters?.includes('tools')) return undefined;
  if (entry.architecture?.output_modalities && !entry.architecture.output_modalities.includes('text')) return undefined;
  const vendor = vendorOf(entry.id);
  const options = catalog('openrouter').filter((m) => m.api === 'openai-completions');
  const template = options.find((m) => vendorOf(m.id) === vendor && !m.reasoning) ?? options.find((m) => !m.reasoning) ?? options[0];
  if (!template) return undefined;
  const reasoning = entry.supported_parameters.includes('reasoning');
  const limit = entry.top_provider?.max_completion_tokens;
  return {
    ...template, id: entry.id, name: entry.name ?? entry.id, reasoning,
    input: entry.architecture?.input_modalities?.includes('image') ? ['text', 'image'] : ['text'],
    cost: {
      input: perMillion(entry.pricing?.prompt), output: perMillion(entry.pricing?.completion),
      cacheRead: perMillion(entry.pricing?.input_cache_read), cacheWrite: perMillion(entry.pricing?.input_cache_write),
    },
    contextWindow: window,
    maxTokens: Math.max(1, Math.min(limit && limit > 0 ? limit : 16_384, Math.floor(window / 2))),
  } as CatalogModel;
}

/** Brings back the extra models learned in earlier visits so a saved choice still resolves. */
export function restoreExtraModels(): void {
  try {
    for (const m of JSON.parse(localStorage.getItem(EXTRAS_STORAGE) ?? '[]') as CatalogModel[]) {
      if (m?.provider === 'openrouter' && typeof m.id === 'string') extraModels.set(`openrouter:${m.id}`, m);
    }
  } catch { /* an unreadable list is just not restored */ }
}

function keepExtras(): void {
  try { localStorage.setItem(EXTRAS_STORAGE, JSON.stringify([...extraModels.values()])); } catch { /* storage full or blocked: not remembered */ }
}

export interface LoadedModels {
  /** Catalog models the key can use. */
  usable: string[];
  /** Models the provider offers that cannot be used here (not in the catalog and no tool support, or not text models). */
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
  const learned = new Set<string>();
  if (id === 'openrouter') {
    for (const entry of body.data as ListedModel[]) {
      if (typeof entry?.id !== 'string' || known.has(entry.id)) continue;
      const model = modelFromListing(entry);
      if (model) { extraModels.set(`openrouter:${entry.id}`, model); learned.add(entry.id); }
    }
    keepExtras();
  }
  const usable = [...new Set([...known, ...learned])].filter((m) => offered.has(m)).sort();
  return { usable, unknown: [...offered].filter((m) => !known.has(m) && !learned.has(m)).length };
}

/** The vendor part of an id such as `deepseek/deepseek-chat` (OpenRouter); empty for providers whose ids have none. */
export const vendorOf = (modelId: string): string => (modelId.includes('/') ? modelId.split('/')[0]!.replace(/^~/, '') : '');

export interface RoutingChoice {
  /** The provider slug OpenRouter accepts in `provider.only`. */
  value: string;
  text: string;
}

interface ListedEndpoint {
  provider_name?: string;
  tag?: string;
  quantization?: string | null;
  pricing?: { prompt?: string; completion?: string };
  supported_parameters?: string[];
}

/** The companies that serve one OpenRouter model (DeepInfra, Together, ...). Throws a short message on failure. */
export async function loadEndpoints(modelId: string, signal?: AbortSignal): Promise<RoutingChoice[]> {
  if (!isValidModelId(modelId)) throw new Error('Pick a model first.');
  let response: Response;
  try {
    response = await fetch(`https://openrouter.ai/api/v1/models/${modelId}/endpoints`, { headers: { accept: 'application/json' }, signal });
  } catch {
    throw new Error('Could not reach OpenRouter to list its providers.');
  }
  if (response.status === 404) throw new Error('OpenRouter lists no providers for this model.');
  if (!response.ok) throw new Error(`OpenRouter could not list providers (HTTP ${response.status}).`);
  const body = await response.json().catch(() => undefined) as { data?: { endpoints?: ListedEndpoint[] } } | undefined;
  const endpoints = body?.data?.endpoints;
  if (!Array.isArray(endpoints)) throw new Error('OpenRouter returned an unexpected provider list.');
  const out = new Map<string, RoutingChoice>();
  for (const e of endpoints) {
    const slug = e.tag?.split('/')[0]?.trim();
    // The agent needs tools, so an endpoint that says it has none is not offered.
    if (!slug || !e.provider_name || out.has(slug) || (e.supported_parameters && !e.supported_parameters.includes('tools'))) continue;
    const price = e.pricing ? ` · $${perMillion(e.pricing.prompt)}/${perMillion(e.pricing.completion)} per M tokens` : '';
    out.set(slug, { value: slug, text: `${e.provider_name}${price}` });
  }
  return [...out.values()].sort((a, b) => a.text.localeCompare(b.text));
}

/** Adds OpenRouter's `provider.only` to a request body so only the chosen companies serve it. Undefined leaves the body alone. */
export function routingPayload(payload: unknown, only: readonly string[]): unknown {
  if (!only.length || !payload || typeof payload !== 'object') return undefined;
  const body = payload as { provider?: Record<string, unknown> };
  return { ...body, provider: { ...body.provider, only: [...only] } };
}
