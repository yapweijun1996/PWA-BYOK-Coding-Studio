// The only channel from a project frame to the Studio. It carries bounded text and nothing else.
// The same code is exercised by the S6 suite (s6-isolation.html). See docs/WEB-DEVELOPMENT-STUDIO.md section 6.
import { t } from '../i18n';

export const MAX_DATA = 4000;
export const MAX_LOG = 200;
export const MAX_RESULTS = 50;
export const MAX_RESULT_BYTES = 64 * 1024;
export const RATE_PER_SECOND = 100;
/** Inert preview: no script may run at all. */
export const INERT_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
/** Script preview: inline scripts only. Network, frames, forms and storage stay closed. */
export const SCRIPT_CSP = "default-src 'none'; script-src 'unsafe-inline'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
/**
 * Frame script that must run before any project code. No CSP directive stops WebRTC in Chrome 159 (connect-src does not cover it and
 * `webrtc 'block'` had no effect), so a script could send STUN packets to any host. The constructors are removed instead; a child
 * frame cannot supply new ones, because frames inside the sandbox are cross-origin to each other.
 */
export const NO_WEBRTC = `for (const name of Object.getOwnPropertyNames(window)) {
  if (/^(?:webkit|moz)?RTC/.test(name)) { try { delete window[name]; Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false }); } catch (error) {} }
}`;
/** The Studio page must carry this, or a sandboxed project can still navigate its own frame to an external address. */
export const HOST_FRAME_POLICY = /frame-src\s+about:/;

export type ElementPick = { src: string; tag: string; classes: string; same: number; rule?: string; ruleMatches?: number };
// file:line:col | tag | classes | count [| ruleMatchCount~encodedSelector]. The frame is untrusted, so the text is
// matched strictly before it is used. The path may contain ordinary spaces but no other whitespace, control characters or '|'.
const PICK = /^((?:[^|\s]| ){1,300}):(\d{1,6}):(\d{1,6})\|([a-z][a-z0-9-]{0,30})\|([^|]{0,200})\|(\d{1,5})(?:\|(\d{1,5})~([^|]{1,400}))?$/;

export type BridgeSession = {
  channel: string;
  nonce: string;
  gen: number;
  active: boolean;
  lastSeq: number;
  accepted: number;
  rejected: Record<string, number>;
  log: string[];
  results: string[];
  /** UTF-16 code units times two, capped so results cannot grow without bound. */
  resultBytes: number;
  windowStart: number;
  windowCount: number;
  win?: Window;
  /** Called for each accepted log entry, already bounded. */
  onLog?: (text: string) => void;
  /** Called for each accepted element pick. */
  onPick?: (pick: ElementPick) => void;
};

export class Bridge {
  private readonly sessions = new Map<Window, BridgeSession>();
  /** Messages from windows that are not a registered session frame. */
  foreign = 0;

  constructor() {
    window.addEventListener('message', (event) => this.handle(event));
  }

  create(gen: number): BridgeSession {
    return {
      channel: crypto.randomUUID(), nonce: crypto.randomUUID(), gen, active: true, lastSeq: 0,
      accepted: 0, rejected: {}, log: [], results: [], resultBytes: 0, windowStart: 0, windowCount: 0,
    };
  }

  /** Call once the frame is in the document. */
  attach(frame: HTMLIFrameElement, session: BridgeSession) {
    session.win = frame.contentWindow!;
    this.sessions.set(session.win, session);
  }

  detach(session: BridgeSession) {
    session.active = false;
    if (session.win) this.sessions.delete(session.win);
  }

