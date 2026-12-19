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
  /** OpenRouter fronts hundreds of models, so its model id is typed by the user. */
  modelEditable: boolean;
}

export const PROVIDERS: readonly ProviderSpec[] = [
  { id: 'openai', label: 'OpenAI', keyLabel: 'OpenAI API key', defaultModel: 'gpt-4.1-mini', modelEditable: false },
  { id: 'anthropic', label: 'Anthropic', keyLabel: 'Anthropic API key', defaultModel: 'claude-sonnet-5-5', modelEditable: false },
  { id: 'openrouter', label: 'OpenRouter', keyLabel: 'OpenRouter API key', defaultModel: 'anthropic/claude-sonnet-5.5', modelEditable: true },
];

export const providerSpec = (id: string): ProviderSpec | undefined => PROVIDERS.find((p) => p.id === id);

const MODEL_ID = /^[\w.:~/-]{1,100}$/;

/** Builds the model for one provider. `modelId` is only honoured where the provider lets the user choose. */
export function realModel(id: RealProviderId, apiKey: string, modelId = '') {
  const spec = providerSpec(id)!;
  const wanted = spec.modelEditable && modelId.trim() ? modelId.trim() : spec.defaultModel;
  if (!MODEL_ID.test(wanted)) throw new Error(`"${wanted.slice(0, 40)}" is not a valid model id`);
  const models = createModels();
  if (id === 'openai') models.setProvider(openaiProvider());
  else if (id === 'anthropic') models.setProvider(anthropicProvider());
  else models.setProvider(openrouterProvider());
  const model = models.getModel(id, wanted);
  if (!model) throw new Error(`${spec.label} has no model "${wanted}" in this app's catalog`);
  return { models, model, opts: { apiKey } };
}
