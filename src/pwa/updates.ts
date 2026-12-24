/// <reference types="vite/client" />
// Installed-app behaviour: version display, service worker updates, and the pinch-zoom guard.
// A new version downloads in the background and is applied once every open tab is idle, or at once with "Update now".
// Only the page knows whether it is idle, so the worker never activates itself.

import { t } from '../i18n';
import { credentials } from '../llm/credentials';

// Build-time constants from vite.config.mjs.
declare const __APP_VERSION__: string;
declare const __BUILD_ID__: string;

// The language is fixed for the life of the page, so these can be compared as constants.
const TEXT = {
  about: t('update.about'),
  check: t('update.check'),
  update: t('update.now'),
  updating: t('update.updating'),
  retry: t('update.retry'),
  reload: t('update.reload'),
  automatic: t('update.automatic'),
  updated: (version: string) => t('update.updated', { version }),
  version: (info: string) => t('update.version', { info }),
  versions: (current: string, next: string) => t('update.versions', { current, next }),
  unknownVersion: t('update.unknownVersion'),
  ready: t('update.ready'),
  applied: t('update.applied'),
  failed: t('update.failed'),
  blocked: {
    draft: t('update.blockedDraft'),
    working: t('update.blockedWorking'),
    request: t('update.blockedRequest'),
  },
  checking: t('update.checking'),
  current: t('update.current'),
  offline: t('update.offline'),
  checkFailed: t('update.checkFailed'),
  unavailable: t('update.unavailable'),
};

const CHECK_GAP_MS = 10 * 60_000;
const CHECK_INTERVAL_MS = 60 * 60_000;
const ACTIVATE_TIMEOUT_MS = 20_000;
const INSTALL_TIMEOUT_MS = 120_000;
const INFO_TIMEOUT_MS = 5_000;
const QUIET_MS = 60_000; // no key, click, touch or scroll for this long counts as idle
const TICK_MS = 1_000;
const NOTICE_MS = 8_000;
// Busy tabs hold this Web Lock shared; the tab that activates an update needs it exclusively.
const LOCK = 'byok-update';
// sessionStorage keys: at most one automatic activation and one automatic reload per build, and where to return to.
const ATTEMPTED = 'byok-update-attempted';
const RELOADED = 'byok-update-reloaded';
const RESUME = 'byok-update-resume';

export type BuildInfo = { version: string; build: string };
/** Work a reload would lose. */
export type Work = keyof typeof TEXT.blocked;
export type Busy = () => Work | null;
export type UpdatePlan = 'current' | 'activate' | 'ready' | 'applied';

const same = (a: BuildInfo, b: BuildInfo) => a.version === b.version && a.build === b.build;

/**
 * What to do, from the build this page runs and the builds of the active and waiting workers.
 * `undefined` means there is no such worker, `null` that it did not say which build it is.
 */
export function planUpdate(page: BuildInfo, active: BuildInfo | null | undefined, waiting: BuildInfo | null | undefined): UpdatePlan {
  // A waiting worker without an active one is a first install, which the browser activates by itself.
  if (active !== undefined && waiting !== undefined) return waiting && same(page, waiting) ? 'activate' : 'ready';
  return active && !same(page, active) ? 'applied' : 'current';
}

/** Activate the waiting version, then reload once, unless that would lose work. */
export async function applyUpdate(steps: { busy: () => Work | null | Promise<Work | null>; activate: () => Promise<boolean>; reload: () => void }):
  Promise<'reloading' | 'failed' | 'applied' | Work> {
  const before = await steps.busy();
  if (before) return before;
  if (!await steps.activate()) return 'failed';
  // Work may have started while the new version was activating.
  if (await steps.busy()) return 'applied';
  steps.reload();
  return 'reloading';
}

/** Why an automatic update has to wait, or null when this tab is idle. */
export function autoBlocker(tab: { work: Work | null; dialog: boolean; unsavedKey: boolean; visible: boolean; inFrame: boolean; sinceInput: number }):
  Work | 'dialog' | 'key' | 'recent-input' | null {
  if (tab.work) return tab.work;
  // A dialog can hold a half-typed key or a choice; a key kept only in this tab would not survive a reload.
  if (tab.dialog) return 'dialog';
  if (tab.unsavedKey) return 'key';
  // Input inside the sandboxed preview never reaches this window, so focus there counts as being in use.
  return tab.visible && (tab.inFrame || tab.sinceInput < QUIET_MS) ? 'recent-input' : null;
}

function workerInfo(worker: ServiceWorker): Promise<BuildInfo | null> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const done = (info: BuildInfo | null) => { clearTimeout(timer); channel.port1.close(); resolve(info); };
    const timer = setTimeout(() => done(null), INFO_TIMEOUT_MS);
    channel.port1.onmessage = (event) => done(event.data as BuildInfo);
    worker.postMessage({ type: 'info' }, [channel.port2]);
  });
}

