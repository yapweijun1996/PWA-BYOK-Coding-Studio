import type { Workspace } from '../vfs/workspace';
import { Bridge, probeScriptIsolation, projectBootstrap, type BridgeSession, type ElementPick, type ScriptGate } from './preview-bridge';
import { isHtmlPage } from './preview-path';

type RenderedPage = { revision: number; entry: string; frame: HTMLIFrameElement; session?: BridgeSession; pickSources?: Set<string>; markup: string; scripts: boolean };
export interface SelectionRequest {
  path: string;
  line: number;
  revision: number;
  workspaceId: string;
  tag: string;
  classes: string;
  same: number;
  rule?: string;
  ruleMatches?: number;
  scope: 'one' | 'all';
}

export function workspacePreview({
  allowsPath, openSample, onClose, openSource, onSelectionRequest,
}: {
  openSource: (path: string, line: number) => void;
  allowsPath: (path: string) => boolean;
  openSample: () => Promise<void>;
  onClose: () => void;
  onSelectionRequest?: (request: SelectionRequest) => void;
}) {
  const region = document.querySelector<HTMLElement>('.workbench')!;
  const panel = document.querySelector<HTMLElement>('#preview-pane')!;
  const stage = document.querySelector<HTMLElement>('#preview-stage')!;
  const entry = document.querySelector<HTMLSelectElement>('#preview-entry')!;
  const width = document.querySelector<HTMLSelectElement>('#preview-width')!;
  const reload = document.querySelector<HTMLButtonElement>('#reload-preview')!;
  const stop = document.querySelector<HTMLButtonElement>('#stop-preview')!;
  const sample = document.querySelector<HTMLButtonElement>('#open-preview-sample')!;
  const status = document.querySelector<HTMLElement>('#preview-status')!;
  const summary = document.querySelector<HTMLElement>('#preview-summary')!;
  const empty = document.querySelector<HTMLElement>('#preview-empty')!;
  const scriptToggle = document.querySelector<HTMLInputElement>('#preview-scripts')!;
  const pickToggle = document.querySelector<HTMLInputElement>('#preview-pick')!;
  const selectionText = document.querySelector<HTMLElement>('#preview-selection')!;
  const sourceButton = document.querySelector<HTMLButtonElement>('#open-source')!;
  const selectionScope = document.querySelector<HTMLSelectElement>('#selection-scope')!;
  const askSelected = document.querySelector<HTMLButtonElement>('#ask-selected')!;
  let selection: SelectionRequest | undefined;
  const scriptState = document.querySelector<HTMLElement>('#preview-script-state')!;
  const modeText = document.querySelector<HTMLElement>('#preview-mode-text')!;
  const consolePanel = document.querySelector<HTMLDetailsElement>('#preview-console')!;
  const consoleList = consolePanel.querySelector('ul')!;
  const issues = document.querySelector<HTMLDetailsElement>('#preview-issues')!;
  const issueTitle = issues.querySelector('summary')!;
  const issueList = issues.querySelector('ul')!;
  const compareButton = document.querySelector<HTMLButtonElement>('#compare-preview')!;
  const compareDialog = document.querySelector<HTMLDialogElement>('#compare-dialog')!;
  const compareNote = document.querySelector<HTMLElement>('#compare-note')!;
  const compareFrames = document.querySelector<HTMLElement>('#compare-frames')!;
  const compareStatus = document.querySelector<HTMLElement>('#compare-status')!;
  let workspace: Workspace | undefined;
  let rendered: RenderedPage | undefined;
  let operation: AbortController | undefined;
  let requestedRevision: number | undefined;
  let running = false;
  let failed = false;
  let editing = false;
  let samplePending = false;
  let entries: string[] = [];
  const bridge = new Bridge();
  let generation = 0;
  let gate: Promise<ScriptGate> | undefined;
  // Script modes become true only after the isolation gate passed, never from the raw checkboxes.
  let scriptsOn = false;
  let pickOn = false;

  function viewport() {
    if (!rendered) return;
    rendered.frame.style.width = width.value === 'fit' ? '100%' : `${width.value}px`;
    const pixels = Math.round(rendered.frame.getBoundingClientRect().width);
    summary.textContent = `Saved r${rendered.revision}${pixels ? ` · ${pixels} px` : ''}`;
  }

  function clearFrame() {
    if (rendered?.session) bridge.detach(rendered.session);
    selection = undefined;
    selectionText.textContent = '';
    sourceButton.hidden = true;
    askSelected.hidden = true;
    selectionScope.hidden = true;
    rendered = undefined;
    consoleList.replaceChildren();
    consolePanel.hidden = true;
    consolePanel.open = false;
    stage.replaceChildren();
    summary.textContent = '';
    compareFrames.replaceChildren();
    if (compareDialog.open) compareDialog.close();
    issues.hidden = true;
    issues.open = false;
    issueList.replaceChildren();
  }

  function controls() {
    entry.disabled = !entries.length || samplePending;
    width.disabled = !entry.value;
    reload.disabled = !entry.value || samplePending;
    stop.disabled = !running || !entry.value;
    compareButton.disabled = !rendered;
    sample.disabled = editing || samplePending;
    sample.hidden = entries.length > 0;
    empty.hidden = Boolean(rendered) || failed;
    empty.textContent = !workspace ? 'Select a workspace in Explorer.'
      : !entries.length ? 'Open a workspace with an HTML file or try the local sample.'
      : running ? 'Opening the saved page…' : 'Preview stopped.';
  }

  async function render() {
    const target = workspace;
    const path = entry.value;
    operation?.abort();
    failed = false;
    // Detach and remove the current frame before any rebuild: an executable page must never keep running while its
    // replacement is being built, and a failed rebuild must not leave the old executable frame active.
    if (rendered) clearFrame();
    if (!target || !path || panel.hidden || !running) {
      status.textContent = '';
      controls();
      return;
    }
    const current = new AbortController();
    operation = current;
    requestedRevision = target.revision;
    status.textContent = 'Reading saved page…';
    controls();
    try {
      const { buildStaticPreview } = await import('./static-preview');
      current.signal.throwIfAborted();
      // Read the gated state once so this render is internally consistent.
      const projectOn = scriptsOn;
      const pickMode = pickOn;
      const session = projectOn || pickMode ? bridge.create(++generation) : undefined;
      const result = await buildStaticPreview(target, path, allowsPath, current.signal, session
        ? { bootstrap: projectBootstrap(session, { pick: pickMode }), project: projectOn, pick: pickMode }
        : undefined);
      if (current.signal.aborted || operation !== current) return;
      if (rendered?.session) bridge.detach(rendered.session);
      const frame = document.createElement('iframe');
      frame.title = `Static preview of ${path}`;
      frame.setAttribute('sandbox', session ? 'allow-scripts' : '');
      frame.referrerPolicy = 'no-referrer';
      frame.srcdoc = result.markup;
      consoleList.replaceChildren();
      consolePanel.hidden = !projectOn;
      selection = undefined;
      selectionText.textContent = pickMode ? 'Click an element in the preview.' : '';
      sourceButton.hidden = true;
      askSelected.hidden = true;
      selectionScope.hidden = true;
      stage.replaceChildren(frame);
      rendered = { revision: result.revision, entry: path, frame, session, pickSources: new Set(result.pickSources), markup: result.markup, scripts: projectOn };
      if (session) {
        // Every line carries the revision the Studio rendered, never one the project claims.
        const revision = result.revision;
        session.onLog = (text) => {
          const item = document.createElement('li');
          item.textContent = `r${revision} · ${text}`;
          consoleList.append(item);
        };
        session.onPick = (pick: ElementPick) => {
          // The frame names a source file; only the entry page and files in this render's compiled graph are accepted.
          const match = /^(.*):(\d+):(\d+)$/.exec(pick.src);
          if (!match) return;
          const sourcePath = match[1]!;
          const line = Number(match[2]);
          if (sourcePath !== path && !result.pickSources.includes(sourcePath)) return;
          selection = {
            path: sourcePath, line, revision, workspaceId: target.id, tag: pick.tag, classes: pick.classes, same: pick.same,
            ...(pick.rule ? { rule: pick.rule, ruleMatches: pick.ruleMatches } : {}), scope: selectionScope.value === 'all' ? 'all' : 'one',
          };
          const sharedParts: string[] = [];
          if (pick.same > 1) sharedParts.push(`Shared by ${pick.same} elements with the same tag and classes, so a change may affect all of them.`);
          if (pick.rule && pick.ruleMatches && pick.ruleMatches > 1) sharedParts.push(`CSS rule ${pick.rule} matches ${pick.ruleMatches} elements.`);
          const shared = sharedParts.length ? ` ${sharedParts.join(' ')}` : '';
          selectionText.textContent = `<${pick.tag}${pick.classes ? ` class="${pick.classes}"` : ''}> at ${pick.src.replace(/:(\d+)$/, ' column $1')} · saved r${revision}.${shared}`;
          sourceButton.hidden = false;
          askSelected.hidden = false;
          selectionScope.hidden = false;
        };
        bridge.attach(frame, session);
      }
      requestedRevision = result.revision;
      issueTitle.textContent = `Omissions and resource issues (${result.diagnostics.length})`;
      issueList.replaceChildren(...result.diagnostics.map((diagnostic) => {
        const item = document.createElement('li');
        item.textContent = diagnostic;
        return item;
      }));
      issues.open = false;
      issues.hidden = !result.diagnostics.length;
      status.textContent = '';
      viewport();
    } catch (error) {
      if (current.signal.aborted || operation !== current) return;
      const message = error instanceof Error ? error.message : String(error);
      failed = true;
      status.textContent = rendered ? `Showing r${rendered.revision}. Refresh failed. ${message}` : message;
    } finally {
      if (operation === current) {
        operation = undefined;
        controls();
      }
    }
  }

  function stopPreview() {
    running = false;
    failed = false;
    operation?.abort();
    operation = undefined;
    clearFrame();
    status.textContent = '';
    controls();
  }

  new ResizeObserver(viewport).observe(stage);
  width.onchange = viewport;
  const loadSelected = () => {
    running = true;
    void render();
  };
  reload.onclick = loadSelected;
  entry.onchange = loadSelected;
  stop.onclick = stopPreview;
  function setMode(box: HTMLInputElement, on: boolean) {
    if (box === scriptToggle) scriptsOn = on;
    else pickOn = on;
  }
  async function allowed(box: HTMLInputElement) {
    scriptState.textContent = '';
    // The mode flag follows the box only after the gate passed; unchecking takes effect at once.
    if (!box.checked) setMode(box, false);
    else {
      scriptToggle.disabled = pickToggle.disabled = true;
      scriptState.textContent = 'Checking isolation…';
      gate ??= probeScriptIsolation();
      const result = await gate;
      scriptToggle.disabled = pickToggle.disabled = false;
      if (!result.ok) {
        gate = undefined;
        box.checked = false;
        setMode(box, false);
        scriptState.textContent = `Blocked. ${result.reason}`;
      } else {
        setMode(box, true);
        scriptState.textContent = '';
      }
    }
    modeText.textContent = scriptsOn ? 'Sandboxed scripts on · No network or storage'
      : pickOn ? 'Pick mode · Project scripts off' : 'Static preview · Scripts off';
    if (running && !panel.hidden) void render();
  }
  scriptToggle.onchange = () => allowed(scriptToggle);
  pickToggle.onchange = () => allowed(pickToggle);
  compareButton.onclick = () => {
    if (!rendered) return;
    const current = rendered;
    const renderer = current.scripts ? 'Sandboxed scripts' : 'Inert static';
    compareNote.textContent = `Entry ${current.entry} · saved revision r${current.revision} · renderer ${renderer}. Viewport checks only; real-device verification is separate.`;
    compareFrames.replaceChildren(...[390, 768, 1440].map((width) => {
      const card = document.createElement('article');
      card.className = 'compare-card';
      const heading = document.createElement('h3');
      heading.textContent = `${width} px · ${renderer} · saved r${current.revision}`;
      const viewport = document.createElement('div');
      viewport.className = 'compare-viewport';
      const frame = document.createElement('iframe');
      frame.title = `${width} px preview of ${current.entry}`;
      frame.setAttribute('sandbox', current.frame.getAttribute('sandbox') ?? '');
      frame.referrerPolicy = 'no-referrer';
      frame.style.width = `${width}px`;
      frame.srcdoc = current.markup;
      viewport.append(frame);
      card.append(heading, viewport);
      return card;
    }));
    compareStatus.textContent = '';
    compareDialog.showModal();
  };
  compareDialog.addEventListener('close', () => {
    if (!compareDialog.open) compareFrames.replaceChildren();
  });
  document.querySelector<HTMLButtonElement>('#compare-close')!.onclick = () => compareDialog.close();
  document.querySelector<HTMLButtonElement>('#save-layout-record')!.onclick = () => {
    if (!rendered) return;
    const record = {
      entry: rendered.entry,
      revision: rendered.revision,
      renderer: rendered.scripts ? 'sandboxed-scripts' : 'inert-static',
      viewports: [390, 768, 1440],
      recordedAt: new Date().toISOString(),
      note: 'Viewport checks only; no screenshots or private content included.',
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `layout-${rendered.entry.replace(/[^a-z0-9.-]+/gi, '-')}-r${rendered.revision}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    compareStatus.textContent = 'Layout record saved.';
  };
  const currentSelection = () => selection && workspace?.id === selection.workspaceId && workspace.revision === selection.revision ? selection : undefined;
  sourceButton.onclick = () => {
    if (!selection) return;
    const current = currentSelection();
    if (!current) {
      selectionText.textContent = 'The saved page changed since this pick. Reload the preview and pick again.';
      sourceButton.hidden = true;
      askSelected.hidden = true;
      selectionScope.hidden = true;
      return;
    }
    openSource(current.path, current.line);
  };
  askSelected.onclick = () => {
    if (!selection) return;
    const current = currentSelection();
    if (!current) {
      selectionText.textContent = 'The saved page changed since this pick. Reload the preview and pick again.';
      sourceButton.hidden = true;
      askSelected.hidden = true;
      selectionScope.hidden = true;
      return;
    }
    onSelectionRequest?.({ ...current, scope: selectionScope.value === 'all' ? 'all' : 'one' });
  };
  document.querySelector<HTMLButtonElement>('#close-preview')!.onclick = () => {
    stopPreview();
    panel.hidden = true;
    delete region.dataset.preview;
    onClose();
  };
  sample.onclick = async () => {
    samplePending = true;
    controls();
    try {
      await openSample();
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      samplePending = false;
      controls();
    }
  };

  return {
    open(preferred?: string) {
      if (panel.hidden) {
        panel.hidden = false;
        region.dataset.preview = 'split';
        if (preferred && entries.includes(preferred)) entry.value = preferred;
        running = true;
        void render();
      }
    },
    setEditing(value: boolean) {
      editing = value;
      controls();
    },
    setWorkspace(target?: Workspace) {
      const switched = workspace?.id !== target?.id;
      if (switched) {
        operation?.abort();
        operation = undefined;
        requestedRevision = undefined;
        failed = false;
        clearFrame();
      }
      workspace = target;
      const paths = target?.allPaths().filter((path) => isHtmlPage(path) && allowsPath(path)).sort() ?? [];
      const selected = entry.value;
      if (switched || paths.length !== entries.length || paths.some((path, index) => path !== entries[index])) {
        entries = paths;
        entry.replaceChildren(...(paths.length ? paths.map((path) => new Option(path, path)) : [new Option('No HTML pages', '')]));
        entry.value = !switched && paths.includes(selected) ? selected : paths.includes('index.html') ? 'index.html' : (paths[0] ?? '');
      }
      if (running && !panel.hidden && (switched || selected !== entry.value || requestedRevision !== target?.revision)) {
        void render();
      } else {
        controls();
      }
    },
  };
}
