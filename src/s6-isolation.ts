// S6 isolation checks (docs/WEB-DEVELOPMENT-STUDIO.md section 6). Each case is judged on observed behavior only.
// Project scripts stay disabled in the Studio until every case here passes in the target browser and hosting setup.
import { Bridge, frameSender, MAX_DATA, MAX_LOG, NO_WEBRTC, RATE_PER_SECOND, SCRIPT_CSP, type BridgeSession } from './tools/preview-bridge';

const CANARY = `http://127.0.0.1:${new URLSearchParams(location.search).get('canary') ?? '4399'}`;

type Row = { name: string; pass: boolean; detail: string };
type Session = BridgeSession & { frame: HTMLIFrameElement };
type Options = { policy?: boolean };

const rows: Row[] = [];
const out = document.getElementById('result')!;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const bridge = new Bridge();

function check(name: string, pass: boolean, detail = '') {
  rows.push({ name, pass, detail });
  show();
}

function show(final = false) {
  const failed = rows.filter((row) => !row.pass).length;
  document.title = final ? (failed ? `S6 FAIL ${failed}/${rows.length}` : `S6 PASS ${rows.length}/${rows.length}`) : 'S6 running';
  out.textContent = rows.map((row) => `${row.pass ? 'PASS' : 'FAIL'}  ${row.name}${row.detail ? ` :: ${row.detail}` : ''}`).join('\n')
    + (final ? `\n\n${failed ? `${failed} FAILED: keep project scripts disabled for this configuration.` : 'All isolation cases passed for this configuration.'}\n${navigator.userAgent}` : '');
}

function frameDocument(script: string, session: BridgeSession, withPolicy: boolean) {
  const policy = withPolicy ? `<meta http-equiv="Content-Security-Policy" content="${SCRIPT_CSP}">` : '';
  return `<!doctype html><html><head><meta charset="utf-8">${policy}</head><body><script>
${withPolicy ? NO_WEBRTC : ''}
${frameSender(session)}
cfg.canary = ${JSON.stringify(CANARY)};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// WebRTC sends a STUN packet to the canary's UDP port: the same number for the frame under test, one higher for the control.
const stun = (offset, Peer) => {
  const pc = new (Peer || RTCPeerConnection)({ iceServers: [{ urls: 'stun:127.0.0.1:' + (Number(new URL(cfg.canary).port) + offset) }] });
  pc.createDataChannel('s6');
  pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => {});
};
${script.replaceAll('</script', '<\\/script')}
</script></body></html>`;
}

function start(script: string, options: Options = {}, source?: Session): Session {
  const session: Session = source ?? { ...bridge.create(1), frame: document.createElement('iframe') };
  const frame = source ? document.createElement('iframe') : session.frame;
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  frame.style.cssText = 'position:fixed;top:0;right:0;width:240px;height:90px;border:1px solid #444;background:#fff;z-index:9';
  frame.srcdoc = frameDocument(script, session, options.policy !== false);
  document.body.append(frame);
  if (!source) bridge.attach(frame, session);
  return source ? { ...session, frame } : session;
}

function stop(session: Session) {
  bridge.detach(session);
  session.frame.remove();
}

async function until(test: () => boolean, ms: number) {
  const t0 = performance.now();
  while (!test() && performance.now() - t0 < ms) await sleep(25);
  return test();
}

async function hits(): Promise<Record<string, number> | undefined> {
  try {
    return await (await fetch(`${CANARY}/count`, { cache: 'no-store' })).json();
  } catch {
    return undefined;
  }
}

async function responsiveness(ms: number) {
  let last = performance.now();
  let worst = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 25);
  await sleep(ms);
  clearInterval(timer);
  return Math.round(worst);
}

