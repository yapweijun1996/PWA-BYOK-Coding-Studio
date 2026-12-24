// Starter requests shown while a conversation is empty. None of them deletes or moves a file.
import { t } from '../i18n';
import type { AgentMode } from '../session/types';

export interface Example {
  label: string;
  prompt: string;
  /** Selected together with the prompt, so an example that edits is not sent in a read-only mode. */
  mode: AgentMode;
}

export const EXAMPLES: readonly Example[] = [
  { label: t('examples.explainLabel'), prompt: t('examples.explainPrompt'), mode: 'ask' },
  { label: t('examples.testLabel'), prompt: t('examples.testPrompt'), mode: 'plan' },
  { label: t('examples.answerLabel'), prompt: t('examples.answerPrompt'), mode: 'code' },
  { label: t('examples.commentLabel'), prompt: t('examples.commentPrompt'), mode: 'code' },
];
