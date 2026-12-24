import { Agent, type AgentMessage } from '@earendil-works/pi-agent-core';
import { Combobox } from './ui/combobox';
import { KeyStore } from './llm/key-store';
import { CUSTOM_LIMITS, isKnownModel, isValidModelId, loadEndpoints, loadModels, modelChoices, restoreExtraModels, routingPayload, PROVIDERS, providerSpec } from './llm/providers';
import './register-service-worker';
import { SessionDb, type SessionInfo } from './session/db';
import { makeRecorder, newSession, openSession, type OpenedSession } from './session/open';
import { PiEventLogger } from './session/pi-events';
import type { AgentMode, LogEvent, TurnEndReason } from './session/types';
import { workspaceTools } from './tools/agent-adapter';
import { ApprovalStore } from './tools/approvals';
import { createChangeReview } from './agent/change-review';
import { ToolDispatcher } from './tools/dispatcher';
import { displayLimits, limitsOf, pause, requestError, RETRY_POLICY, selectedModel } from './llm/model-runtime';
import { SpillStore } from './tools/spill-store';
import { estimateTokens, manageContext, modelSummarizer } from './session/context';
import { agentPathAllowed } from './agent/path-policy';
import { buildSystemPrompt } from './agent/prompt';
import { interactiveTools, type PlanDecision } from './agent/agent-tools';
import { createInteraction } from './agent/interaction';
import { latestTodos, type TodoItem } from './agent/todo';
import { classifyFailure, type LlmFailure, type ResponseInfo } from './llm/failure';
import { WasmTools } from './tools/worker-client';
import { credentials } from './llm/credentials';
import { matchesPick, openWorkspace, selectionPrompt, type AgentTarget } from './agent/workspace-target';
import { redactValue } from './session/recorder';
import type { StoreKind } from './vfs/store';
import { Workspace } from './vfs/workspace';
import type { SelectionRequest } from './tools/workspace-preview';
import { workspaceFiles } from './workspace-files';
import { initPaneResize } from './ui/pane-resize';
import { initTheme } from './ui/theme';
import { EXAMPLES, type Example } from './agent/examples';

// One workspace serves every real provider (the id keeps its first name so existing browsers keep their files).
const REAL_WORKSPACE_ID = 'byok-agent-demo-openai';
const provider = document.querySelector<HTMLSelectElement>('#provider')!;
const settings = document.querySelector<HTMLDialogElement>('#settings-dialog')!;
const keyFields = document.querySelector<HTMLElement>('#provider-fields')!;
const keyLabel = document.querySelector<HTMLElement>('#provider-key-label')!;
const keyScope = document.querySelector<HTMLElement>('#provider-scope')!;
const keyInput = document.querySelector<HTMLInputElement>('#provider-key')!;
const modelField = document.querySelector<HTMLElement>('#provider-model-field')!;
const routingField = document.querySelector<HTMLElement>('#provider-routing-field')!;
const routingStatus = document.querySelector<HTMLElement>('#routing-status')!;
const routeBox = new Combobox(document.querySelector<HTMLElement>('#provider-routing-box')!, { id: 'provider-routing', multi: true, placeholder: 'Any provider. Type to search, pick one or more.' });
const modelBox = new Combobox(document.querySelector<HTMLElement>('#provider-model-box')!, { id: 'provider-model', placeholder: 'Type to search, or type any model name', custom: isValidModelId });
const loadModelsButton = document.querySelector<HTMLButtonElement>('#load-models')!;
const modelsStatus = document.querySelector<HTMLElement>('#models-status')!;
const savedNote = document.querySelector<HTMLElement>('#provider-saved')!;
const forgetButton = document.querySelector<HTMLButtonElement>('#forget-keys')!;
const form = document.querySelector<HTMLFormElement>('#run-form')!;
const promptInput = document.querySelector<HTMLTextAreaElement>('#agent-prompt')!;
const modePicker = document.querySelector<HTMLSelectElement>('#agent-mode')!;
const access = document.querySelector<HTMLElement>('#agent-access')!;
const hint = document.querySelector<HTMLElement>('#agent-hint')!;
const exampleList = document.querySelector<HTMLUListElement>('#examples')!;
const addKeyButton = document.querySelector<HTMLButtonElement>('#add-key')!;
const sessionMenu = document.querySelector<HTMLElement>('#session-menu')!;
const sessionMenuButton = document.querySelector<HTMLButtonElement>('#session-menu-button')!;
const run = document.querySelector<HTMLButtonElement>('#run')!;
const stop = document.querySelector<HTMLButtonElement>('#stop')!;
const status = document.querySelector<HTMLElement>('#status')!;
const connection = document.querySelector<HTMLElement>('#connection')!;
const result = document.querySelector<HTMLElement>('#result')!;
const sentPrompt = document.querySelector<HTMLElement>('#sent-prompt')!;
const todoList = document.querySelector<HTMLElement>('#todo-list')!;
const askPanel = document.querySelector<HTMLElement>('#ask-panel')!;
const output = document.querySelector<HTMLElement>('.output-panel')!;
const outputEmpty = document.querySelector<HTMLElement>('#output-empty')!;
const contextInfo = document.querySelector<HTMLElement>('#context-info')!;
const sessionInfo = document.querySelector<HTMLElement>('#session-info')!;
const newSessionButton = document.querySelector<HTMLButtonElement>('#new-session')!;
const historyButton = document.querySelector<HTMLButtonElement>('#open-session-history')!;
const exportLogButton = document.querySelector<HTMLButtonElement>('#export-session-log')!;
const sessionDialog = document.querySelector<HTMLDialogElement>('#session-dialog')!;
const sessionHistoryList = document.querySelector<HTMLOListElement>('#session-history')!;
const sessionHistoryNote = document.querySelector<HTMLElement>('#session-history-note')!;
const closeSessionDialog = document.querySelector<HTMLButtonElement>('#close-session-dialog')!;
const retryWorkspace = document.querySelector<HTMLButtonElement>('#retry-workspace')!;
const revision = document.querySelector<HTMLElement>('#revision')!;
const panelLinks = document.querySelectorAll<HTMLButtonElement>('.panel-links button');
const panelHeadings = {
  files: document.querySelector<HTMLElement>('#files-heading')!,
  editor: document.querySelector<HTMLElement>('.editor-tabs')!,
  preview: document.querySelector<HTMLElement>('#preview-heading')!,
  agent: document.querySelector<HTMLElement>('#agent-heading')!,
};
const toolStatus: Record<string, string> = {
  REJECTED: 'Change rejected',
  STALE_REVISION: 'Workspace changed. Review a new proposal.',
  CONFLICT: 'Workspace changed. Review a new proposal.',
  EXPIRED: 'Approval expired',
  NOT_FOUND: 'File not found',
  PREVIEW_FAILED: 'Cannot review this change',
};
const modes = {
  ask: {
    access: 'Ask · Reads your files, changes nothing',
    instruction: 'Answer questions about the workspace. Explain the relevant code and cite paths when useful.',
  },
  plan: {
    access: 'Plan · Writes a plan, changes nothing',
    instruction: 'Investigate as needed and write an implementation plan with affected paths and verification steps. Keep the work at the planning stage. When the plan is ready, submit it with exit_plan_mode and stop.',
  },
  code: {
    access: 'Code · Suggests changes for you to approve',
    instruction: 'Use workspace tools to propose requested changes for the user to review. A rejected change must not be proposed again.',
  },
};