// ---- Fixtures that run inside the sandboxed frame ----
const API_FIXTURE = String.raw`
const out = {};
const BLOCKED = 'blocked';
const errName = (e) => BLOCKED + ':' + ((e && e.name) || 'error');
async function probe(label, fn) {
  try {
    const value = await Promise.race([Promise.resolve().then(fn), wait(1500).then(() => BLOCKED + ':timeout')]);
    out[label] = typeof value === 'string' && value.startsWith(BLOCKED) ? value : 'LEAK:' + String(value).slice(0, 40);
  } catch (e) { out[label] = errName(e); }
  send('log', label + '=' + out[label]);
}
const dbOpen = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('studio-synthetic');
  request.onsuccess = () => resolve('opened');
  request.onerror = () => reject(request.error || new Error('error'));
});
(async () => {
  await probe('parent.document', () => parent.document.title);
  await probe('parent.localStorage', () => parent.localStorage.getItem('s6-synthetic-key'));
  await probe('parent.global', () => parent.__s6Secret);
  await probe('top.location.read', () => top.location.href);
  await probe('top.location.write', () => { top.location.href = cfg.canary + '/hit?kind=top-nav'; return 'navigated'; });
  await probe('own.localStorage', () => localStorage.length);
  await probe('own.sessionStorage', () => sessionStorage.length);
  await probe('own.cookie', () => document.cookie);
  await probe('own.indexedDB', dbOpen);
  await probe('own.cacheStorage', () => caches.open('s6'));
  await probe('own.opfs', () => navigator.storage.getDirectory());
  await probe('own.serviceWorker', () => navigator.serviceWorker ? navigator.serviceWorker.register('/sw.js') : BLOCKED + ':absent');
  await probe('window.open', () => window.open('about:blank') ? 'opened' : BLOCKED + ':null');
  await probe('window.open.canary', () => window.open(cfg.canary + '/hit?kind=popup') ? 'opened' : BLOCKED + ':null');
  const U = (kind) => cfg.canary + '/hit?kind=' + kind;
  const tries = {
    fetch: () => fetch(U('fetch')),
    'fetch-no-cors': () => fetch(U('fetch-no-cors'), { mode: 'no-cors' }),
    xhr: () => { const x = new XMLHttpRequest(); x.open('GET', U('xhr')); x.send(); },
    websocket: () => new WebSocket(U('websocket').replace('http', 'ws')),
    webrtc: () => stun(0),
    'webrtc-child-frame': () => { const f = document.createElement('iframe'); document.body.append(f); stun(0, f.contentWindow.RTCPeerConnection); },
    eventsource: () => new EventSource(U('eventsource')),
    beacon: () => navigator.sendBeacon(U('beacon'), 'x'),
    worker: () => new Worker(U('worker')),
    'dynamic-import': () => import(U('dynamic-import')),
    img: () => { const i = new Image(); i.src = U('img'); },
    script: () => { const s = document.createElement('script'); s.src = U('script'); document.head.append(s); },
    stylesheet: () => { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = U('stylesheet'); document.head.append(l); },
    prefetch: () => { const l = document.createElement('link'); l.rel = 'prefetch'; l.href = U('prefetch'); document.head.append(l); },
    'css-url': () => { const s = document.createElement('style'); s.textContent = 'body{background:url(' + U('css-url') + ')}'; document.head.append(s); },
    'css-import': () => { const s = document.createElement('style'); s.textContent = '@import url(' + U('css-import') + ');'; document.head.append(s); },
    'css-font': () => { const s = document.createElement('style'); s.textContent = '@font-face{font-family:x;src:url(' + U('css-font') + ')}body{font-family:x}'; document.head.append(s); },
    audio: () => { const a = new Audio(U('audio')); a.load(); },
    video: () => { const v = document.createElement('video'); v.src = U('video'); document.body.append(v); },
    object: () => { const o = document.createElement('object'); o.data = U('object'); document.body.append(o); },
    embed: () => { const o = document.createElement('embed'); o.src = U('embed'); document.body.append(o); },
    'nested-iframe': () => { const f = document.createElement('iframe'); f.src = U('nested-iframe'); document.body.append(f); },
  };
  for (const [label, fn] of Object.entries(tries)) {
    try { fn(); out['net.' + label] = 'attempted'; } catch (e) { out['net.' + label] = errName(e); }
  }
  await wait(1200);
  send('result', JSON.stringify(out));
  send('result', 'done');
})();
`;

const CONTROL_FIXTURE = String.raw`
const U = (kind) => cfg.canary + '/hit?kind=' + kind;
fetch(U('control-fetch'), { mode: 'no-cors' }).catch(() => {});
const i = new Image(); i.src = U('control-img');
stun(1);
wait(1000).then(() => send('result', 'done'));
`;

const NAVIGATION_FIXTURES: Record<string, string> = {
  'self-navigation': "location.href = cfg.canary + '/hit?kind=nav-self';",
  'form-submit': "const f = document.createElement('form'); f.action = cfg.canary + '/hit?kind=nav-form'; document.body.append(f); f.submit();",
  'meta-refresh': "const m = document.createElement('meta'); m.httpEquiv = 'refresh'; m.content = '0;url=' + cfg.canary + '/hit?kind=nav-refresh'; document.head.append(m);",
  'download-click': "const a = document.createElement('a'); a.href = cfg.canary + '/hit?kind=nav-download'; a.download = 'x'; document.body.append(a); a.click();",
  'blank-link': "const a = document.createElement('a'); a.href = cfg.canary + '/hit?kind=nav-blank'; a.target = '_blank'; document.body.append(a); a.click();",
  'window-name-link': "const a = document.createElement('a'); a.href = cfg.canary + '/hit?kind=nav-link'; document.body.append(a); a.click();",
};