  private handle(event: MessageEvent) {
    const session = event.source ? this.sessions.get(event.source as Window) : undefined;
    if (!session) {
      this.foreign++;
      return;
    }
    const reject = (why: string) => { session.rejected[why] = (session.rejected[why] ?? 0) + 1; };
    if (!session.active) return reject('inactive');
    if (event.origin !== 'null') return reject('origin');
    const now = performance.now();
    if (now - session.windowStart > 1000) {
      session.windowStart = now;
      session.windowCount = 0;
    }
    if (++session.windowCount > RATE_PER_SECOND) return reject('rate');
    const message = event.data as Record<string, unknown> | null;
    const keys = message && typeof message === 'object' && !Array.isArray(message) ? Object.keys(message).sort().join() : '';
    if (keys !== 'channel,data,gen,nonce,seq,type,v') return reject('shape');
    if (message!.v !== 1) return reject('version');
    if (message!.channel !== session.channel) return reject('channel');
    if (message!.nonce !== session.nonce) return reject('nonce');
    if (message!.gen !== session.gen) return reject('generation');
    if (typeof message!.seq !== 'number' || !Number.isInteger(message!.seq) || message!.seq <= session.lastSeq) return reject('replay');
    if (typeof message!.data !== 'string' || message!.data.length > MAX_DATA) return reject('size');
    if (message!.type === 'pick') {
      const match = PICK.exec(message!.data);
      if (!match) return reject('pick');
      let rule: string | undefined;
      if (match[7] && match[8]) {
        try {
          rule = decodeURIComponent(match[8]);
        } catch {
          return reject('pick');
        }
      }
      session.lastSeq = message!.seq;
      session.accepted++;
      session.onPick?.({
        src: `${match[1]}:${match[2]}:${match[3]}`, tag: match[4]!, classes: match[5]!, same: Number(match[6]),
        ...(rule ? { rule, ruleMatches: Number(match[7]) } : {}),
      });
      return;
    }
    if (message!.type !== 'log' && message!.type !== 'result') return reject('type');
    if (message!.type === 'result'
      && (session.results.length >= MAX_RESULTS || session.resultBytes + message!.data.length * 2 > MAX_RESULT_BYTES)) {
      return reject('results');
    }
    session.lastSeq = message!.seq;
    session.accepted++;
    if (message!.type === 'result') {
      session.results.push(message!.data);
      session.resultBytes += message!.data.length * 2;
    } else if (session.log.length < MAX_LOG) {
      // The last slot holds a single notice, so the log never exceeds MAX_LOG and the cutoff is visible.
      const text = session.log.length === MAX_LOG - 1
        ? `Further console output was dropped (limit ${MAX_LOG}).`
        : message!.data.slice(0, 500);
      session.log.push(text);
      session.onLog?.(text);
    }
  }
}

/** Frame-side helper declarations, shared by test fixtures and the project bootstrap. */
export function frameSender(session: Pick<BridgeSession, 'channel' | 'nonce' | 'gen'>) {
  const config = JSON.stringify({ channel: session.channel, nonce: session.nonce, gen: session.gen });
  return `const cfg = ${config};
let seq = 0;
const send = (type, data, over) => parent.postMessage(Object.assign({ v: 1, channel: cfg.channel, nonce: cfg.nonce, gen: cfg.gen, seq: ++seq, type, data }, over || {}), '*');`;
}

