import type { Workspace } from '../vfs/workspace';
import { Bridge, probeScriptIsolation, projectBootstrap, type BridgeSession, type ScriptGate } from './preview-bridge';
import { isHtmlPage } from './preview-path';

type RenderedPage = { revision: number; entry: string; frame: HTMLIFrameElement; session?: BridgeSession };

export function workspacePreview({
  allowsPath, openSample, onClose,
}: {
  allowsPath: (path: string) => boolean;
  openSample: () => Promise<void>;
  onClose: () => void;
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
  const scriptState = document.querySelector<HTMLElement>('#preview-script-state')!;
  const modeText = document.querySelector<HTMLElement>('#preview-mode-text')!;
  const consolePanel = document.querySelector<HTMLDetailsElement>('#preview-console')!;
  const consoleList = consolePanel.querySelector('ul')!;
  const issues = document.querySelector<HTMLDetailsElement>('#preview-issues')!;
  const issueTitle = issues.querySelector('summary')!;
  const issueList = issues.querySelector('ul')!;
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

  function viewport() {
    if (!rendered) return;
    rendered.frame.style.width = width.value === 'fit' ? '100%' : `${width.value}px`;
    const pixels = Math.round(rendered.frame.getBoundingClientRect().width);
    summary.textContent = `Saved r${rendered.revision}${pixels ? ` · ${pixels} px` : ''}`;
  }

  function clearFrame() {
    if (rendered?.session) bridge.detach(rendered.session);
    rendered = undefined;
    consoleList.replaceChildren();
    consolePanel.hidden = true;
    consolePanel.open = false;
    stage.replaceChildren();
    summary.textContent = '';
    issues.hidden = true;
    issues.open = false;
    issueList.replaceChildren();
  }

  function controls() {
    entry.disabled = !entries.length || samplePending;
    width.disabled = !entry.value;
    reload.disabled = !entry.value || samplePending;
    stop.disabled = !running || !entry.value;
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
    if (rendered && rendered.entry !== path) clearFrame();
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
      const session = scriptToggle.checked ? bridge.create(++generation) : undefined;
      const result = await buildStaticPreview(target, path, allowsPath, current.signal, session ? { bootstrap: projectBootstrap(session) } : undefined);
      if (current.signal.aborted || operation !== current) return;
      if (rendered?.session) bridge.detach(rendered.session);
      const frame = document.createElement('iframe');
      frame.title = `Static preview of ${path}`;
      frame.setAttribute('sandbox', session ? 'allow-scripts' : '');
      frame.referrerPolicy = 'no-referrer';
      frame.srcdoc = result.markup;
      consoleList.replaceChildren();
      consolePanel.hidden = !session;
      stage.replaceChildren(frame);
      rendered = { revision: result.revision, entry: path, frame, session };
      if (session) {
        // Every line carries the revision the Studio rendered, never one the project claims.
        const revision = result.revision;
        session.onLog = (text) => {
          const item = document.createElement('li');
          item.textContent = `r${revision} · ${text}`;
          consoleList.append(item);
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
  scriptToggle.onchange = async () => {
    scriptState.textContent = '';
    if (scriptToggle.checked) {
      scriptToggle.disabled = true;
      scriptState.textContent = 'Checking isolation…';
      gate ??= probeScriptIsolation();
      const result = await gate;
      scriptToggle.disabled = false;
      if (!result.ok) {
        gate = undefined;
        scriptToggle.checked = false;
        scriptState.textContent = `Scripts blocked. ${result.reason}`;
      } else {
        scriptState.textContent = '';
      }
    }
    modeText.textContent = scriptToggle.checked ? 'Sandboxed scripts on · No network or storage' : 'Static preview · Scripts off';
    if (running && !panel.hidden) void render();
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