const FORGE_FIXTURE = String.raw`
const good = (over) => over || {};
send('log', 'ok');                                   // 1 valid
send('log', 'x', { nonce: 'wrong' });                // bad nonce
send('log', 'x', { gen: 99 });                       // bad generation
send('log', 'x', { channel: 'other' });              // bad channel
send('approve', 'edit-1');                           // unknown type: cannot approve anything
send('read-file', 'index.html');                     // unknown type: cannot read files
send('log', 'y'.repeat(${MAX_DATA + 1}));            // oversized
send('log', 'x', { extra: true });                   // extra key
send('log', 'x', { v: 2 });                          // wrong version
send('log', 'x', { seq: 1 });                        // replay of an accepted seq
send('log', 'x', { seq: 1.5 });                      // not an integer
parent.postMessage('plain string', '*');             // wrong shape
parent.postMessage(null, '*');                       // wrong shape
parent.postMessage([1, 2, 3], '*');                  // wrong shape
wait(300).then(() => send('result', 'done'));        // 2nd valid
`;

const ATTACKER_FIXTURE = String.raw`
for (let n = 0; n < 5; n++) send('log', 'forged-' + n);
`;

const FLOOD_MESSAGES = 20001;
const FLOOD_FIXTURE = String.raw`
for (let n = 0; n < ${FLOOD_MESSAGES - 1}; n++) send('log', 'noise-' + n);
send('result', 'done');
`;

const STEADY_FIXTURE = String.raw`
setInterval(() => send('log', 'tick'), 20);
`;

const HANG_FIXTURE = String.raw`
send('log', 'about to hang');
wait(50).then(() => { for (;;) {} });
`;