/** Runs first in a project frame: forwards errors and console output through the bridge as bounded text. */
export function projectBootstrap(session: Pick<BridgeSession, 'channel' | 'nonce' | 'gen'>, options: { pick?: boolean } = {}) {
  return `(function () {
${NO_WEBRTC}
${frameSender(session)}
const clip = (value) => { try { return String(value).slice(0, 400); } catch (error) { return '?'; } };
addEventListener('error', (event) => send('log', 'error: ' + clip(event.message) + (event.lineno ? ' (line ' + event.lineno + ')' : '')));
addEventListener('unhandledrejection', (event) => send('log', 'unhandled rejection: ' + clip(event.reason)));
for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level];
  console[level] = (...args) => { send('log', level + ': ' + args.map(clip).join(' ')); original.apply(console, args); };
}
${options.pick ? `
const mark = document.createElement('style');
mark.textContent = '[data-studio-pick]{outline:2px solid #4c8dff !important;outline-offset:1px}';
document.head.append(mark);
let hover;
const owner = (event) => (event.target && event.target.closest ? event.target.closest('[data-studio-src]') : null);
document.addEventListener('mouseover', (event) => {
  if (hover) hover.removeAttribute('data-studio-pick');
  hover = owner(event);
  if (hover) hover.setAttribute('data-studio-pick', '');
}, true);
document.addEventListener('click', (event) => {
  const element = owner(event);
  if (!element) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  const tag = element.tagName.toLowerCase();
  const classes = (element.getAttribute('class') || '').trim().split(/\\s+/).filter(Boolean).slice(0, 6);
  const selector = tag + classes.map((name) => '.' + CSS.escape(name)).join('');
  const sharedRule = (() => {
    let best;
    const visit = (rules) => {
      for (const rule of rules) {
        if (rule.selectorText) {
          let matches = 0;
          let applies = false;
          try { matches = document.querySelectorAll(rule.selectorText).length; applies = element.matches(rule.selectorText); } catch {}
          if (matches > 1 && applies && (!best || matches > best.count)) best = { selector: rule.selectorText, count: matches };
        }
        if (rule.cssRules) visit(rule.cssRules);
      }
    };
    for (const sheet of document.styleSheets) { try { visit(sheet.cssRules); } catch {} }
    return best;
  })();
  send('pick', element.getAttribute('data-studio-src') + '|' + tag + '|' + classes.join(' ') + '|' + document.querySelectorAll(selector).length
    + (sharedRule ? '|' + sharedRule.count + '~' + encodeURIComponent(sharedRule.selector) : ''));
}, true);` : ''}
send('log', 'ready');
})();`;
}

export type ScriptGate = { ok: boolean; reason: string };

/** Checks the isolation basics in the current browser and hosting setup. A pass is necessary, not sufficient: see the S6 suite. */
export function probeScriptIsolation(): Promise<ScriptGate> {
  const hosted = [...document.querySelectorAll<HTMLMetaElement>('meta[http-equiv]')]
    .some((meta) => meta.httpEquiv.toLowerCase() === 'content-security-policy' && HOST_FRAME_POLICY.test(meta.content));
  if (!hosted) return Promise.resolve({ ok: false, reason: t('preview.noFramePolicy') });
  return new Promise((resolve) => {
    const frame = document.createElement('iframe');
    const done = (gate: ScriptGate) => {
      clearTimeout(timer);
      window.removeEventListener('message', listen);
      frame.remove();
      resolve(gate);
    };
    const listen = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.origin !== 'null') return;
      const report = event.data as Record<string, unknown> | null;
      const failed = report && typeof report === 'object'
        ? ['parent', 'storage', 'popup', 'connect'].filter((key) => report[key] !== 'denied') : ['report'];
      done(failed.length ? { ok: false, reason: t('preview.probeFailed', { checks: failed.join(', ') }) } : { ok: true, reason: '' });
    };
    const timer = setTimeout(() => done({ ok: false, reason: t('preview.probeSilent') }), 3000);
    window.addEventListener('message', listen);
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.style.cssText = 'position:fixed;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${SCRIPT_CSP}"><script>
const denied = (fn) => { try { fn(); return 'allowed'; } catch (error) { return 'denied'; } };
(async () => {
  // A local, connection-refused address: if the policy were absent this would stay on the machine but never succeed.
  // The securitypolicyviolation event is the proof that CSP stopped the fetch before any traffic could be generated.
  let directive = '';
  const blocked = new Promise((resolve) => {
    addEventListener('securitypolicyviolation', (event) => {
      directive = event.effectiveDirective || event.violatedDirective || '';
      resolve();
    }, { once: true });
    setTimeout(resolve, 250);
  });
  fetch('http://127.0.0.1:9/').catch(() => {});
  await blocked;
  parent.postMessage({
    parent: denied(() => parent.document.body),
    storage: denied(() => localStorage.length),
    popup: window.open('about:blank') === null ? 'denied' : 'allowed',
    connect: directive === 'connect-src' || directive === 'default-src' ? 'denied' : 'allowed',
  }, '*');
})();
<\/script>`;
    document.body.append(frame);
  });
}
