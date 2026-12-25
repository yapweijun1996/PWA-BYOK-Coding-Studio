import { Agent, type AgentMessage } from '@earendil-works/pi-agent-core';
import { Combobox } from './ui/combobox';
import { KeyStore } from './llm/key-store';
import { CUSTOM_LIMITS, isKnownModel, isValidModelId, loadEndpoints, loadModels, modelChoices, restoreExtraModels, routingPayload, PROVIDERS, providerSpec } from './llm/providers';
import { initPwa } from './pwa/updates';
import { SessionDb } from './session/db';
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
import { buildSystemPrompt, changedFilesNote } from './agent/prompt';
import { interactiveTools, type PlanDecision } from './agent/agent-tools';
import { createInteraction } from './agent/interaction';
import { latestTodos, type TodoItem } from './agent/todo';
import { classifyFailure, type LlmFailure, type ResponseInfo } from './llm/failure';
import { WasmTools } from './tools/worker-client';
import { credentials } from './llm/credentials';
import { matchesPick, openWorkspace, selectionPrompt, type AgentTarget } from './agent/workspace-target';
import { redactLogged, redactValue } from './session/recorder';
import { copyOnClick } from './ui/copy-button';
import { downloadFile } from './ui/download';
import { answerText, changesItem, outputItems, renderOutput, userText, type OutputItem } from './ui/agent-output';
import { changedFiles, earlierContent, editDiffs } from './ui/changed-files';
import { endText, exchanges, searchText, transcriptMarkdown, type Exchange } from './ui/transcript';
import { store, stored } from './tab-storage';
import type { StoreKind } from './vfs/store';
import { Workspace } from './vfs/workspace';
import type { SelectionRequest } from './tools/workspace-preview';
import { fileHash, workspaceFiles } from './workspace-files';
import { initPaneResize } from './ui/pane-resize';
import { initTheme } from './ui/theme';
import { EXAMPLES, type Example } from './agent/examples';
import { errorText, intlLocale, t, type Key } from './i18n';
import { initLanguageSetting } from './i18n/setting';

