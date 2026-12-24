/// <reference types="vite/client" />
// Installed-app behaviour: version display, service worker updates the user controls, and the pinch-zoom guard.
// A new version downloads in the background and is applied only when the user chooses Update.

// Build-time constants from vite.config.mjs.
declare const __APP_VERSION__: string;
declare const __BUILD_ID__: string;

// All user-facing text of this module.
const TEXT = {
  about: 'About',
  check: 'Check for updates',
  update: 'Update',
  updating: 'Updating…',
  retry: 'Retry update',
  reload: 'Reload',
  version: (info: string) => `Version ${info}`,
  versions: (current: string, next: string) => `Current version: ${current}. New version: ${next}.`,
  unknownVersion: 'unknown',
  ready: 'A new version is ready.',
  applied: 'The update is applied. Reload when you are ready.',
  failed: 'The update did not finish. Check your connection, then try again.',
  blocked: {
    draft: 'Save or cancel your file draft first, then update.',
    working: 'The studio is still working. Let the current task finish, then update.',
    request: 'Send or clear your typed request first, then update.',
  },
  checking: 'Checking for updates…',
  current: 'You have the latest version.',
  offline: 'You are offline. Connect to check for updates.',
  checkFailed: 'Could not check for updates. Try again later.',
  unavailable: 'Updates are not available here (development server or unsupported browser).',
};

const CHECK_GAP_MS = 10 * 60_000;
const CHECK_INTERVAL_MS = 60 * 60_000;
const ACTIVATE_TIMEOUT_MS = 20_000;
const INSTALL_TIMEOUT_MS = 120_000;
const INFO_TIMEOUT_MS = 5_000;

export type BuildInfo = { version: string; build: string };
/** Why a reload would lose work right now, or null when it is safe. */
export type Busy = () => keyof typeof TEXT.blocked | null;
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

/** The user chose Update: activate the waiting version, then reload once, unless that would lose work. */
export async function applyUpdate(steps: { busy: Busy; activate: () => Promise<boolean>; reload: () => void }):
  Promise<'reloading' | 'failed' | 'applied' | NonNullable<ReturnType<Busy>>> {
  const before = steps.busy();
  if (before) return before;
  if (!await steps.activate()) return 'failed';
  // Work may have started while the new version was activating.
  if (steps.busy()) return 'applied';
  steps.reload();
  return 'reloading';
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
    const note = !offered ? '' : updating ? TEXT.updating : problem || (plan === 'applied' ? TEXT.applied : TEXT.ready);
    if (headerNote.textContent !== note) headerNote.textContent = note;
    // "Ready" is only announced; the button already shows it. Everything else must also be readable.
    headerNote.classList.toggle('sr-only', !note || note === TEXT.ready || note === TEXT.updating);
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
    render();
  };

  const watch = (worker: ServiceWorker) => worker.addEventListener('statechange', () => void refresh());

  let lastCheck = 0;
  let checking: Promise<boolean> | undefined;
  /** Ask the server for a new worker and wait until it is installed. False if it could not be fetched or installed. */
  const check = () => checking ??= (async () => {
    if (!registration) return false;
    try {
      await registration.update();
      const installing = registration.installing;
      if (installing && !await reaches(installing, (state) => state !== 'installing', INSTALL_TIMEOUT_MS)) return false;
      lastCheck = Date.now();
      return true;
    } catch {
      return false;
    } finally {
      await refresh();
    }
  })().finally(() => { checking = undefined; });
  const autoCheck = () => {
    void refresh();
    if (navigator.onLine && Date.now() - lastCheck >= CHECK_GAP_MS) void check();
  };

  const update = async () => {
    if (updating) return;
    const waiting = registration?.waiting;
    const applying = plan === 'ready' && Boolean(waiting);
    problem = '';
    updating = true;
    render();
    const outcome = await applyUpdate({
      busy,
      activate: async () => {
        if (!applying) return true; // already activated: only the reload is left
        waiting!.postMessage({ type: 'activate' });
        return reaches(waiting!, (state) => state === 'activated', ACTIVATE_TIMEOUT_MS);
      },
      reload: () => location.reload(),
    });
    if (outcome === 'reloading') return;
    updating = false;
    if (outcome === 'applied') plan = 'applied';
    else problem = outcome === 'failed' ? TEXT.failed : TEXT.blocked[outcome];
    render();
    // A replaced or discarded worker changes what can be offered.
    if (outcome === 'failed') void refresh();
  };
  headerButton.onclick = aboutButton.onclick = () => {
    void update().then(() => { checkStatus.textContent = problem; });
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
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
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
      window.addEventListener('online', autoCheck);
      setInterval(autoCheck, CHECK_INTERVAL_MS);
    })
    .catch((error) => {
      console.warn('SW registration failed', error);
      checkStatus.textContent = TEXT.checkFailed;
    });
}
