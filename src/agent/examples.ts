// Starter requests shown while a conversation is empty. None of them deletes or moves a file.
import type { AgentMode } from '../session/types';

export interface Example {
  label: string;
  prompt: string;
  /** Selected together with the prompt, so an example that edits is not sent in a read-only mode. */
  mode: AgentMode;
}

export const EXAMPLES: readonly Example[] = [
  { label: 'Explain src/a.js', prompt: 'Explain what src/a.js exports.', mode: 'ask' },
  { label: 'Plan a test for src/a.js', prompt: 'Plan how to add a test for the value exported by src/a.js.', mode: 'plan' },
  { label: 'Change the answer to 43', prompt: 'Change the exported answer in src/a.js to 43.', mode: 'code' },
  { label: 'Add a comment to src/a.js', prompt: 'Add a short comment to src/a.js that explains the export.', mode: 'code' },
];