function renderTodos(items: readonly TodoItem[]) {
  todoList.replaceChildren(...items.map((item) => {
    const li = document.createElement('li');
    li.dataset.status = item.status;
    li.textContent = item.content;
    return li;
  }));
  todoList.hidden = items.length === 0;
}

function selectedMode(): keyof typeof modes {
  const value = modePicker.value;
  return value === 'plan' || value === 'code' ? value : 'ask';
}

function showPanel(name: keyof typeof panelHeadings, focus = false) {
  document.body.dataset.panel = name;
  for (const button of panelLinks) {
    if (button.dataset.panel === name) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
  if (focus) panelHeadings[name].focus({ preventScroll: true });
}

const NEEDS_KEY_STATUS = 'Add an API key to start';

const needsApiKey = () => !keyInput.value.trim();

function setStatus(text: string) {
  // Idle is only "Ready" when a request could actually be answered.
  if (text === 'Ready' || text === NEEDS_KEY_STATUS) text = needsApiKey() ? NEEDS_KEY_STATUS : 'Ready';
  status.textContent = text;
  status.dataset.state = text === 'Ready' ? 'ready' : text === NEEDS_KEY_STATUS ? 'needs-key'
    : /fail|unavailable|rejected|^Remove the|^Start a new/i.test(text) ? 'error' : '';
}

function responseLines(messages: AgentMessage[]) {
  return messages.flatMap((message) =>
    (message.role === 'assistant' && message.stopReason !== 'error') || message.role === 'toolResult'
      ? message.content.flatMap((part) => part.type === 'text' ? [part.text] : [])
      : []);
}

function userText(message: AgentMessage): string {
  if (message.role !== 'user') return '';
  return typeof message.content === 'string' ? message.content
    : message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

function main() {
  initPaneResize(document.querySelector<HTMLElement>('.workbench')!);
  initTheme(document.querySelector<HTMLSelectElement>('#theme')!);
  const review = createChangeReview(setStatus, () => showPanel('editor'));
  let target: AgentTarget | undefined;
  let picked: SelectionRequest | undefined;
  let providerBusy = true;
  let running = false;
  let fileEditing = false;
  let sessionDb: SessionDb | undefined;
  let session: OpenedSession | undefined;
  let sessionError = '';
  const releases = new Map<string, () => void>();
  // A tab owns the session it runs: the Web Lock is held until the tab closes or moves to another session.
  const claimSession = (id: string) => new Promise<boolean>((resolve) => {
    if (releases.has(id)) return resolve(true);
    void navigator.locks.request(`studio-session:${id}`, { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(false); return; }
      return new Promise<void>((release) => { releases.set(id, release); resolve(true); });
    }).catch(() => resolve(false));
  });
  const releaseSessions = () => {
    for (const [id, release] of releases) { release(); releases.delete(id); }
  };
  const updateControls = () => {
    const available = !providerBusy && !!target && session?.status === 'open';
    newSessionButton.disabled = providerBusy || !target;
    forgetButton.disabled = providerBusy || credentials.clearing;
    historyButton.disabled = exportLogButton.disabled = sessionMenuButton.disabled = providerBusy || session?.status !== 'open';
    const online = navigator.onLine;
    const mode = selectedMode();
    const codeNeedsCleanEditor = mode === 'code' && fileEditing;
    provider.disabled = providerBusy || fileEditing;
    keyInput.disabled = modelBox.disabled = routeBox.disabled = providerBusy;
    loadModelsButton.disabled = providerBusy || !keyInput.value.trim() || !navigator.onLine;
    promptInput.disabled = !available;
    for (const button of exampleList.querySelectorAll('button')) button.disabled = !available;
    modePicker.disabled = !available;
    run.disabled = !available || !promptInput.value.trim() || !online || codeNeedsCleanEditor;
    // One primary action at a time: Stop during a run, otherwise Add API key until there is one, otherwise Send.
    const needsKey = needsApiKey();
    stop.hidden = !running;
    addKeyButton.hidden = running || !needsKey;
    addKeyButton.disabled = providerBusy;
    run.hidden = running || needsKey;
    const permissions = codeNeedsCleanEditor ? 'Code · Save or cancel the draft before sending' : modes[mode].access;
    if (access.textContent !== permissions) access.textContent = permissions;
  };
  const updateConnection = () => {
    const spec = providerSpec(provider.value)!;
    const online = navigator.onLine;
    connection.dataset.state = online ? 'online' : 'offline';
    connection.textContent = online ? 'Online' : 'Offline · Local editing available';
    renderHint(spec, online);
    if (status.textContent === 'Ready' || status.textContent === NEEDS_KEY_STATUS) setStatus('Ready');
    updateControls();
  };
  // The line above the prompt says which model the next request goes to, with anything that changes where it goes, and what is
  // missing. The model part is a button that opens Settings, so nothing has to be hunted for there.
  const renderHint = (spec: NonNullable<ReturnType<typeof providerSpec>>, online: boolean) => {
    const needsKey = needsApiKey();
    hint.dataset.state = online && needsKey ? 'needs-key' : '';
    run.title = needsKey ? `Add your ${spec.label} API key in Settings first` : 'Send (Enter; Shift+Enter for a new line)';
    if (!online) { hint.textContent = `${spec.label} requires a connection. Your request stays in the composer.`; return; }
    const model = currentModelId(spec);
    const only = spec.id === 'openrouter' ? routeBox.values : [];
    const parts = [`${spec.label} · ${model}`];
    if (only.length) parts.push(`only ${only.join(', ')}`);
    if (!isKnownModel(spec.id, model)) parts.push('custom model');
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.id = 'model-chip';
    chip.textContent = parts.join(' · ');
    chip.title = 'Change the provider, key or model in Settings';
    chip.onclick = () => { settings.showModal(); (needsKey ? keyInput : modelBox.input).focus(); };
    // The status line and the Add API key button say this on screen; the note keeps it in the prompt's description.
    const note = document.createElement('span');
    note.className = 'hint-note sr-only';
    if (needsKey) { note.dataset.state = 'needs-key'; note.textContent = `Add your ${spec.label} API key to send.`; }
    hint.replaceChildren(chip, note);
  };
  const showRevision = (workspace?: Workspace, kind?: StoreKind) => {
    revision.dataset.state = workspace ? 'ready' : 'error';
    const storage = kind === 'idb' ? 'Local IndexedDB' : 'Local OPFS';
    revision.textContent = workspace ? `${storage} · Workspace revision ${workspace.revision}` : 'Local workspace unavailable';
  };
  const files = workspaceFiles({
    allowsExport: agentPathAllowed,
    onClosePreview: () => showPanel('editor', true),
    onWorkspaceChange: showRevision,
    onFileSelected: () => {
      const isHidden = panelHeadings.editor.offsetParent === null;
      showPanel('editor', isHidden);
    },
    onEditingChange: (editing) => {
      fileEditing = editing;
      updateControls();
    },
    onSelectionRequest: (request: SelectionRequest) => {
      if (fileEditing) {
        setStatus('Save or cancel the draft before asking AI');
        return;
      }
      if (providerBusy || !matchesPick(target, files.viewed, request)) {
        setStatus('Ask AI requires the active agent workspace. Samples and restored copies are local only.');
        return;
      }
      picked = request;
      modePicker.value = 'code';
      promptInput.value = selectionPrompt(request);
      updateControls();
      showPanel('agent', true);
      promptInput.focus();
    },
  });
  const currentModelId = (spec: { defaultModel: string }) => modelBox.value.trim() || spec.defaultModel;
  // Every provider's key and model are kept so switching providers loses nothing. They also persist on this device,
  // encrypted (see llm/key-store.ts), so the user is not asked to retype them after a reload.
  const saved = credentials.entries;
  let shown = '';
  const secretValues = () => {
    const values = new Set<string>();
    const add = (value: string) => { const trimmed = value.trim(); if (trimmed) values.add(trimmed); };
    add(keyInput.value);
    for (const entry of saved.values()) add(entry.key);
    return [...values].sort((a, b) => b.length - a.length);
  };
  const redact = (text: string) => {
    let out = text;
    for (const secret of secretValues()) out = out.split(secret).join('[redacted]');
    return out;
  };
  /** Fills the Vendor and Model lists from `ids`; `wanted` is selected when present, else the provider's default. */
  const fillModels = (spec: { defaultModel: string }, ids: readonly string[], wanted: string) => {
    // A saved name that is not in the list is a custom model the user typed earlier: keep it.
    const choice = ids.includes(wanted) || (wanted && isValidModelId(wanted)) ? wanted : ids.includes(spec.defaultModel) ? spec.defaultModel : (ids[0] ?? '');
    modelBox.setOptions(ids.map((id) => ({ value: id, text: id })));
    modelBox.setSelected(choice ? [choice] : []);
  };
  // OpenRouter only: after a model is chosen, ask which companies serve it so the user can restrict the request to some of them.
  const noteCustomModel = () => {
    const spec = providerSpec(provider.value);
    const custom = spec && modelBox.value && !isKnownModel(spec.id, modelBox.value);
    modelsStatus.textContent = custom
      ? `Custom model: not in the catalog, so a ${CUSTOM_LIMITS.contextWindow / 1000}k context and ${CUSTOM_LIMITS.maxTokens / 1000}k output are assumed.`
      : '';
  };
  let routingToken = 0;
  let modelLoadToken = 0;
  const refreshRouting = async (keep: readonly string[]) => {
    const token = ++routingToken;
    const spec = providerSpec(provider.value);
    routingField.hidden = spec?.id !== 'openrouter';
    if (spec?.id !== 'openrouter') {
      routeBox.setOptions([]);
      routeBox.setSelected([]);
      routingStatus.textContent = 'Leave empty to let OpenRouter choose.';
      return;
    }
    const model = modelBox.value;
    routeBox.setOptions([]);
    routeBox.setSelected([]);
    routingStatus.textContent = model ? 'Loading providers…' : 'Pick a model first.';
    if (!model) return;
    try {
      const choices = await loadEndpoints(model);
      if (token !== routingToken) return;
      routeBox.setOptions(choices);
      routeBox.setSelected(keep);
      routingStatus.textContent = choices.length ? `${choices.length} providers serve this model. Leave empty to let OpenRouter choose.` : 'No provider offers tools for this model.';
    } catch (error) {
      if (token !== routingToken) return;
      routingStatus.textContent = error instanceof Error ? error.message : 'Could not list providers.';
      return;
    }
    if (token !== routingToken) return;
    remember();
    updateConnection();
  };
  let modelIds: readonly string[] = [];
  const remember = () => {
    if (!shown || !providerSpec(shown)) return;
    const entry = { key: keyInput.value, model: modelBox.value, providers: routeBox.values };
    void credentials.remember(shown, entry);
  };
  const showSaved = () => {
    const others = PROVIDERS.filter((p) => p.id !== provider.value && saved.get(p.id)?.key.trim()).map((p) => p.label);
    savedNote.textContent = others.length ? `Keys also available in this tab: ${others.join(', ')}.` : '';
    forgetButton.hidden = !credentials.canForget;
  };
  credentials.subscribe(showSaved);
  const useExample = (example: Example) => {
    picked = undefined;
    modePicker.value = example.mode;
    promptInput.value = example.prompt;
    run.textContent = 'Send';
    updateControls();
    promptInput.focus();
  };
  const renderExamples = () => {
    exampleList.replaceChildren(...EXAMPLES.map((example) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = example.label;
      button.onclick = () => useExample(example);
      item.append(button);
      return item;
    }));
  };
  const renderSession = () => {
    sentPrompt.textContent = '';
    sentPrompt.hidden = true;
    result.textContent = '';
    outputEmpty.hidden = false;
    if (!session) {
      sessionInfo.textContent = sessionError || 'Session unavailable';
      return;
    }
    if (session.status === 'refused') {
      sessionInfo.textContent = `This session cannot be opened (${session.error.code}). Start a new session.`;
      return;
    }
    const { messages, turns } = session.derived;
    sessionInfo.textContent = turns.length === 0 ? 'New session' : `Session · ${turns.length} earlier ${turns.length === 1 ? 'turn' : 'turns'}`;
    const lastUser = messages.map((message) => message.role).lastIndexOf('user');
    if (lastUser < 0) return;
    const lines = responseLines(messages.slice(lastUser) as AgentMessage[]);
    if (turns.at(-1)?.reason === 'interrupted') lines.push('The previous run was interrupted before it finished.');
    sentPrompt.textContent = userText(messages[lastUser] as AgentMessage);
    sentPrompt.hidden = false;
    outputEmpty.hidden = true;
    result.textContent = lines.join('\n');
  };
  const loadSession = async (fresh: boolean, render = true): Promise<boolean> => {
    session = undefined;
    sessionError = '';
    if (render) sessionInfo.textContent = 'Opening session…';
    const engine = new WasmTools();
    try {
      sessionDb ??= await SessionDb.open();
      let created: SessionInfo | undefined;
      if (fresh) created = await newSession({ db: sessionDb, workspaceId: REAL_WORKSPACE_ID, now: Date.now() });
      session = await openSession({ db: sessionDb, engine, workspaceId: REAL_WORKSPACE_ID, now: Date.now(), claim: claimSession, prefer: created });
      for (const [id, release] of releases) {
        if (id !== session.info.id) { release(); releases.delete(id); }
      }
      contextInfo.textContent = '';
      renderTodos(session.status === 'open' ? latestTodos(session.events) : []);
      if (session.status === 'open') {
        const limits = displayLimits(provider.value, modelBox.value);
        const plan = await engine.sessionPlan(session.events, limits);
        if (plan.ok) {
          const compacted = session.derived.compactions ? ` · compacted ${session.derived.compactions}×` : '';
          contextInfo.textContent = `Context ≈ ${formatTokens(plan.tokens)} / ${formatTokens(plan.window)}${compacted}`;
        }
      }
    } catch (error) {
      sessionError = `Session storage unavailable: ${error instanceof Error ? error.message : String(error)}`;
      releaseSessions();
    } finally {
      engine.dispose();
    }
    if (render) renderSession();
    else if (session?.status === 'open') sessionInfo.textContent = `Session · ${session.derived.turns.length} ${session.derived.turns.length === 1 ? 'turn' : 'turns'}`;
    else if (!session) sessionInfo.textContent = sessionError;
    updateControls();
    return session?.status === 'open';
  };
  const contentText = (content: unknown): string => typeof content === 'string' ? content
    : Array.isArray(content) ? content.flatMap((part) => part && typeof part === 'object' && (part as { type?: unknown }).type === 'text' ? [String((part as { text?: unknown }).text ?? '')] : []).join('\n')
      : '';
  const clipText = (value: string, limit = 500) => value.length > limit ? value.slice(0, limit) + '…' : value;
  const describeEvent = (event: LogEvent): string => {
    const data = event.data as Record<string, unknown>;
    const message = data.message as Record<string, unknown> | undefined;
    const text = message ? clipText(contentText(message.content).replace(/\s+/g, ' ').trim(), 400) : '';
    switch (event.type) {
      case 'session/start': return `format ${String(data.format ?? '?')} · workspace ${String(data.workspaceId ?? '?')}`;
      case 'turn/start': return `${String(data.mode ?? '?')} · ${String(data.provider ?? '?')} · ${String(data.model ?? '?')}`;
      case 'turn/end': return `reason: ${String(data.reason ?? '?')}`;
      case 'system/message': return text;
      case 'user/message': return text;
      case 'assistant/message': return text || `[${Array.isArray(message?.content) ? message.content.length : 0} parts]`;
      case 'assistant/attempt': return `${String(message?.stopReason ?? 'failed')}${text ? ` · ${text}` : ''}`;
      case 'tool/call': return `${String(data.name ?? '?')}${data.toolCallId ? ` · ${String(data.toolCallId)}` : ''}`;
      case 'tool/result': return `${String(message?.toolName ?? '?')}${message?.isError ? ' · error' : ''}${text ? ` · ${text}` : ''}`;
      case 'approval/asked': return `${String(data.tool ?? '?')} · r${String(data.revision ?? '?')}`;
      case 'approval/decided': return `${String(data.approvalId ?? '?')} → ${String(data.outcome ?? '?')}`;
      case 'context/prune': return `${Array.isArray(data.seqs) ? data.seqs.length : 0} tool results pruned`;
      case 'compaction/start': return `${String(data.reason ?? '?')} · ${String(data.firstSeq ?? '?')}..${String(data.lastSeq ?? '?')}`;
      case 'compaction/end': return data.outcome === 'applied' ? `applied · ${clipText(String(data.summary ?? ''), 400)}` : String(data.outcome ?? 'cancelled');
      case 'todo/write': return Array.isArray(data.items) ? `${data.items.length} items` : '';
      case 'llm/retry': return `attempt ${String(data.attempt ?? '?')} · ${String(data.code ?? '?')} · ${String(data.delayMs ?? '?')} ms`;
      default: return '';
    }
  };
  async function showSessionHistory() {
    if (!sessionDb || session?.status !== 'open') return;
    sessionHistoryList.replaceChildren();
    sessionHistoryNote.textContent = 'Loading…';
    sessionDialog.showModal();
    try {
      const events = await sessionDb.loadEvents(session.info.id);
      const shown = events.slice(-1000);
      sessionHistoryNote.textContent = `${events.length} event${events.length === 1 ? '' : 's'} · API keys are redacted before writing${events.length > shown.length ? ` · showing the last ${shown.length}` : ''}`;
      sessionHistoryList.replaceChildren(...shown.map((event) => {
        const item = document.createElement('li');
        const type = document.createElement('span');
        type.className = 'event-type';
        type.textContent = `#${event.seq} ${event.type}`;
        const detail = document.createElement('span');
        detail.className = 'event-detail';
        const description = describeEvent(event);
        detail.textContent = description ? ` — ${description}` : '';
        item.append(type, detail);
        return item;
      }));
    } catch (error) {
      sessionHistoryNote.textContent = `Could not load session history: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  async function exportSessionLog() {
    if (!sessionDb || session?.status !== 'open') return;
    try {
      const events = await sessionDb.loadEvents(session.info.id);
      const payload = {
        recording: 1,
        name: `real-session-${session.info.id.slice(0, 8)}`,
        description: 'Session exported from Coding Studio; workspaceBefore and expect must be supplied before native replay.',
        workspaceId: session.info.workspaceId,
        sessionId: session.info.id,
        exportedAt: new Date().toISOString(),
        events,
      };
      const json = JSON.stringify(redactValue(payload, secretValues()), null, 2);
      const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `coding-studio-${payload.name}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      sessionHistoryNote.textContent = `Exported ${events.length} events.`;
    } catch (error) {
      sessionHistoryNote.textContent = `Session export failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  // The browser's popover does the opening, Escape and outside-click closing; this places it and keeps aria-expanded true to it.
  sessionMenu.popover = 'auto';
  sessionMenuButton.popoverTargetElement = sessionMenu;
  sessionMenu.addEventListener('beforetoggle', (event) => {
    if ((event as ToggleEvent).newState !== 'open') return;
    const anchor = sessionMenuButton.getBoundingClientRect();
    sessionMenu.style.top = `${anchor.bottom + 4}px`;
    sessionMenu.style.right = `${document.documentElement.clientWidth - anchor.right}px`;
  });
  sessionMenu.addEventListener('toggle', (event) => {
    const open = (event as ToggleEvent).newState === 'open';
    sessionMenuButton.setAttribute('aria-expanded', String(open));
    if (open) sessionMenu.querySelector<HTMLButtonElement>('button:enabled')?.focus();
  });
  window.addEventListener('resize', () => sessionMenu.hidePopover());
  const chooseSessionAction = (action: () => Promise<void>) => () => {
    // Close first, so focus is back on the menu button when a dialog later returns it.
    sessionMenu.hidePopover();
    sessionMenuButton.focus();
    void action();
  };
  historyButton.onclick = chooseSessionAction(showSessionHistory);
  exportLogButton.onclick = chooseSessionAction(exportSessionLog);
  closeSessionDialog.onclick = () => sessionDialog.close();
  newSessionButton.onclick = async () => {
    if (providerBusy || !target) return;
    providerBusy = true;
    updateControls();
    try {
      const opened = await loadSession(true);
      setStatus(opened ? 'Ready' : session?.status === 'refused' ? 'Session unavailable' : sessionError || 'Session unavailable');
    } finally {
      providerBusy = false;
      updateControls();
    }
  };
  window.addEventListener('online', updateConnection);
  window.addEventListener('offline', updateConnection);
  const showPreview = () => {
    files.openPreview();
    showPanel('preview', true);
  };
  document.querySelector<HTMLButtonElement>('#open-preview')!.onclick = showPreview;
  for (const button of panelLinks) {
    button.onclick = button.dataset.panel === 'preview' ? showPreview
      : () => showPanel(button.dataset.panel as keyof typeof panelHeadings, true);
  }
  document.querySelector<HTMLButtonElement>('#open-settings')!.onclick = () => settings.showModal();
  addKeyButton.onclick = () => {
    settings.showModal();
    keyInput.focus();
    // Once a key is typed the button is gone, so focus moves on to the prompt instead.
    settings.addEventListener('close', () => (addKeyButton.hidden ? promptInput : addKeyButton).focus(), { once: true });
  };
  const selectWorkspace = async () => {
    const spec = providerSpec(provider.value)!;
    providerBusy = true;
    routingToken++;
    modelLoadToken++;
    shown = provider.value;
    const restored = saved.get(provider.value);
    keyInput.value = restored?.key ?? '';
    modelsStatus.textContent = '';
    keyFields.hidden = false;
    modelField.hidden = false;
    keyLabel.textContent = spec.keyLabel;
    modelIds = modelChoices(spec.id);
    fillModels(spec, modelIds, restored?.model ?? '');
    noteCustomModel();
    void refreshRouting(restored?.providers ?? []);
    keyScope.textContent = `The key is sent only to ${spec.label}. ${spec.label} receives your request and tool results from My workspace. Device storage uses encryption when available.`;
    showSaved();
    renderExamples();
    updateConnection();
    retryWorkspace.hidden = true;
    outputEmpty.hidden = false;
    sentPrompt.textContent = '';
    sentPrompt.hidden = true;
    result.textContent = '';
    setStatus('Opening workspace…');
    void files.setActiveWorkspace(undefined);
    try {
      const active = await openWorkspace(REAL_WORKSPACE_ID);
      target = active;
      await files.setActiveWorkspace(active.workspace, active.kind);
      const opened = await loadSession(false);
      setStatus(opened ? 'Ready' : session?.status === 'refused' ? 'Session unavailable' : sessionError || 'Session unavailable');
    } catch (error) {
      target = undefined;
      releaseSessions();
      session = undefined;
      sessionInfo.textContent = sessionError || 'Session unavailable';
      setStatus('Workspace unavailable');
      result.textContent = error instanceof Error ? error.message : String(error);
      outputEmpty.hidden = true;
      retryWorkspace.hidden = false;
    } finally {
      providerBusy = false;
      updateControls();
    }
  };
  provider.onchange = selectWorkspace;
  modePicker.onchange = updateControls;
  modelBox.onChange = () => {
    remember();
    noteCustomModel();
    updateConnection();
    void refreshRouting(routeBox.values);
  };
  routeBox.onChange = () => { remember(); updateConnection(); };
  keyInput.oninput = () => { remember(); showSaved(); updateConnection(); };
  loadModelsButton.onclick = async () => {
    const spec = providerSpec(provider.value);
    const key = keyInput.value.trim();
    if (!spec || !key) return;
    const token = ++modelLoadToken;
    loadModelsButton.disabled = true;
    modelsStatus.textContent = 'Loading…';
    try {
      const { usable, unknown } = await loadModels(spec.id, key);
      if (token !== modelLoadToken || provider.value !== spec.id || keyInput.value.trim() !== key) return;
      if (usable.length) { modelIds = usable; fillModels(spec, modelIds, modelBox.value); remember(); updateConnection(); void refreshRouting(routeBox.values); }
      modelsStatus.textContent = `${usable.length} models for this key${unknown ? ` · ${unknown} more cannot be used here` : ''}. Choose a vendor and model above.`;
    } catch (error) {
      if (token !== modelLoadToken || provider.value !== spec.id || keyInput.value.trim() !== key) return;
      modelsStatus.textContent = error instanceof Error ? error.message : 'Could not load models.';
    } finally {
      updateControls();
    }
  };
  retryWorkspace.onclick = () => void selectWorkspace();
  forgetButton.onclick = async () => {
    if (providerBusy) return;
    providerBusy = true;
    modelLoadToken++;
    routingToken++;
    updateControls();
    try {
      if (await credentials.forgetAll()) {
        keyInput.value = '';
        modelsStatus.textContent = '';
      }
    } finally {
      providerBusy = false;
      updateConnection();
    }
  };
  restoreExtraModels();
  KeyStore.open()
    .then((store) => credentials.load(store))
    .finally(() => {
      // Start on a provider the user already has a key for.
      provider.value = (PROVIDERS.find((spec) => saved.get(spec.id)?.key.trim()) ?? PROVIDERS[0]!).id;
      void selectWorkspace();
    });

  promptInput.oninput = () => {
    if (!promptInput.value.trim()) picked = undefined;
    run.textContent = 'Send';
    updateControls();
  };
  promptInput.onkeydown = (event) => {
    // Enter sends and Shift+Enter starts a new line, as in chat apps. Ctrl/Cmd+Enter also sends. On a touch screen Enter stays
    // a new line, because the on-screen keyboard has no Shift and the Send button is right there. Composing text (IME) is never sent.
    const touch = matchMedia('(hover: none) and (pointer: coarse)').matches;
    const modified = event.ctrlKey || event.metaKey;
    if (event.key !== 'Enter' || event.isComposing || event.altKey || event.shiftKey || (touch && !modified)) return;
    event.preventDefault();
    if (!event.repeat && !run.disabled) form.requestSubmit(run);
  };

  // Holding Enter on Send must not repeat into the Stop button that takes its place.
  stop.onkeydown = (event) => { if (event.repeat) event.preventDefault(); };

  form.onsubmit = async (event) => {
    event.preventDefault();
    // Read focus before anything disables or hides the element that has it.
    const sentFromButton = document.activeElement === run;
    const sentFromComposer = form.contains(document.activeElement);
    const workspace = target?.workspace;
    const request = promptInput.value;
    const mode = selectedMode();
    const allowWrites = mode === 'code';
    if (run.disabled || !workspace || !request.trim() || (allowWrites && fileEditing)) return;
    const spec = providerSpec(provider.value)!;
    const key = keyInput.value.trim();
    if (!key) {
      setStatus(NEEDS_KEY_STATUS);
      settings.showModal();
      keyInput.focus();
      return;
    }
    if (secretValues().some((secret) => request.includes(secret))) {
      setStatus('Remove the API key from your request');
      promptInput.focus();
      return;
    }
    if (!sessionDb || session?.status !== 'open') {
      setStatus('Start a new session first');
      return;
    }
    if (!target || session.info.workspaceId !== workspace.id || REAL_WORKSPACE_ID !== workspace.id) {
      setStatus('Workspace and session differ. Reopen the workspace.');
      return;
    }
    if (picked) {
      providerBusy = true;
      updateControls();
      try {
        await workspace.refresh();
        if (!matchesPick(target, files.viewed, picked) || (allowWrites && fileEditing)) {
          setStatus('Workspace changed. Pick again or clear the draft.');
          return;
        }
      } catch {
        setStatus('Could not verify the selected workspace. Request not sent.');
        return;
      } finally {
        providerBusy = false;
        updateControls();
      }
    }
    stop.disabled = false;
    providerBusy = true;
    running = true;
    files.setAgentWriting(allowWrites);
    promptInput.value = '';
    updateControls();
    if (sentFromButton) stop.focus();
    sentPrompt.textContent = request;
    sentPrompt.hidden = false;
    outputEmpty.hidden = true;
    result.textContent = '';
    output.scrollTop = 0;
    setStatus('Running…');
    const worker = new WasmTools();
    const opened = session;
    let turnReason: TurnEndReason = 'error';
    let logger: PiEventLogger | undefined;
    let planDecision: PlanDecision | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let changeApplied = false;
    let keepDraft = false;
    let firstMessage = 0;
    let stopped = false;
    const renderResponse = (text: string) => {
      const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
      result.textContent = redact(text);
      if (follow) output.scrollTop = output.scrollHeight;
    };
    try {
      const dispatcher = new ToolDispatcher(workspace, new ApprovalStore(), worker, agentPathAllowed, { allowWrites, trackUndo: true });
      const { models, model, opts } = selectedModel(provider.value, key, modelBox.value);
      // Companies the user restricted an OpenRouter request to; empty means OpenRouter chooses.
      const onlyProviders = spec.id === 'openrouter' ? routeBox.values : [];
      const recorder = makeRecorder(opened, sessionDb, () => secretValues());
      logger = new PiEventLogger(recorder, { mode: mode as AgentMode, provider: provider.value, model: model.id });
      const log = logger;
      const limits = limitsOf(model);
      let lastResponse: ResponseInfo | undefined;
      let timedOut = false;
      const summarize = modelSummarizer(models, model, opts, limits.maxTokens, (payload) => routingPayload(payload, onlyProviders));
      const runAbort = new AbortController();
      let current: Agent | undefined;
      stop.onclick = () => {
        stopped = true;
        stop.disabled = true;
        setStatus('Stopping…');
        runAbort.abort();
        current?.abort();
      };
      // Pressure: shrink the history before the request that would not fit (prune old tool output, then summarise).
      let history = opened.derived;
      if (history.messages.length > 0) {
        const managed = await manageContext({
          db: sessionDb, recorder, engine: worker, sessionId: opened.info.id, limits, reason: 'pressure',
          extraTokens: estimateTokens(request), summarize, signal: runAbort.signal,
        });
        history = managed.derived;
        if (managed.compactions > 0) setStatus('Running…');
      }
      if (stopped) {
        turnReason = 'aborted';
        keepDraft = true;
        setStatus('Stopped');
        renderResponse('Stopped');
        return;
      }
      const agent = new Agent({
        initialState: {
          model, thinkingLevel: 'off',
          systemPrompt: buildSystemPrompt(modes[mode].instruction),
          // Resume: the log is the single source of the model's history (it already holds the leading system message).
          messages: history.messages as AgentMessage[],
          tools: [
            ...workspaceTools(dispatcher, workspace, worker, review, {
              asked: (approval) => log.approvalAsked(approval),
              decided: (id, outcome) => log.approvalDecided(id, outcome),
            }, new SpillStore(opened.info.id)),
            ...interactiveTools({
              mode: mode as AgentMode,
              interaction: createInteraction(askPanel, () => setStatus('Waiting for your answer')),
              onTodos: async (items) => {
                await recorder.record({ type: 'todo/write', ignorable: true, data: { items } });
                renderTodos(items);
              },
              onPlanDecision: (decision) => { planDecision = decision; },
            }),
          ],
        },
        // One call is one attempt: hidden library retries are off, and the answer's status and headers are kept for the failure mapper.
        streamFn: (activeModel, context, options) => {
          lastResponse = undefined;
          return models.streamSimple(activeModel, context, {
            ...options, ...opts, maxRetries: 0,
            onPayload: (payload) => routingPayload(payload, onlyProviders),
            onResponse: (response) => { lastResponse = { status: response.status, headers: response.headers }; },
          });
        },
        toolExecution: 'parallel', // each tool says whether it may overlap (see workspaceTools)
        beforeToolCall: async ({ toolCall }) => {
          if (dispatcher.isMutating(toolCall.name)) {
            if (!dispatcher.canWrite) return { block: true, reason: 'This agent mode can only read files' };
            if (!navigator.locks) return { block: true, reason: 'Workspace writes require Web Locks' };
          }
          return undefined;
        },
      });

      current = agent;
      // Idle watchdog: while a model request is open, silence for RETRY_POLICY.idleMs ends it as TIMEOUT instead of hanging the run.
      const disarm = () => { clearTimeout(idleTimer); idleTimer = undefined; };
      const arm = () => {
        disarm();
        idleTimer = setTimeout(() => { timedOut = true; agent.abort(); }, RETRY_POLICY.idleMs);
      };
      agent.subscribe((event) => {
        if (event.type === 'turn_start' || event.type === 'message_update' || (event.type === 'message_start' && event.message.role === 'assistant')) arm();
        else if (event.type === 'agent_end' || event.type === 'tool_execution_start' || (event.type === 'message_end' && event.message.role === 'assistant')) disarm();
      });
      let failureCode: string | undefined;
      agent.subscribe(log.handle);
      agent.subscribe((event) => {
        if (event.type === 'message_update' || event.type === 'message_end') {
          const partial = agent.state.streamingMessage;
          const messages = (partial ? [...agent.state.messages, partial] : agent.state.messages).slice(firstMessage);
          renderResponse(responseLines(messages).join('\n'));
        }
        if (event.type === 'tool_execution_start') {
          setStatus(dispatcher.isMutating(event.toolName) ? 'Preparing changes…' : 'Reading workspace…');
        }
        if (event.type !== 'tool_execution_end') return;
        const writes = dispatcher.isMutating(event.toolName);
        if (writes && !event.isError) changeApplied = true;
        if (writes || !changeApplied) {
          failureCode = event.isError ? (event.result.details?.code ?? 'TOOL_FAILED') : undefined;
        }
      });

      if (opened.derived.messages.length === 0) await log.logLeadingSystem(agent.state.messages[0] as never);
      firstMessage = agent.state.messages.length;
      const userMessage = { role: 'user' as const, content: request, timestamp: Date.now() };
      // A resumed session keeps its first system prompt, so a changed mode is announced to the model explicitly.
      const modeChanged = opened.derived.lastMode !== undefined && opened.derived.lastMode !== mode;
      await agent.prompt(modeChanged
        ? [{ role: 'system' as const, content: `Mode changed. ${modes[mode].instruction}`, timestamp: Date.now() }, userMessage]
        : [userMessage]);
      await workspace.refresh();
      await files.setActiveWorkspace(workspace, target.kind);
      // Failures: one mapper turns the last answer into a code; the engine decides whether and when to retry.
      const notes: string[] = [];
      let failure: LlmFailure | undefined;
      let retries = 0;
      let recoveredOverflow = false;
      for (;;) {
        const last = agent.state.messages.at(-1);
        failure = last?.role === 'assistant'
          ? classifyFailure(last, { contextWindow: limits.window, response: lastResponse, idleTimeout: timedOut, userStopped: stopped })
          : undefined;
        if (!failure || failure.code === 'ABORTED' || stopped) break;
        if (failure.code === 'CONTEXT_WINDOW_EXCEEDED') {
          // The provider refused the request as too large: compact once, then retry once; a second refusal is final.
          if (recoveredOverflow) break;
          recoveredOverflow = true;
          setStatus('Compacting context…');
          await log.endTurn('error');
          const recovered = await manageContext({
            db: sessionDb, recorder, engine: worker, sessionId: opened.info.id, limits, reason: 'overflow',
            summarize, signal: runAbort.signal,
          });
          if (recovered.compactions === 0 && recovered.pruned === 0) {
            notes.push(`The conversation is too large for this model. ${recovered.problem ?? ''}`.trim());
            break;
          }
          agent.state.messages = recovered.derived.messages as AgentMessage[];
          firstMessage = agent.state.messages.length;
          notes.push('Context was compacted and the request retried.');
        } else {
          const decision = await worker.retryDecision({
            code: failure.code, attempt: retries, retryAfterMs: failure.retryAfterMs, baseDelayMs: RETRY_POLICY.baseDelayMs,
          });
          if (!decision.ok || !decision.retry) {
            if (decision.ok && decision.reason === 'RETRY_AFTER_TOO_LONG') {
              notes.push(`The provider asked to wait ${Math.round((failure.retryAfterMs ?? 0) / 1000)} s, which is too long to wait here.`);
            }
            break;
          }
          retries++;
          await log.endTurn('error');
          await recorder.record({
            type: 'llm/retry', ignorable: true,
            data: { attempt: retries, code: failure.code, ...(failure.status ? { status: failure.status } : {}), delayMs: decision.delayMs },
          });
          setStatus(`Retrying in ${Math.ceil(decision.delayMs / 1000)} s (attempt ${retries + 1})…`);
          try {
            await pause(decision.delayMs, runAbort.signal);
          } catch {
            break; // Stop cancels the wait at once
          }
          agent.state.messages = agent.state.messages.slice(0, -1); // the failed answer is an attempt, not history
        }
        timedOut = false;
        lastResponse = undefined;
        setStatus('Running…');
        await agent.continue();
      }
      const providerError = !stopped && failure && failure.code !== 'ABORTED'
        ? (agent.state.errorMessage ? requestError(spec.label, agent.state.errorMessage) : failure.message)
        : undefined;
      const lines = responseLines(agent.state.messages.slice(firstMessage));
      lines.unshift(...notes);
      if (providerError) lines.push(providerError);
      renderResponse(lines.join('\n'));
      turnReason = stopped ? 'aborted' : providerError ? 'error' : 'completed';
      keepDraft = !changeApplied && (stopped || Boolean(providerError) || failureCode === 'STALE_REVISION' || failureCode === 'CONFLICT');

      const issue = stopped ? 'Stopped' : providerError ? 'Agent failed' : failureCode && (toolStatus[failureCode] ?? 'Tool failed');
      if (changeApplied) {
        setStatus(issue ? `Changes applied. ${issue}` : 'Changes applied');
      } else {
        setStatus(issue ?? 'Run finished');
      }
    } catch (error) {
      if (stopped) {
        turnReason = 'aborted';
        keepDraft = !changeApplied;
        setStatus(changeApplied ? 'Changes applied. Stopped' : 'Stopped');
        renderResponse('Stopped');
      } else {
        setStatus(changeApplied ? 'Changes applied. Refresh files to reload.' : 'Run failed');
        keepDraft = !changeApplied;
        const message = error instanceof Error ? error.message : String(error);
        renderResponse(message);
      }
    } finally {
      clearTimeout(idleTimer);
      worker.dispose();
      try {
        await logger?.endTurn(turnReason);
        await loadSession(false, false);
      } catch (error) {
        sessionInfo.textContent = `Session log failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      stop.onclick = null;
      stop.disabled = true;
      // An approved plan ends the run in Plan mode; the user applies it in Code mode, which is only selected here, never by the model.
      const planApproved = planDecision === 'approved';
      if (!keepDraft) picked = undefined;
      if (keepDraft) promptInput.value = request;
      if (planApproved) {
        modePicker.value = 'code';
        promptInput.value = 'Implement the approved plan.';
        keepDraft = false;
      }
      run.textContent = keepDraft ? 'Retry' : 'Send';
      // Back to the prompt if the run took focus away; a touch screen would open its keyboard, so it is left alone.
      const returnFocus = (document.activeElement === stop || (sentFromComposer && document.activeElement === document.body))
        && !matchMedia('(hover: none) and (pointer: coarse)').matches;
      providerBusy = false;
      running = false;
      files.setAgentWriting(false);
      updateControls();
      if (returnFocus) promptInput.focus();
      if (planApproved) setStatus('Plan approved · Code mode selected');
    }
  };
}

main();