/** Resolves once the worker's state satisfies `settled`; false if it was discarded or took too long. */
function reaches(worker: ServiceWorker, settled: (state: ServiceWorkerState) => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (value: boolean) => { clearTimeout(timer); worker.removeEventListener('statechange', check); resolve(value); };
    const check = () => {
      if (worker.state === 'redundant') done(false);
      else if (settled(worker.state)) done(true);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    worker.addEventListener('statechange', check);
    check();
  });
}

function stored(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function store(key: string, value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {}
}

/** Where the user was before an update reload. Names of places only: never file contents, prompts or keys. */
type Place = { from: string; panel?: string; workspace?: string; file?: string; provider?: string; mode?: string };

/** The saved place, or null when there is none or the stored value is not usable. */
export function readPlace(raw: string | null): Place | null {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Place : null;
  } catch {
    return null;
  }
}

const field = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector);
const hasOption = (select: HTMLSelectElement, value: string) => [...select.options].some((option) => option.value === value);

function savePlace(from: string) {
  const place: Place = {
    from,
    panel: document.body.dataset.panel,
    workspace: field<HTMLSelectElement>('#file-workspace')?.value,
    file: field('.file-entry[aria-current="true"]')?.dataset.path,
    provider: field<HTMLSelectElement>('#provider')?.value,
    mode: field<HTMLSelectElement>('#agent-mode')?.value,
  };
  store(RESUME, JSON.stringify(place));
}

/** Selects the same provider and mode before the controllers start, then the same file and panel once files are listed. */
function restorePlace(place: Place, interacted: () => boolean) {
  for (const [selector, value] of [['#provider', place.provider], ['#agent-mode', place.mode]] as const) {
    const select = field<HTMLSelectElement>(selector);
    if (select && value !== undefined && hasOption(select, value)) select.value = value;
  }
  const entry = (path: string) => [...document.querySelectorAll<HTMLButtonElement>('.file-entry')].find((button) => button.dataset.path === path);
  let tries = 300; // 30 s
  let switched = false;
  const expand = (element: Element | null | undefined) => {
    for (let node = element?.closest('details'); node; node = node.parentElement?.closest('details')) node.open = true;
  };
  const timer = setInterval(() => {
    const listed = field('.file-entry');
    if (interacted() || --tries < 0) { clearInterval(timer); return; }
    if (!listed || field<HTMLTextAreaElement>('#agent-prompt')?.disabled) return; // still opening
    const picker = field<HTMLSelectElement>('#file-workspace');
    if (!switched && picker && place.workspace && picker.value !== place.workspace) {
      if (!hasOption(picker, place.workspace)) return; // saved workspaces are listed asynchronously
      switched = true;
      picker.value = place.workspace;
      picker.dispatchEvent(new Event('change'));
      return;
    }
    clearInterval(timer);
    const file = place.file ? entry(place.file) : undefined;
    expand(file);
    file?.click();
    if (place.panel) field<HTMLButtonElement>(`.panel-links button[data-panel="${place.panel}"]`)?.click();
    // The panel button moves focus to the panel heading; a reload should not leave an outline behind.
    (document.activeElement as HTMLElement | null)?.blur();
  }, 100);
}

/** True while any tab writes or reads a workspace (saves, checkpoints, ZIP export) or this one handles a ZIP import. */
async function fileOperationRunning(): Promise<boolean> {
  const archive = field<HTMLInputElement>('#archive-file');
  if (archive?.disabled && !archive.title) return true; // a title means ZIP is unsupported here
  const locks = await navigator.locks?.query();
  return [...locks?.held ?? [], ...locks?.pending ?? []].some((lock) => lock.name?.startsWith('byok-ws:'));
}