// One workspace serves every real provider (the id keeps its first name so existing browsers keep their files).
const REAL_WORKSPACE_ID = 'byok-agent-demo-openai';
const OWN_SESSION = 'studio-session'; // sessionStorage: the id of the session this tab runs
const provider = document.querySelector<HTMLSelectElement>('#provider')!;
const settings = document.querySelector<HTMLDialogElement>('#settings-dialog')!;
const keyFields = document.querySelector<HTMLElement>('#provider-fields')!;
const keyLabel = document.querySelector<HTMLElement>('#provider-key-label')!;
const keyScope = document.querySelector<HTMLElement>('#provider-scope')!;
const keyInput = document.querySelector<HTMLInputElement>('#provider-key')!;
const modelField = document.querySelector<HTMLElement>('#provider-model-field')!;
const routingField = document.querySelector<HTMLElement>('#provider-routing-field')!;
const routingStatus = document.querySelector<HTMLElement>('#routing-status')!;
const routeBox = new Combobox(document.querySelector<HTMLElement>('#provider-routing-box')!, { id: 'provider-routing', multi: true, placeholder: t('settings.routingPlaceholder') });
const modelBox = new Combobox(document.querySelector<HTMLElement>('#provider-model-box')!, { id: 'provider-model', placeholder: t('settings.modelPlaceholder'), custom: isValidModelId });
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
const answerActions = document.querySelector<HTMLElement>('#answer-actions')!;
const copyAnswer = document.querySelector<HTMLButtonElement>('#copy-answer')!;
const downloadAnswer = document.querySelector<HTMLButtonElement>('#download-answer')!;
const earlierTurns = document.querySelector<HTMLElement>('#earlier-turns')!;
const sessionBar = document.querySelector<HTMLElement>('.session-bar')!;
const sentPrompt = document.querySelector<HTMLElement>('#sent-prompt')!;
const todoList = document.querySelector<HTMLElement>('#todo-list')!;
const askPanel = document.querySelector<HTMLElement>('#ask-panel')!;
const output = document.querySelector<HTMLElement>('.output-panel')!;
const outputEmpty = document.querySelector<HTMLElement>('#output-empty')!;
const contextInfo = document.querySelector<HTMLElement>('#context-info')!;
const sessionInfo = document.querySelector<HTMLElement>('#session-info')!;
const newSessionButton = document.querySelector<HTMLButtonElement>('#new-session')!;
const conversationsButton = document.querySelector<HTMLButtonElement>('#open-conversations')!;
const conversationsDialog = document.querySelector<HTMLDialogElement>('#conversations-dialog')!;
const conversationsNote = document.querySelector<HTMLElement>('#conversations-note')!;
const conversationFilter = document.querySelector<HTMLInputElement>('#conversation-filter')!;
const conversationList = document.querySelector<HTMLUListElement>('#conversation-list')!;
const historyButton = document.querySelector<HTMLButtonElement>('#open-session-history')!;
const exportLogButton = document.querySelector<HTMLButtonElement>('#export-session-log')!;
const downloadSessionButton = document.querySelector<HTMLButtonElement>('#download-session')!;
const sessionDialog = document.querySelector<HTMLDialogElement>('#session-dialog')!;
const sessionHistoryList = document.querySelector<HTMLOListElement>('#session-history')!;
const sessionHistoryNote = document.querySelector<HTMLElement>('#session-history-note')!;
const closeConversations = document.querySelector<HTMLButtonElement>('#close-conversations')!;
const deleteAll = document.querySelector<HTMLButtonElement>('#delete-all-conversations')!;
const confirmDelete = document.querySelector<HTMLElement>('#confirm-delete-conversation')!;
const confirmDeleteText = document.querySelector<HTMLElement>('#delete-conversation-text')!;
const cancelDelete = document.querySelector<HTMLButtonElement>('#cancel-delete-conversation')!;
const applyDelete = document.querySelector<HTMLButtonElement>('#delete-conversation')!;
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
type StatusState = '' | 'error';
const toolStatus: Record<string, [Key & `status.${string}`, StatusState]> = {
  REJECTED: ['status.changeRejected', 'error'],
  STALE_REVISION: ['status.staleRevision', ''],
  CONFLICT: ['status.staleRevision', ''],
  EXPIRED: ['status.approvalExpired', ''],
  NOT_FOUND: ['status.fileNotFound', ''],
  PREVIEW_FAILED: ['status.cannotReview', ''],
};
// `access` is shown to the user; `instruction` is for the model and stays English.
const modes = {
  ask: {
    access: t('access.ask'),
    instruction: 'Answer questions about the workspace. Explain the relevant code and cite paths when useful.',
  },
  plan: {
    access: t('access.plan'),
    instruction: 'Investigate as needed and write an implementation plan with affected paths and verification steps. Keep the work at the planning stage. When the plan is ready, submit it with exit_plan_mode and stop.',
  },
  code: {
    access: t('access.code'),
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

const needsApiKey = () => !keyInput.value.trim();

/** The state is passed beside the text: nothing may read it back from the translated words. */
function setStatus(text: string, state: StatusState = '') {
  status.textContent = text;
  status.dataset.state = state;
}

/** Idle is only "Ready" when a request could actually be answered. */
function setIdleStatus() {
  const needsKey = needsApiKey();
  status.textContent = needsKey ? t('status.needsKey') : t('status.ready');
  status.dataset.state = needsKey ? 'needs-key' : 'ready';
}

const problemOf = (code = '') => t((toolStatus[code]?.[0] ?? 'status.toolFailed') as 'status.toolFailed');
const notice = (text: string): OutputItem => ({ kind: 'notice', text });

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

function main() {
  initPaneResize(document.querySelector<HTMLElement>('.workbench')!);
  initTheme(document.querySelector<HTMLSelectElement>('#theme')!);
  const review = createChangeReview(setStatus, () => showPanel('editor'));
  let target: AgentTarget | undefined;
  let picked: SelectionRequest | undefined;
  /** What the last run put into the composer and nobody would miss there: a request that is in the log, or the approved plan. */
  let putBack = '';
  let providerBusy = true;
  let running = false;
  let fileEditing = false;
  let sessionDb: SessionDb | undefined;
  let session: OpenedSession | undefined;
  let sessionError = '';
  const releases = new Map<string, () => void>();
  /** The session of this tab, also after a reload: another tab can have used a newer one. */
  let ownSession = stored(OWN_SESSION) ?? undefined;
  /** The open session is from before the last turn, because it could not be loaded again after it. The next request loads it first. */
  let behindLog = false;
  // Updating reloads the page, so it waits while that would lose work. The update module checks the page itself for the rest.
  initPwa(() => fileEditing ? 'draft' : providerBusy ? 'working' : null);
  const sessionLock = (id: string) => `studio-session:${id}`;
  // A tab owns the session it runs: the Web Lock is held until the tab closes or moves to another session.
  const claimSession = (id: string) => new Promise<boolean>((resolve) => {
    if (releases.has(id)) return resolve(true);
    void navigator.locks.request(sessionLock(id), { ifAvailable: true }, (lock) => {
      if (!lock) { resolve(false); return; }
      return new Promise<void>((release) => { releases.set(id, release); resolve(true); });
    }).catch(() => resolve(false));
  });
  const releaseSession = (id: string) => {
    releases.get(id)?.();
    releases.delete(id);
  };
  /** Leaves the tab with the lock of the session it has open, if any. */
  const releaseOthers = () => {
    for (const id of releases.keys()) {
      if (id !== session?.info.id) releaseSession(id);
    }
  };
  const updateControls = () => {
    const available = !providerBusy && !!target && session?.status === 'open';
    newSessionButton.disabled = providerBusy || !target;
    forgetButton.disabled = providerBusy || credentials.clearing;
    // A session that cannot be opened leaves the way to the other conversations.
    sessionMenuButton.disabled = conversationsButton.disabled = providerBusy || !target || !sessionDb;
    historyButton.disabled = exportLogButton.disabled = providerBusy || session?.status !== 'open';
    downloadSessionButton.disabled = providerBusy || session?.status !== 'open' || session.derived.turns.length === 0;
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
    copyAnswer.disabled = downloadAnswer.disabled = running; // the answer is not complete yet
    addKeyButton.hidden = running || !needsKey;
    addKeyButton.disabled = providerBusy;
    run.hidden = running || needsKey;
    const permissions = codeNeedsCleanEditor ? t('access.codeDirty') : modes[mode].access;
    if (access.textContent !== permissions) access.textContent = permissions;
  };
  const updateConnection = () => {
    const spec = providerSpec(provider.value)!;
    const online = navigator.onLine;
    connection.dataset.state = online ? 'online' : 'offline';
    connection.textContent = online ? t('bar.online') : t('bar.offline');
    renderHint(spec, online);
    if (status.dataset.state === 'ready' || status.dataset.state === 'needs-key') setIdleStatus();
    updateControls();
  };
  // The line above the prompt says which model the next request goes to, with anything that changes where it goes, and what is
  // missing. The model part is a button that opens Settings, so nothing has to be hunted for there.
  const renderHint = (spec: NonNullable<ReturnType<typeof providerSpec>>, online: boolean) => {
    const needsKey = needsApiKey();
    hint.dataset.state = online && needsKey ? 'needs-key' : '';
    run.title = needsKey ? t('composer.addKeyFirstTitle', { provider: spec.label }) : t('composer.sendTitle');
    if (!online) { hint.textContent = t('composer.hintOffline', { provider: spec.label }); return; }
    const model = currentModelId(spec);
    const only = spec.id === 'openrouter' ? routeBox.values : [];
    const parts = [`${spec.label} · ${model}`];
    if (only.length) parts.push(t('composer.only', { providers: only.join(', ') }));
    if (!isKnownModel(spec.id, model)) parts.push(t('composer.customModel'));
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.id = 'model-chip';
    chip.textContent = parts.join(' · ');
    chip.title = t('composer.chipTitle');
    chip.onclick = () => { settings.showModal(); (needsKey ? keyInput : modelBox.input).focus(); };
    // The status line and the Add API key button say this on screen; the note keeps it in the prompt's description.
    const note = document.createElement('span');
    note.className = 'hint-note sr-only';
    if (needsKey) { note.dataset.state = 'needs-key'; note.textContent = t('composer.keyNote', { provider: spec.label }); }
    hint.replaceChildren(chip, note);
  };
  const showRevision = (workspace?: Workspace, kind?: StoreKind) => {
    revision.dataset.state = workspace ? 'ready' : 'error';
    const storage = kind === 'idb' ? t('bar.localIdb') : t('bar.localOpfs');
    revision.textContent = workspace ? t('bar.revision', { storage, revision: workspace.revision }) : t('bar.noWorkspace');
    if (workspace && workspace === target?.workspace) {
      for (const [box, { items, toolResults }] of shownTurns) renderTurn(box, items, toolResults); // a file may be back to what it was
    }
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
        setStatus(t('status.saveDraftFirst'));
        return;
      }
      if (providerBusy || !matchesPick(target, files.viewed, request)) {
        setStatus(t('status.askNeedsWorkspace'));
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
    for (const secret of secretValues()) out = out.split(secret).join(t('agent.redacted'));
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
      ? t('settings.customModel', { context: CUSTOM_LIMITS.contextWindow / 1000, output: CUSTOM_LIMITS.maxTokens / 1000 })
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
      routingStatus.textContent = t('settings.routingAny');
      return;
    }
    const model = modelBox.value;
    routeBox.setOptions([]);
    routeBox.setSelected([]);
    routingStatus.textContent = model ? t('settings.loadingProviders') : t('settings.pickModel');
    if (!model) return;
    try {
      const choices = await loadEndpoints(model);
      if (token !== routingToken) return;
      routeBox.setOptions(choices);
      routeBox.setSelected(keep);
      routingStatus.textContent = choices.length ? t('settings.providersServe', { count: choices.length }) : t('settings.noToolProvider');
    } catch (error) {
      if (token !== routingToken) return;
      routingStatus.textContent = error instanceof Error ? errorText(error) : t('settings.providersFailed');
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
    savedNote.textContent = others.length ? t('settings.otherKeys', { providers: others.join(', ') }) : '';
    forgetButton.hidden = !credentials.canForget;
  };
  credentials.subscribe(showSaved);
  const useExample = (example: Example) => {
    picked = undefined;
    modePicker.value = example.mode;
    promptInput.value = example.prompt;
    run.textContent = t('composer.send');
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
  /** The turns on screen by their box. The files in `toolResults` are listed below each, compared with the workspace as it is now. */
  const shownTurns = new Map<HTMLElement, { items: OutputItem[]; toolResults: AgentMessage[] }>();
  const hashOf = (path: string) => target ? fileHash(target.workspace, path) : null;
  const renderTurn = (box: HTMLElement, items: OutputItem[], toolResults: AgentMessage[]) => {
    shownTurns.set(box, { items, toolResults });
    renderOutput(box, [...items, ...changesItem(toolResults, target && hashOf, box !== result)], redact);
  };
  /** The latest turn; the ones before it are in `earlierTurns`. */
  const renderResult = (items: OutputItem[], toolResults: AgentMessage[] = []) => {
    renderTurn(result, items, toolResults);
    answerActions.hidden = !answerText(result);
  };
  const loggedTurn = ({ messages, end }: Exchange): [OutputItem[], AgentMessage[]] => {
    const ending = endText(end);
    return [[...outputItems(messages, problemOf), ...(ending ? [notice(ending)] : [])], messages.filter(({ role }) => role === 'toolResult')];
  };
  /** Adds the turns that are not there yet: a log only grows, so the ones on screen stay as they are. */
  const renderEarlier = (turns: Exchange[]) => {
    for (const turn of turns.slice(earlierTurns.childElementCount)) {
      const request = document.createElement('p');
      request.className = 'sent-prompt';
      request.textContent = redact(turn.request);
      const box = document.createElement('div');
      box.className = 'turn-result';
      renderTurn(box, ...loggedTurn(turn));
      const entry = document.createElement('div');
      entry.className = 'earlier-turn';
      entry.append(request, box);
      if (answerText(box)) {
        const [copy, download] = [t('copy.answer'), t('download.answer')].map((label) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'compact';
          button.textContent = label;
          return button;
        }) as [HTMLButtonElement, HTMLButtonElement];
        copyOnClick(copy, () => answerText(box), box);
        download.onclick = () => downloadAnswerOf(box);
        const actions = document.createElement('div');
        actions.className = 'actions answer-actions';
        actions.append(copy, download);
        entry.append(actions);
      }
      earlierTurns.append(entry);
    }
  };
  const clearOutput = () => {
    earlierTurns.replaceChildren();
    shownTurns.clear();
    sentPrompt.textContent = '';
    sentPrompt.hidden = true;
    renderResult([]);
    outputEmpty.hidden = false;
  };
  let latestWanted = false;
  /** Scrolls to the latest request; the earlier turns are above it. A hidden pane scrolls once it is shown. */
  const showLatest = () => {
    latestWanted = output.clientHeight === 0;
    if (latestWanted) return;
    output.scrollTop = 0;
    if (earlierTurns.childElementCount) {
      output.scrollTop = earlierTurns.getBoundingClientRect().bottom - sessionBar.getBoundingClientRect().bottom;
    }
  };
  new ResizeObserver(() => { if (latestWanted) showLatest(); }).observe(output);
  output.addEventListener('click', (event) => {
    const button = event.target instanceof Element && event.target.closest<HTMLElement>('.agent-changes [data-path]');
    const path = button && button.dataset.path;
    const turn = button && shownTurns.get(button.closest<HTMLElement>('.turn-result')!);
    if (!path || !turn) return;
    const { toolResults } = turn;
    const file = changedFiles(toolResults).find((changed) => changed.path === path);
    void (async () => {
      const problem = await files.openFile(path, file && {
        line: file.line, deleted: file.kind === 'deleted', before: file.before[0]!.hash, diffs: editDiffs(toolResults, file).map(redact),
        earlier: (current) => earlierContent(toolResults, file, current),
      });
      if (problem) setStatus(problem);
    })().catch((error) => setStatus(errorText(error)));
  });
  copyOnClick(copyAnswer, () => answerText(result), result);
  const downloadMarkdown = (name: string, text: string) => {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString(); // the user's own time
    downloadFile(`${name}-${local.slice(0, 16).replace('T', '-').replace(':', '')}.md`, new Blob([text], { type: 'text/markdown' }));
  };
  const downloadAnswerOf = (box: HTMLElement) => downloadMarkdown('answer', `${answerText(box)}\n`);
  downloadAnswer.onclick = () => downloadAnswerOf(result);
  const renderSession = () => {
    clearOutput();
    if (!session) {
      sessionInfo.textContent = sessionError || t('status.sessionUnavailable');
      return;
    }
    if (session.status === 'refused') {
      sessionInfo.textContent = t('session.refused', { code: session.error.code });
      return;
    }
    const { turns } = session.derived;
    sessionInfo.textContent = turns.length === 0 ? t('session.new') : t('session.earlier', { count: turns.length });
    // From the log and not from the model's history, because compaction replaces the older turns there.
    const logged = exchanges(session.events);
    const latest = logged.pop();
    if (!latest) return;
    renderEarlier(logged);
    sentPrompt.textContent = redact(latest.request);
    sentPrompt.hidden = false;
    outputEmpty.hidden = true;
    renderResult(...loggedTurn(latest));
    showLatest();
  };
  /** Opens a new session or `wanted`. When that fails the tab goes on with `back`, the session it had open until now. */
  const loadSession = async (fresh: boolean, { render = true, wanted = ownSession, back }: { render?: boolean; wanted?: string; back?: OpenedSession } = {}): Promise<boolean> => {
    const shownInfo = sessionInfo.textContent;
    let loaded = false;
    session = undefined;
    sessionError = '';
    if (render) sessionInfo.textContent = t('session.opening');
    const engine = new WasmTools();
    try {
      sessionDb ??= await SessionDb.open(undefined, (data) => redactLogged(data, secretValues()));
      const prefer = fresh ? (await newSession({ db: sessionDb, workspaceId: REAL_WORKSPACE_ID, now: Date.now() })).id : wanted;
      session = await openSession({ db: sessionDb, engine, workspaceId: REAL_WORKSPACE_ID, now: Date.now(), claim: claimSession, prefer });
      loaded = true;
      behindLog = false;
      ownSession = session.info.id;
      store(OWN_SESSION, ownSession);
      contextInfo.textContent = '';
      renderTodos(session.status === 'open' ? latestTodos(session.events) : []);
      if (session.status === 'open') {
        const limits = displayLimits(provider.value, modelBox.value);
        const plan = await engine.sessionPlan(session.events, limits);
        if (plan.ok) {
          const values = { tokens: formatTokens(plan.tokens), window: formatTokens(plan.window) };
          contextInfo.textContent = session.derived.compactions
            ? t('session.compacted', { ...values, count: session.derived.compactions }) : t('session.contextInfo', values);
        }
      }
    } catch (error) {
      sessionError = t('session.storageUnavailable', { message: errorText(error) });
      session ??= back; // set already when only the size of the context could not be worked out
    } finally {
      releaseOthers();
      engine.dispose();
    }
    if (session && !loaded) sessionInfo.textContent = shownInfo; // everything else of `back` is still on screen
    else if (render) renderSession();
    else if (session?.status === 'open') sessionInfo.textContent = t('session.turns', { count: session.derived.turns.length });
    else if (!session) sessionInfo.textContent = sessionError;
    updateControls();
    return loaded && session?.status === 'open';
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
      case 'session/start': return t('event.sessionStart', { format: String(data.format ?? '?'), workspace: String(data.workspaceId ?? '?') });
      case 'turn/start': return `${String(data.mode ?? '?')} · ${String(data.provider ?? '?')} · ${String(data.model ?? '?')}`;
      case 'turn/end': return t('event.turnEnd', { reason: String(data.reason ?? '?') });
      case 'system/message': return text;
      case 'user/message': return text;
      case 'assistant/message': return text || t('event.parts', { count: Array.isArray(message?.content) ? message.content.length : 0 });
      case 'assistant/attempt': return `${String(message?.stopReason ?? t('event.failed'))}${text ? ` · ${text}` : ''}`;
      case 'tool/call': return `${String(data.name ?? '?')}${data.toolCallId ? ` · ${String(data.toolCallId)}` : ''}`;
      case 'tool/result': return `${String(message?.toolName ?? '?')}${message?.isError ? ` · ${t('event.error')}` : ''}${text ? ` · ${text}` : ''}`;
      case 'approval/asked': return `${String(data.tool ?? '?')} · r${String(data.revision ?? '?')}`;
      case 'approval/decided': return `${String(data.approvalId ?? '?')} → ${String(data.outcome ?? '?')}`;
      case 'context/prune': return t('event.pruned', { count: Array.isArray(data.seqs) ? data.seqs.length : 0 });
      case 'compaction/start': return `${String(data.reason ?? '?')} · ${String(data.firstSeq ?? '?')}..${String(data.lastSeq ?? '?')}`;
      case 'compaction/end': return data.outcome === 'applied' ? t('event.applied', { summary: clipText(String(data.summary ?? ''), 400) }) : String(data.outcome ?? t('event.cancelled'));
      case 'todo/write': return Array.isArray(data.items) ? t('event.items', { count: data.items.length }) : '';
      case 'llm/retry': return t('event.retry', { attempt: String(data.attempt ?? '?'), code: String(data.code ?? '?'), delay: String(data.delayMs ?? '?') });
      default: return '';
    }
  };
  const switchSession = async (load: () => Promise<boolean>) => {
    if (providerBusy || !target) return;
    const left = session?.info.id;
    providerBusy = true;
    updateControls();
    try {
      const opened = await load();
      if (session?.info.id !== left) {
        // The request to retry and the plan belong to the conversation that was left. A draft of the user stays.
        run.textContent = t('composer.send');
        if (putBack && promptInput.value === putBack) {
          promptInput.value = '';
          picked = undefined;
        }
        putBack = '';
      }
      if (opened) setIdleStatus();
      else setStatus(sessionError || t('status.sessionUnavailable'), 'error');
    } finally {
      providerBusy = false;
      updateControls();
    }
  };
  const openConversation = async (id: string) => {
    // Claimed first: loadSession would start an empty session instead of one that another tab owns.
    if (!(await claimSession(id))) {
      conversationsNote.textContent = t('conversations.locked');
      return;
    }
    // Another tab can have deleted it after the list was drawn; loadSession would open a different one.
    if (!(await sessionDb!.sessionsOf(REAL_WORKSPACE_ID)).some((known) => known.id === id)) {
      releaseSession(id);
      if (await listConversations()) conversationsNote.textContent = t('conversations.gone');
      closeConversations.focus();
      return;
    }
    conversationsDialog.close();
    await switchSession(async () => {
      const { workspace, kind } = target!;
      const shown = workspace.revision;
      try {
        // Files can have changed in another tab, also by this conversation, and its list compares them with this workspace.
        await workspace.refresh();
        if (workspace.revision !== shown) await files.setActiveWorkspace(workspace, kind);
      } catch { /* the conversation can be read without the files; the next run reports a workspace that cannot be read */ }
      return loadSession(false, { wanted: id, back: session });
    });
    // The button was disabled meanwhile, which drops the focus, unless the user has gone on to something else.
    if (document.activeElement === document.body) sessionMenuButton.focus();
  };
  /** Asks before deleting `ids`; `from` is the button that asked. A session that another tab has opened meanwhile stays. */
  const askDelete = (ids: string[], question: string, deleted: (count: number) => string, from: HTMLButtonElement) => {
    confirmDeleteText.textContent = question;
    confirmDelete.hidden = false;
    cancelDelete.onclick = () => {
      confirmDelete.hidden = true;
      from.focus();
    };
    applyDelete.onclick = async () => {
      confirmDelete.hidden = true;
      const row = shownConversations().indexOf(from.parentElement!);
      const claimed: string[] = [];
      let note = t('conversations.locked');
      try {
        for (const id of ids) if (await claimSession(id)) claimed.push(id);
        const deleting = () => sessionDb!.deleteSessions(claimed);
        if (session && claimed.includes(session.info.id)) await switchSession(async () => { await deleting(); return loadSession(true); }); // this tab needs one to go on with
        else await deleting();
        if (claimed.length) note = deleted(claimed.length);
      } catch (error) {
        note = t('conversations.deleteFailed', { message: errorText(error) });
      }
      const listed = await listConversations();
      // After the list is drawn, which would show them as open in another tab. When deleting failed, this tab keeps its own.
      for (const id of claimed) if (id !== session?.info.id) releaseSession(id);
      if (listed) conversationsNote.textContent = note;
      (shownConversations()[row]?.querySelector<HTMLButtonElement>('button:enabled') ?? closeConversations).focus();
    };
    cancelDelete.focus();
  };
  const shownConversations = () => [...conversationList.querySelectorAll<HTMLElement>('li:not([hidden])')];
  /** What was said in the listed conversations, by session. Read at the first search after the list was opened, because logs can be large. */
  type Contents = { texts: Map<string, string>; complete: boolean };
  let contents: Contents | undefined;
  const readContents = async () => {
    const reading: Contents = { texts: new Map(), complete: false };
    contents = reading;
    let failure: unknown;
    for (const { dataset: { id } } of [...conversationList.children] as HTMLElement[]) {
      try {
        const events = await sessionDb!.loadEvents(id!);
        if (contents !== reading) return; // the list was closed or opened again
        reading.texts.set(id!, searchText(events, redact).replace(/\s+/g, ' '));
      } catch (error) {
        if (contents !== reading) return;
        failure = error; // only this one is left out, and the note says so
      }
    }
    if (failure !== undefined && !reading.texts.size) {
      contents = undefined; // none can be read: the next search tries again
      conversationsNote.textContent = t('conversations.failed', { message: errorText(failure) });
      return;
    }
    reading.complete = true;
    filterConversations();
  };
  /** Shows the conversations with every typed word in their title, time or content. "Delete all" is only there when all of them are on screen. */
  const filterConversations = () => {
    const words = conversationFilter.value.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = [...conversationList.children] as HTMLElement[];
    for (const row of rows) {
      const match = row.querySelector('.conversation-match')!;
      match.textContent = '';
      const head = row.querySelector('.conversation-open')!.textContent!.toLowerCase();
      const content = contents?.texts.get(row.dataset.id!) ?? '';
      const said = content.toLowerCase();
      row.hidden = !words.every((word) => head.includes(word) || said.includes(word));
      const inside = words.find((word) => !head.includes(word));
      if (inside && !row.hidden) { // says why it is listed
        const start = Math.max(0, said.indexOf(inside) - 12);
        match.textContent = `${start ? '…' : ''}${clipText(content.slice(start), 160)}`;
      }
    }
    deleteAll.hidden = words.length > 0 || conversationList.querySelectorAll('.conversation-delete').length < 2;
    conversationFilter.hidden = rows.length === 0;
    const unread = contents?.complete ? rows.filter(({ dataset: { id } }) => !contents!.texts.has(id!)).length : 0;
    conversationsNote.textContent = rows.length === 0 ? t('conversations.empty')
      : !words.length ? t('conversations.note')
      : contents?.complete ? [t('conversations.found', { count: shownConversations().length }), ...(unread ? [t('conversations.unread', { count: unread })] : [])].join(' ')
      : t('session.loading');
  };
  conversationFilter.oninput = () => {
    confirmDelete.hidden = true; // it can be about one that is no longer shown
    if (!contents && conversationFilter.value.trim()) void readContents();
    filterConversations();
  };
  conversationsDialog.addEventListener('close', () => { contents = undefined; });
  async function showConversations() {
    if (!sessionDb) return;
    conversationFilter.value = '';
    conversationFilter.hidden = true;
    conversationList.replaceChildren();
    conversationsNote.textContent = t('session.loading');
    confirmDelete.hidden = deleteAll.hidden = true;
    conversationsDialog.showModal();
    await listConversations();
  }
  /** Draws the list as it is now; false when it could not be loaded, which the note then says. */
  async function listConversations(): Promise<boolean> {
    if (!sessionDb) return false;
    try {
      const [conversations, locks] = await Promise.all([sessionDb.conversationsOf(REAL_WORKSPACE_ID), navigator.locks.query()]);
      const owned = new Set(locks.held?.map(({ name }) => name));
      const removable: string[] = [];
      conversationList.replaceChildren(...conversations.map(({ id, usedAt, firstMessage }) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'conversation-open';
        const title = document.createElement('span');
        title.textContent = clipText(redact(userText(firstMessage as unknown as AgentMessage)).replace(/\s+/g, ' ').trim(), 200);
        const detail = document.createElement('small');
        const time = new Date(usedAt).toLocaleString(intlLocale, { dateStyle: 'medium', timeStyle: 'short' });
        const current = id === session?.info.id;
        const elsewhere = !current && !releases.has(id) && owned.has(sessionLock(id));
        detail.textContent = current ? t('conversations.current', { time }) : elsewhere ? t('conversations.elsewhere', { time }) : time;
        button.disabled = current || elsewhere;
        if (current) button.setAttribute('aria-current', 'true');
        button.onclick = () => void openConversation(id);
        const match = document.createElement('small');
        match.className = 'conversation-match';
        button.append(title, detail, match);
        const item = document.createElement('li');
        item.dataset.id = id;
        item.append(button);
        if (!elsewhere) {
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'conversation-delete';
          remove.textContent = t('conversations.delete');
          remove.setAttribute('aria-label', t('conversations.deleteLabel', { title: title.textContent }));
          remove.onclick = () => {
            const named = { title: title.textContent! };
            askDelete([id], t(current ? 'conversations.deleteOpenConfirm' : 'conversations.deleteConfirm', named), () => t('conversations.deleted', named), remove);
          };
          removable.push(id);
          item.append(remove);
        }
        return item;
      }));
      confirmDelete.hidden = true;
      filterConversations();
      deleteAll.onclick = () => {
        const open = !!session && removable.includes(session.info.id);
        askDelete(removable, t(open ? 'conversations.deleteAllOpenConfirm' : 'conversations.deleteAllConfirm', { count: removable.length }),
          (count) => t('conversations.deletedAll', { count }), deleteAll);
      };
      return true;
    } catch (error) {
      conversationsNote.textContent = t('conversations.failed', { message: errorText(error) });
      return false;
    }
  }
  async function showSessionHistory() {
    if (!sessionDb || session?.status !== 'open') return;
    sessionHistoryList.replaceChildren();
    sessionHistoryNote.textContent = t('session.loading');
    sessionDialog.showModal();
    try {
      const events = await sessionDb.loadEvents(session.info.id);
      const shown = events.slice(-1000);
      sessionHistoryNote.textContent = events.length > shown.length
        ? t('session.eventsClipped', { count: events.length, shown: shown.length }) : t('session.events', { count: events.length });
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
      sessionHistoryNote.textContent = t('session.loadFailed', { message: errorText(error) });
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
      downloadFile(`coding-studio-${payload.name}.json`, new Blob([json], { type: 'application/json' }));
      sessionHistoryNote.textContent = t('session.exported', { count: events.length });
    } catch (error) {
      sessionHistoryNote.textContent = t('session.exportFailed', { message: errorText(error) });
    }
  }
  async function downloadSession() {
    if (!sessionDb || session?.status !== 'open') return;
    try {
      downloadMarkdown('conversation', redact(transcriptMarkdown(await sessionDb.loadEvents(session.info.id))));
    } catch (error) {
      setStatus(t('session.exportFailed', { message: errorText(error) }), 'error');
    }
  }
  // The browser's popover does the opening, Escape and outside-click closing; this places it and keeps aria-expanded true to it.
  sessionMenu.popover = 'auto';
  sessionMenuButton.popoverTargetElement = sessionMenu;
  sessionMenu.addEventListener('beforetoggle', (event) => {
    if ((event as ToggleEvent).newState !== 'open') return;
    const anchor = sessionMenuButton.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    sessionMenu.style.top = `${anchor.bottom + 4}px`;
    sessionMenu.style.right = `${clientWidth - anchor.right}px`;
    // A short screen, such as a phone on its side, has no room for it there: it moves up by what does not fit. 100% is its height,
    // which is only known once it is open.
    sessionMenu.style.translate = `0 min(0px, ${clientHeight - anchor.bottom - 8}px - env(safe-area-inset-bottom, 0px) - 100%)`;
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
  conversationsButton.onclick = chooseSessionAction(showConversations);
  closeConversations.onclick = () => conversationsDialog.close();
  historyButton.onclick = chooseSessionAction(showSessionHistory);
  downloadSessionButton.onclick = chooseSessionAction(downloadSession);
  exportLogButton.onclick = chooseSessionAction(exportSessionLog);
  closeSessionDialog.onclick = () => sessionDialog.close();
  newSessionButton.onclick = () => void switchSession(() => loadSession(true, { back: session }));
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
    keyLabel.textContent = t('settings.providerKey', { provider: spec.label });
    modelIds = modelChoices(spec.id);
    fillModels(spec, modelIds, restored?.model ?? '');
    noteCustomModel();
    void refreshRouting(restored?.providers ?? []);
    keyScope.textContent = t('settings.keyScope', { provider: spec.label });
    showSaved();
    renderExamples();
    updateConnection();
    retryWorkspace.hidden = true;
    clearOutput();
    setStatus(t('status.opening'));
    void files.setActiveWorkspace(undefined);
    try {
      const active = await openWorkspace(REAL_WORKSPACE_ID);
      target = active;
      await files.setActiveWorkspace(active.workspace, active.kind);
      const opened = await loadSession(false);
      if (opened) setIdleStatus();
      else setStatus(session?.status === 'refused' ? t('status.sessionUnavailable') : sessionError || t('status.sessionUnavailable'), 'error');
    } catch (error) {
      target = undefined;
      session = undefined;
      releaseOthers();
      sessionInfo.textContent = sessionError || t('status.sessionUnavailable');
      setStatus(t('status.workspaceUnavailable'), 'error');
      renderResult([notice(errorText(error))]);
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
    modelsStatus.textContent = t('settings.loadingModels');
    try {
      const { usable, unknown } = await loadModels(spec.id, key);
      if (token !== modelLoadToken || provider.value !== spec.id || keyInput.value.trim() !== key) return;
      if (usable.length) { modelIds = usable; fillModels(spec, modelIds, modelBox.value); remember(); updateConnection(); void refreshRouting(routeBox.values); }
      modelsStatus.textContent = unknown
        ? t('settings.modelsForKeySkipped', { count: usable.length, unknown }) : t('settings.modelsForKey', { count: usable.length });
    } catch (error) {
      if (token !== modelLoadToken || provider.value !== spec.id || keyInput.value.trim() !== key) return;
      modelsStatus.textContent = error instanceof Error ? errorText(error) : t('settings.modelsFailed');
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
  // A reload must not drop work, or a key that exists only in this tab.
  initLanguageSetting(() => running ? 'language.blockedRun' : files.unsaved ? 'language.blockedDraft'
    : promptInput.value.trim() ? 'language.blockedPrompt' : credentials.hasUnsaved ? 'language.blockedKeys' : undefined);
  restoreExtraModels();
  KeyStore.open()
    .then((store) => credentials.load(store))
    .finally(() => {
      // Start on a provider the user already has a key for, unless the selected one (restored after an update) has one.
      const hasKey = (id: string) => Boolean(saved.get(id)?.key.trim());
      if (!hasKey(provider.value)) provider.value = PROVIDERS.find((spec) => hasKey(spec.id))?.id ?? provider.value;
      void selectWorkspace();
    });

  promptInput.oninput = () => {
    if (!promptInput.value.trim()) picked = undefined;
    run.textContent = t('composer.send');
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
      setIdleStatus();
      settings.showModal();
      keyInput.focus();
      return;
    }
    if (secretValues().some((secret) => request.includes(secret))) {
      setStatus(t('status.removeKey'), 'error');
      promptInput.focus();
      return;
    }
    if (!sessionDb || session?.status !== 'open') {
      setStatus(t('status.newSessionFirst'), 'error');
      return;
    }
    if (!target || session.info.workspaceId !== workspace.id || REAL_WORKSPACE_ID !== workspace.id) {
      setStatus(t('status.workspaceMismatch'));
      return;
    }
    if (behindLog) {
      providerBusy = true;
      updateControls();
      const loaded = await loadSession(false, { render: false, back: session });
      providerBusy = false;
      updateControls();
      if (!loaded) {
        setStatus(sessionError || t('status.sessionUnavailable'), 'error');
        if (sentFromComposer) promptInput.focus();
        return;
      }
    }
    if (picked) {
      providerBusy = true;
      updateControls();
      try {
        await workspace.refresh();
        if (!matchesPick(target, files.viewed, picked) || (allowWrites && fileEditing)) {
          setStatus(t('status.pickAgain'));
          return;
        }
      } catch {
        setStatus(t('status.verifyFailed'));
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
    renderEarlier(exchanges(session.events)); // with the turn that was the latest until now
    renderResult([]);
    showLatest();
    setStatus(t('status.running'));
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
    const toolResults: AgentMessage[] = []; // of the whole run, also when compaction replaces the history in between
    const renderResponse = (items: OutputItem[]) => {
      const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
      renderResult(items, toolResults);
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
        setStatus(t('status.stopping'));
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
        if (managed.compactions > 0) setStatus(t('status.running'));
      }
      await workspace.refresh(); // for changedFilesNote; before the check, because Stop only aborts a request that has started
      if (stopped) {
        turnReason = 'aborted';
        keepDraft = true;
        setStatus(t('status.stopped'));
        renderResponse([notice(t('status.stopped'))]);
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
              interaction: createInteraction(askPanel, () => setStatus(t('status.waitingAnswer'))),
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
        if (event.type === 'message_end' && event.message.role === 'toolResult') toolResults.push(event.message);
        if (event.type === 'message_update' || event.type === 'message_end') {
          const partial = agent.state.streamingMessage;
          const messages = (partial ? [...agent.state.messages, partial] : agent.state.messages).slice(firstMessage);
          renderResponse(outputItems(messages, problemOf));
        }
        if (event.type === 'tool_execution_start') {
          setStatus(dispatcher.isMutating(event.toolName) ? t('status.preparing') : t('status.reading'));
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
      // A resumed session keeps its first system prompt, so a changed mode and changed files are announced to the model explicitly.
      const modeChanged = opened.derived.lastMode !== undefined && opened.derived.lastMode !== mode;
      const updates = [modeChanged && `Mode changed. ${modes[mode].instruction}`, changedFilesNote(opened.events, workspace.revision)].filter(Boolean);
      await agent.prompt(updates.length
        ? [{ role: 'system' as const, content: updates.join('\n\n'), timestamp: Date.now() }, userMessage]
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
          setStatus(t('status.compacting'));
          await log.endTurn('error');
          const recovered = await manageContext({
            db: sessionDb, recorder, engine: worker, sessionId: opened.info.id, limits, reason: 'overflow',
            summarize, signal: runAbort.signal,
          });
          if (recovered.compactions === 0 && recovered.pruned === 0) {
            notes.push(t('run.tooLarge', { problem: recovered.problem ?? '' }).trim());
            break;
          }
          agent.state.messages = recovered.derived.messages as AgentMessage[];
          firstMessage = agent.state.messages.length;
          notes.push(t('run.compacted'));
        } else {
          const decision = await worker.retryDecision({
            code: failure.code, attempt: retries, retryAfterMs: failure.retryAfterMs, baseDelayMs: RETRY_POLICY.baseDelayMs,
          });
          if (!decision.ok || !decision.retry) {
            if (decision.ok && decision.reason === 'RETRY_AFTER_TOO_LONG') {
              notes.push(t('run.waitTooLong', { seconds: Math.round((failure.retryAfterMs ?? 0) / 1000) }));
            }
            break;
          }
          retries++;
          await log.endTurn('error');
          await recorder.record({
            type: 'llm/retry', ignorable: true,
            data: { attempt: retries, code: failure.code, ...(failure.status ? { status: failure.status } : {}), delayMs: decision.delayMs },
          });
          setStatus(t('status.retrying', { seconds: Math.ceil(decision.delayMs / 1000), attempt: retries + 1 }));
          try {
            await pause(decision.delayMs, runAbort.signal);
          } catch {
            break; // Stop cancels the wait at once
          }
          agent.state.messages = agent.state.messages.slice(0, -1); // the failed answer is an attempt, not history
        }
        timedOut = false;
        lastResponse = undefined;
        setStatus(t('status.running'));
        await agent.continue();
      }
      const providerError = !stopped && failure && failure.code !== 'ABORTED'
        ? (agent.state.errorMessage ? requestError(spec.label, agent.state.errorMessage)
          // The classifier's own messages are English; show these two in the user's language.
          : failure.code === 'TIMEOUT' ? t('run.timeout') : failure.code === 'EMPTY_RESPONSE' ? t('run.emptyAnswer') : failure.message)
        : undefined;
      renderResponse([
        ...notes.map(notice),
        ...outputItems(agent.state.messages.slice(firstMessage), problemOf),
        ...(providerError ? [notice(providerError)] : []),
      ]);
      turnReason = stopped ? 'aborted' : providerError ? 'error' : 'completed';
      keepDraft = !changeApplied && (stopped || Boolean(providerError) || failureCode === 'STALE_REVISION' || failureCode === 'CONFLICT');

      const [issueKey, issueState]: [(Key & `status.${string}`) | undefined, StatusState] = stopped ? ['status.stopped', '']
        : providerError ? ['status.agentFailed', 'error']
          : failureCode ? toolStatus[failureCode] ?? ['status.toolFailed', 'error'] : [undefined, ''];
      const issue = issueKey && t(issueKey as 'status.stopped');
      if (changeApplied) {
        setStatus(issue ? t('status.appliedIssue', { issue }) : t('status.applied'), issueState);
      } else {
        setStatus(issue ?? t('status.finished'), issueState);
      }
    } catch (error) {
      if (stopped) {
        turnReason = 'aborted';
        keepDraft = !changeApplied;
        setStatus(changeApplied ? t('status.appliedStopped') : t('status.stopped'));
        renderResponse([notice(t('status.stopped'))]);
      } else {
        if (changeApplied) setStatus(t('status.appliedRefresh'));
        else setStatus(t('status.failed'), 'error');
        keepDraft = !changeApplied;
        renderResponse([notice(errorText(error))]);
      }
    } finally {
      clearTimeout(idleTimer);
      worker.dispose();
      let logFailure: unknown;
      try { await logger?.endTurn(turnReason); } catch (error) { logFailure = error; }
      // Reloaded even when that write failed: the next turn must start from what storage holds, not from the session as it was before
      // this turn. While storage is full that fails too, because the open turn cannot be closed in the log.
      await loadSession(false, { render: false, back: opened });
      behindLog = session === opened;
      if (behindLog) logFailure ??= sessionError;
      if (logFailure !== undefined) sessionInfo.textContent = t('session.logFailed', { message: errorText(logFailure) });
      stop.onclick = null;
      stop.disabled = true;
      // An approved plan ends the run in Plan mode; the user applies it in Code mode, which is only selected here, never by the model.
      const planApproved = planDecision === 'approved';
      if (!keepDraft) picked = undefined;
      if (keepDraft) promptInput.value = request;
      if (planApproved) {
        modePicker.value = 'code';
        promptInput.value = t('composer.implementPlan');
        keepDraft = false;
      }
      const logged = keepDraft && session?.status === 'open' && exchanges(session.events).at(-1)?.request === request;
      putBack = logged || planApproved ? promptInput.value : '';
      run.textContent = keepDraft ? t('composer.retry') : t('composer.send');
      // Back to the prompt if the run took focus away; a touch screen would open its keyboard, so it is left alone.
      const returnFocus = (document.activeElement === stop || (sentFromComposer && document.activeElement === document.body))
        && !matchMedia('(hover: none) and (pointer: coarse)').matches;
      providerBusy = false;
      running = false;
      files.setAgentWriting(false);
      updateControls();
      if (returnFocus) promptInput.focus();
      if (planApproved) setStatus(t('status.planApproved'));
    }
  };
}

main();
