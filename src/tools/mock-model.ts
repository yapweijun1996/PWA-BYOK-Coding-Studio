import { createModels, createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';

const headers = Object.fromEntries(
  ['retry-count', 'lang', 'package-version', 'os', 'arch', 'runtime', 'runtime-version', 'timeout', 'helper-method']
    .map((name) => ['x-stainless-' + name, null]),
);

export function mockModel(baseUrl: string) {
  const models = createModels();
  models.setProvider(createProvider({
    id: 'mock', name: 'mock', baseUrl,
    auth: { apiKey: { name: 'mock', resolve: async () => ({ auth: {} }) } },
    models: [{
      id: 'mock-model', name: 'mock', api: 'openai-completions', provider: 'mock', baseUrl,
      reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8000, maxTokens: 1000, compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    }],
    api: openAICompletionsApi(),
  }));
  const model = models.getModel('mock', 'mock-model');
  if (!model) throw new Error('Mock model configuration is unavailable');
  return { models, model, opts: { apiKey: 'x', headers } };
}