export function initPwa(busy: Busy) {
  // iOS Safari ignores user-scalable=no. gesturestart only fires for two-finger gestures, so scrolling is unaffected.
  if ('ongesturestart' in window) {
    document.addEventListener('gesturestart', (event) => event.preventDefault(), { passive: false });
  }

  const element = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!;
  const headerButton = element<HTMLButtonElement>('update-app');
  const headerNote = element('update-note');
  const aboutButton = element<HTMLButtonElement>('about-update');
  const checkButton = element<HTMLButtonElement>('check-updates');
  const versions = element('update-versions');
  const checkStatus = element('update-status');
  const page: BuildInfo = { version: __APP_VERSION__, build: __BUILD_ID__ };
  const label = (info: BuildInfo | null | undefined) => info ? `${info.version} (${info.build})` : TEXT.unknownVersion;
  element('about-heading').textContent = TEXT.about;
  element('update-mode').textContent = TEXT.automatic;
  element('app-version').textContent = TEXT.version(label(page));
  checkButton.textContent = TEXT.check;

  if (!('serviceWorker' in navigator) || !import.meta.env.PROD) {
    checkButton.disabled = true;
    checkStatus.textContent = TEXT.unavailable;
    return;
  }

  let registration: ServiceWorkerRegistration | undefined;
  let plan: UpdatePlan = 'current';
  let next: BuildInfo | null | undefined;
  let problem = ''; // why the last click did not reload
  let updating = false;
  let announcement = ''; // "Updated to version X", shown briefly after an update reload
  let lastInput = -Infinity;
  for (const type of ['keydown', 'pointerdown', 'touchstart', 'touchmove', 'wheel']) {
    window.addEventListener(type, () => { lastInput = Date.now(); }, { capture: true, passive: true });
  }

  const place = readPlace(stored(RESUME));
  store(RESUME, null);
  if (place) {
    restorePlace(place, () => lastInput > -Infinity);
    if (place.from !== label(page)) announcement = TEXT.updated(label(page));
    setTimeout(() => { announcement = ''; render(); }, NOTICE_MS);
  }

  const work = async (): Promise<Work | null> => {
    const running = await fileOperationRunning();
    // Checked after the await, so nothing can start between these checks and the caller acting on them.
    return busy() ?? (field<HTMLTextAreaElement>('#agent-prompt')?.value.trim() ? 'request' : running ? 'working' : null);
  };
  const waitingFor = async () => {
    const current = await work();
    return autoBlocker({
      work: current,
      dialog: Boolean(document.querySelector('dialog[open]')),
      unsavedKey: credentials.hasUnsaved,
      visible: document.visibilityState === 'visible',
      inFrame: document.activeElement instanceof HTMLIFrameElement,
      sinceInput: Date.now() - lastInput,
    });
  };

  const render = () => {
    const offered = plan === 'ready' || plan === 'applied';
    const retry = plan === 'ready' && problem === TEXT.failed;
    for (const button of [headerButton, aboutButton]) {
      button.hidden = !offered;
      button.disabled = updating;
      button.setAttribute('aria-busy', String(updating));
      button.textContent = updating ? TEXT.updating : retry ? TEXT.retry : plan === 'applied' ? TEXT.reload : TEXT.update;
    }
    versions.hidden = !offered;
    versions.textContent = offered ? TEXT.versions(label(page), label(next)) : '';
    const note = !offered ? announcement : updating ? TEXT.updating : problem || (plan === 'applied' ? TEXT.applied : TEXT.ready);
    if (headerNote.textContent !== note) headerNote.textContent = note;
    // "Ready" is only announced; the button already shows it. Everything else must also be readable.
    headerNote.classList.toggle('sr-only', !note || note === TEXT.ready || note === TEXT.updating);
    headerNote.dataset.state = note && note === announcement ? 'ready' : '';
  };

  let refreshToken = 0;
  let latest = Promise.resolve();
  /** Reads the workers again. A call superseded by a newer one resolves with that one, so callers never see old state. */
  const refresh = (): Promise<void> => latest = readWorkers();
  const readWorkers = async (): Promise<void> => {
    if (!registration || updating) return;
    const token = ++refreshToken;
    const { active, waiting } = registration;
    const [activeInfo, waitingInfo] = await Promise.all([
      active ? workerInfo(active) : undefined,
      waiting ? workerInfo(waiting) : undefined,
    ]);
    if (token !== refreshToken) return latest;
    const found = planUpdate(page, activeInfo, waitingInfo);
    // This page already runs the waiting build (first upgrade from the old worker): nothing to ask the user.
    if (found === 'activate') waiting?.postMessage({ type: 'activate' });
    const shown = found === 'activate' ? 'current' : found;
    if (shown !== plan) problem = '';
    plan = shown;
    next = waitingInfo === undefined ? activeInfo : waitingInfo;
    // The one automatic attempt for this build already ran and it is still waiting.
    if (plan === 'ready' && !problem && stored(ATTEMPTED) === label(next)) problem = TEXT.failed;
    render();
    void tick();
  };

  const watch = (worker: ServiceWorker) => worker.addEventListener('statechange', () => void refresh());

  let lastAttempt = 0; // failed checks count too: a broken deploy must not be downloaded on every focus
  let checking: Promise<boolean> | undefined;
  /** Ask the server for a new worker and wait until it is installed. False if it could not be fetched or installed. */
  const check = () => checking ??= (async () => {
    lastAttempt = Date.now();
    try {
      // Registering can still be in progress just after a load.
      const found = registration ?? await registered;
      if (!found) return false;
      await found.update();
      const installing = found.installing;
      if (installing && !await reaches(installing, (state) => state !== 'installing', INSTALL_TIMEOUT_MS)) return false;
      return true;
    } catch (error) {
      console.warn('Update check failed', error);
      return false;
    } finally {
      await refresh();
    }
  })().finally(() => { checking = undefined; });
  const autoCheck = () => {
    void refresh();
    if (navigator.onLine && Date.now() - lastAttempt >= CHECK_GAP_MS) void check();
  };

  const reloadNow = () => {
    savePlace(label(page));
    location.reload();
  };
  const activate = async (waiting: ServiceWorker) => {
    waiting.postMessage({ type: 'activate' });
    return reaches(waiting, (state) => state === 'activated', ACTIVATE_TIMEOUT_MS);
  };
  /** Runs one update attempt. `manual` is the Update now button; otherwise the tab has just been found idle. */
  const update = async (manual: boolean) => {
    if (updating) return;
    const waiting = plan === 'ready' ? registration?.waiting : undefined;
    const build = label(next);
    problem = '';
    updating = true;
    render();
    const outcome = await applyUpdate({
      busy: manual ? work : async () => {
        const reason = await waitingFor();
        return reason && (reason === 'dialog' || reason === 'key' || reason === 'recent-input' ? 'working' : reason);
      },
      activate: async () => {
        if (!waiting) return true; // already activated: only the reload is left
        if (!manual) store(ATTEMPTED, build);
        return activate(waiting);
      },
      reload: () => {
        if (!manual) store(RELOADED, build);
        reloadNow();
      },
    });
    if (outcome === 'reloading') return;
    updating = false;
    if (outcome === 'applied') plan = 'applied';
    else if (outcome === 'failed') problem = TEXT.failed;
    else if (manual) problem = TEXT.blocked[outcome];
    render();
    // A replaced or discarded worker changes what can be offered.
    if (outcome === 'failed') void refresh();
  };

  let release: (() => void) | undefined;
  /** Holds the shared lock while this tab is busy, so no other tab activates an update under it. */
  const hold = (held: boolean) => {
    if (!held) { release?.(); release = undefined; return; }
    if (release || !navigator.locks) return;
    let free = false;
    release = () => { free = true; };
    void navigator.locks.request(LOCK, { mode: 'shared' }, () => new Promise<void>((resolve) => {
      if (free) resolve();
      else release = resolve;
    }));
  };
  let ticking = false;
  /** Keeps the busy lock current and, once this tab is idle, installs what is pending. */
  const tick = async () => {
    if (ticking || updating) return;
    ticking = true;
    try {
      const reason = await waitingFor();
      hold(Boolean(reason));
      if (reason || !navigator.locks) return;
      const build = label(next);
      if (plan === 'applied' && stored(RELOADED) !== build) await update(false);
      else if (plan === 'ready' && stored(ATTEMPTED) !== build) {
        // Held exclusively through activation; unavailable while any tab is busy.
        await navigator.locks.request(LOCK, { ifAvailable: true }, async (lock) => { if (lock) await update(false); });
      }
    } finally {
      ticking = false;
    }
  };
  // Take the lock as soon as something happens, not only at the next tick.
  for (const type of ['keydown', 'pointerdown', 'input', 'change', 'click', 'submit', 'visibilitychange']) {
    document.addEventListener(type, () => setTimeout(() => void tick()), true);
  }
  setInterval(() => void tick(), TICK_MS);

  headerButton.onclick = aboutButton.onclick = () => {
    void update(true).then(() => { checkStatus.textContent = problem; });
  };

  checkButton.onclick = async () => {
    if (!navigator.onLine) { checkStatus.textContent = TEXT.offline; return; }
    checkButton.disabled = true;
    checkStatus.textContent = TEXT.checking;
    const checked = await check();
    checkButton.disabled = false;
    checkStatus.textContent = plan === 'ready' ? TEXT.ready : plan === 'applied' ? TEXT.applied
      : checked ? TEXT.current : navigator.onLine ? TEXT.checkFailed : TEXT.offline;
  };

  navigator.serviceWorker.addEventListener('controllerchange', () => void refresh());
  // GitHub Pages lets browsers cache files for 10 minutes; the worker script must always be revalidated.
  const registered: Promise<ServiceWorkerRegistration | undefined> = navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
    // Offline, registering can fail while the installed registration is still usable.
    .catch(async (error) => {
      const existing = await navigator.serviceWorker.getRegistration();
      if (!existing) throw error;
      return existing;
    })
    .then((found) => {
      registration = found;
      if (found.installing) watch(found.installing);
      found.addEventListener('updatefound', () => { if (found.installing) watch(found.installing); });
      autoCheck();
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') autoCheck(); });
      window.addEventListener('online', () => void check()); // coming back online skips the gap
      setInterval(autoCheck, CHECK_INTERVAL_MS);
      return found;
    })
    .catch((error) => {
      console.warn('SW registration failed', error);
      checkStatus.textContent = TEXT.checkFailed;
      return undefined;
    });
}