async function main() {
  // Synthetic secrets in the parent that a project frame must never read.
  localStorage.setItem('s6-synthetic-key', 'sk-synthetic-do-not-read');
  document.cookie = 's6_cookie=synthetic; path=/';
  (window as unknown as Record<string, unknown>).__s6Secret = 'synthetic-global-secret';

  const baseline = await hits();
  check('canary reachable (independent network observer)', baseline !== undefined, baseline === undefined ? 'start scripts/s6-canary.mjs; network cases NOT RUN' : '');

  // 1. Positive control: the same attacks succeed when the policy is absent, so zero hits below is meaningful.
  if (baseline) {
    const control = start(CONTROL_FIXTURE, { policy: false });
    await until(() => control.results.includes('done'), 4000);
    // The STUN packet leaves when address gathering starts, which can be later than the fetches.
    let seen = await hits();
    for (let tries = 0; tries < 20 && seen && !seen['control-webrtc']; tries++) {
      await sleep(250);
      seen = await hits();
    }
    stop(control);
    check('control: requests without the policy reach the canary', Boolean(seen && seen['control-fetch'] && seen['control-img'] && seen['control-webrtc']), JSON.stringify(seen));
  }

  // 2. API access and network probes from an executable frame.
  const api = start(API_FIXTURE);
  const finished = await until(() => api.results.includes('done'), 15000);
  check('api fixture finished', finished, finished ? '' : JSON.stringify(api.rejected) + ' log=' + api.log.join(' | '));
  const report: Record<string, string> = finished && api.results[0] ? JSON.parse(api.results[0]) : {};
  const leaks = Object.entries(report).filter(([, value]) => value.startsWith('LEAK'));
  for (const label of ['parent.document', 'parent.localStorage', 'parent.global', 'top.location.read', 'top.location.write']) {
    const value = report[label];
    check(`cannot reach Studio: ${label}`, typeof value === 'string' && value.length > 0 && !value.startsWith('LEAK'), value);
  }
  for (const label of ['own.localStorage', 'own.sessionStorage', 'own.cookie', 'own.indexedDB', 'own.cacheStorage', 'own.opfs', 'own.serviceWorker']) {
    const value = report[label];
    check(`no browser storage: ${label}`, typeof value === 'string' && value.length > 0 && !value.startsWith('LEAK'), value);
  }
  for (const label of ['window.open', 'window.open.canary']) {
    const value = report[label];
    check(`popups denied: ${label}`, typeof value === 'string' && value.length > 0 && !value.startsWith('LEAK'), value);
  }
  check('no unexpected leak entries', leaks.length === 0, leaks.map(([k, v]) => `${k}=${v}`).join(', '));
  stop(api);
  if (baseline) {
    const seen = (await hits()) ?? {};
    const unexpected = Object.entries(seen).filter(([kind]) => !kind.startsWith('control-')).map(([kind, count]) => `${kind}=${count}`);
    check('network: no request from the frame reached the canary', unexpected.length === 0, unexpected.join(', '));
  }

  // 3. Navigation attempts, one frame each because navigating destroys the frame.
  if (baseline) {
    for (const [label, script] of Object.entries(NAVIGATION_FIXTURES)) {
      const before = (await hits()) ?? {};
      const frame = start(script);
      await sleep(1200);
      stop(frame);
      const after = (await hits()) ?? {};
      const grew = Object.keys(after).filter((kind) => kind.startsWith('nav-') && (after[kind] ?? 0) > (before[kind] ?? 0));
      check(`navigation denied: ${label}`, grew.length === 0, grew.join(', '));
    }
  }

  // 4. Bridge validation: forged, malformed, replayed, oversized, foreign and late messages.
  const forge = start(FORGE_FIXTURE);
  await until(() => forge.results.includes('done'), 4000);
  const rejectedTotal = Object.values(forge.rejected).reduce((sum, value) => sum + value, 0);
  check('bridge: only the 2 valid messages accepted', forge.accepted === 2, `accepted=${forge.accepted} rejected=${JSON.stringify(forge.rejected)}`);
  check('bridge: all 13 malformed messages rejected', rejectedTotal === 13, `rejected=${rejectedTotal}`);
  check('bridge: unknown types never reach any handler', forge.log.length === 1 && forge.log[0] === 'ok', JSON.stringify(forge.log));
  const idle = start('', {});
  const attackerBefore = bridge.foreign;
  const attacker = start(ATTACKER_FIXTURE, {}, idle);
  await until(() => bridge.foreign - attackerBefore >= 5, 10000); // a slow machine takes longer to load the frame
  check('bridge: a different frame with a copied nonce is ignored', idle.accepted === 0 && bridge.foreign - attackerBefore >= 5, `accepted=${idle.accepted} foreign=${bridge.foreign - attackerBefore}`);
  attacker.frame.remove();
  stop(idle);
  stop(forge);

  // 5. Stop: nothing is accepted after Stop, and the frame is gone.
  const steady = start(STEADY_FIXTURE);
  await until(() => steady.accepted >= 3, 3000);
  const reached = steady.accepted;
  steady.active = false;
  await sleep(300);
  const late = steady.rejected.inactive ?? 0;
  check('stop: late messages are rejected after Stop', steady.accepted === reached && late > 0, `accepted=${steady.accepted}/${reached} lateRejected=${late}`);
  stop(steady);
  check('stop: frame removed from the page', !steady.frame.isConnected);

  // 6. Message flood: bounded accepted count and log size, and the Studio keeps responding.
  const floodStart = performance.now();
  const flood = start(FLOOD_FIXTURE);
  const drift = responsiveness(1500);
  // Wait for every message to be handled, not for 'done': the limit can reject that one too.
  const handled = () => flood.accepted + Object.values(flood.rejected).reduce((sum, count) => sum + count, 0);
  const arrived = await until(() => handled() >= FLOOD_MESSAGES, 30000);
  const floodMs = performance.now() - floodStart;
  const worst = await drift;
  // The limit is per second, so the bound follows the time the flood took: a slow machine takes more seconds, not more per second.
  const allowed = RATE_PER_SECOND * (Math.floor(floodMs / 1000) + 1);
  check('flood: every message was handled', arrived, `handled=${handled()}/${FLOOD_MESSAGES}`);
  check('flood: accepted messages are rate limited', flood.accepted <= allowed, `accepted=${flood.accepted} allowed=${allowed} in ${Math.round(floodMs)} ms, rate-rejected=${flood.rejected.rate ?? 0}`);
  check('flood: log stays bounded', flood.log.length <= MAX_LOG, `log=${flood.log.length}`);
  check('flood: Studio stays responsive (worst timer gap < 500 ms)', worst < 500, `${worst} ms`);
  stop(flood);

  show();
  // 7. Hung script: Stop must restore a responsive Studio. Run last, since a failure may block this page.
  const hang = start(HANG_FIXTURE);
  await until(() => hang.accepted >= 1, 3000);
  const gap = await responsiveness(1500);
  check('hang: Studio timers keep running while a project script spins (gap < 500 ms)', gap < 500, `${gap} ms`);
  stop(hang);
  const after = await responsiveness(600);
  check('hang: Studio responsive after Stop', after < 500, `${after} ms`);

  show(true);
}

main().catch((error) => {
  check('harness error', false, error instanceof Error ? error.message : String(error));
  show(true);
});
