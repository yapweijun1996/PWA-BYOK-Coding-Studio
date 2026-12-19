import type { Workspace } from '../vfs/workspace';
import { Bridge, probeScriptIsolation, projectBootstrap, type BridgeSession, type ElementPick, type ScriptGate } from './preview-bridge';
import { isHtmlPage } from './preview-path';

type RenderedPage = { revision: number; entry: string; frame: HTMLIFrameElement; session?: BridgeSession };

export function workspacePreview({
  allowsPath, openSample, onClose, openSource,
}: {
  openSource: (path: string, line: number) => void;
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
  const pickToggle = document.querySelector<HTMLInputElement>('#preview-pick')!;
  const selectionText = document.querySelector<HTMLElement>('#preview-selection')!;
  const sourceButton = document.querySelector<HTMLButtonElement>('#open-source')!;
  let selection: { path: string; line: number; revision: number; workspaceId: string } | undefined;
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
        session.onPick = (pick: ElementPick) => {
          // The frame names only the page it was built from. Anything else is ignored.
          const [, line] = pick.src.slice(path.length).split(':');
          if (!pick.src.startsWith(`${path}:`) || !line) return;
          selection = { path, line: Number(line), revision, workspaceId: target.id };
          const shared = pick.same > 1 ? ` Shared by ${pick.same} elements with the same tag and classes, so a change may affect all of them.` : '';
          selectionText.textContent = `<${pick.tag}${pick.classes ? ` class="${pick.classes}"` : ''}> at ${pick.src.replace(/:(\d+)$/, ' column $1')} · saved r${revision}.${shared}`;
          sourceButton.hidden = false;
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
  sourceButton.onclick = () => {
    if (!selection) return;
    if (workspace?.id !== selection.workspaceId || workspace.revision !== selection.revision) {
      selectionText.textContent = 'The saved page changed since this pick. Reload the preview and pick again.';
      sourceButton.hidden = true;
      return;
    }
    openSource(selection.path, selection.line);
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
