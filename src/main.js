import { createModels, createProvider } from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import './register-service-worker';

const models = createModels();
for (const p of [openaiProvider(), anthropicProvider(), googleProvider(), openrouterProvider()]) {
  models.setProvider(p);
}


// Live model discovery (browser fetch, user's key). Returns [{id,name,ctx,maxOut,vision,price}]
const LIVE = {
  openai: async (key) => {
    const j = await getJson('https://api.openai.com/v1/models', { Authorization: 'Bearer ' + key });
    return j.data.map((m) => ({ id: m.id, name: m.id }));
  },
  anthropic: async (key) => {
    const j = await getJson('https://api.anthropic.com/v1/models?limit=100', {
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    });
    return j.data.map((m) => ({ id: m.id, name: m.display_name || m.id }));
  },
  google: async (key) => {
    const j = await getJson('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=' + encodeURIComponent(key));
    return j.models
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => ({ id: m.name.replace(/^models\//, ''), name: m.displayName, ctx: m.inputTokenLimit, maxOut: m.outputTokenLimit }));
  },
  openrouter: async () => {
    const j = await getJson('https://openrouter.ai/api/v1/models');
    return j.data.map((m) => ({
      id: m.id, name: m.name, ctx: m.context_length,
      vision: (m.architecture?.input_modalities || []).includes('image'),
      price: m.pricing ? `$${(m.pricing.prompt * 1e6).toFixed(2)} in / $${(m.pricing.completion * 1e6).toFixed(2)} out per 1M` : '',
    }));
  },
};

async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

function infoText(providerId, live) {
  const cat = models.getModel(providerId, live.id);
  const parts = [];
  if (live.name && live.name !== live.id) parts.push(live.name);
  const ctx = live.ctx ?? cat?.contextWindow;
  const out = live.maxOut ?? cat?.maxTokens;
  if (ctx) parts.push(`context ${ctx.toLocaleString()}`);
  if (out) parts.push(`max out ${out.toLocaleString()}`);
  const vision = live.vision ?? cat?.input?.includes('image');
  if (vision !== undefined) parts.push(vision ? 'vision' : 'text only');
  if (cat?.reasoning) parts.push('reasoning');
  if (cat?.cost) parts.push(`$${cat.cost.input}/${cat.cost.output} per 1M`);
  else if (live.price) parts.push(live.price);
  parts.push(cat ? 'in pi-ai catalog' : 'NOT in pi-ai catalog (uses template settings)');
  return parts.join(' | ');
}

// Catalog model, or a clone of a same-provider template when the model is new.
function resolveModel(providerId, id) {
  const cat = models.getModel(providerId, id);
  if (cat) return cat;
  const tpl = models.getModels(providerId)[0];
  return { ...tpl, id, name: id };
}


// Default = cheap + fast model. Preferred ids first (in order), else cheapest catalog model.
const PREFERRED = {
  openai: [/^gpt-6-luna$/, /luna/, /mini/, /nano/],
  anthropic: [/^claude-haiku-5-5$/, /haiku-5/, /haiku/],
  google: [/^gemini-3\.1-flash-lite$/, /flash-lite/, /flash/],
  openrouter: [/^openai\/gpt-6-luna$/, /^anthropic\/claude-haiku-5-5$/, /haiku/, /luna/],
};
function pickDefault(providerId, items) {
  for (const re of PREFERRED[providerId] || []) {
    const hit = items.find((m) => re.test(m.id));
    if (hit) return hit.id;
  }
  let best = null, bestCost = Infinity;
  for (const m of items) {
    const c = models.getModel(providerId, m.id)?.cost;
    if (c && c.input + c.output > 0 && c.input + c.output < bestCost) { best = m.id; bestCost = c.input + c.output; }
  }
  return best ?? items[0]?.id ?? '';
}

// Custom servers often allow only a few CORS request headers (authorization, content-type, ...).
// The OpenAI SDK adds x-stainless-* headers by default, which fails the preflight. null removes a default header.
const STRIP_SDK_HEADERS = Object.fromEntries(
  ['retry-count', 'lang', 'package-version', 'os', 'arch', 'runtime', 'runtime-version', 'timeout', 'helper-method']
    .map((h) => ['x-stainless-' + h, null]),
);

const rows = document.getElementById('rows');
const promptEl = document.getElementById('prompt');

/** Builds elements without HTML parsing, so provider text and errors are always inserted as text. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else if (key === 'style') node.style.cssText = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

function setStatus(status, kind, text) {
  status.replaceChildren(h('span', { class: kind, text }));
}

function makeRow(title, { providerId, lm }) {
  const el = h('div', { class: 'row' },
    h('h3', { text: title }),
    lm
      ? h('input', { class: 'url', type: 'text', value: 'http://localhost:1234/v1' })
      : h('input', { class: 'key', type: 'password', placeholder: 'API key (models auto-load)' }),
    lm
      ? h('button', { class: 'load', text: 'Load models' })
      : h('button', { class: 'refresh', text: 'Refresh models' }),
    h('input', {
      class: 'model', type: 'text', placeholder: 'type to filter / pick model', autocomplete: 'off', style: 'width:280px',
    }),
    h('datalist', { class: 'dl' }),
    h('span', { class: 'effwrap', style: 'display:none' }, 'effort ', h('select', { class: 'effort' })),
    h('button', { class: 'run', text: 'Test' }),
    h('div', { class: 'info', style: 'color:#555;font-size:12px' }),
    h('div', { class: 'status' }),
    h('pre', { class: 'out' }),
  );
  rows.appendChild(el);
  const $ = (s) => el.querySelector(s);
  const sel = $('.model'), dl = $('.dl'), out = $('.out'), status = $('.status');

  let liveList = [];
  const showInfo = () => {
    const live = liveList.find((l) => l.id === sel.value);
    $('.info').textContent = live ? infoText(providerId, live) : '';
  };
  const dlId = 'dl-' + Math.random().toString(36).slice(2);
  dl.id = dlId; sel.setAttribute('list', dlId);
  const setOptions = (items) => {
    dl.replaceChildren();
    for (const m of items) { const o = document.createElement('option'); o.value = m.id; if (m.name && m.name !== m.id) o.label = m.name; dl.appendChild(o); }
    sel.value = providerId ? pickDefault(providerId, items) : (items[0]?.id ?? '');
  };
  // combobox UX: clear on focus so the full list shows; restore if left empty
  let prev = '';
  sel.addEventListener('focus', () => { prev = sel.value; sel.value = ''; });
  sel.addEventListener('blur', () => { if (!sel.value) sel.value = prev; showInfo(); });
  const fill = (list) => {
    liveList = list;
    setOptions(list);
    showInfo();
  };
  sel.addEventListener('input', showInfo);
  sel.addEventListener('change', showInfo);
  if (!lm) {
    fill(models.getModels(providerId).slice(0, 300).map((m) => ({ id: m.id, name: m.name })));
    const refresh = async () => {
      const key = $('.key').value.trim();
      if (!key && providerId !== 'openrouter') return;
      status.textContent = 'loading live model list...';
      try {
        const list = await LIVE[providerId](key);
        fill(list);
        setStatus(status, 'ok', `loaded ${list.length} live models (CORS ok)`);
      } catch (e) {
        setStatus(status, 'bad', `model list failed: ${e.message}`);
      }
    };
    $('.refresh').onclick = refresh;
    let t;
    $('.key').addEventListener('input', () => { clearTimeout(t); t = setTimeout(refresh, 700); });
    if (providerId === 'openrouter') refresh();
  }

  const lmDetails = new Map();
  const refreshEffort = () => {
    const d = lmDetails.get(sel.value);
    const efforts = d?.reasoning?.thinks ? (d.reasoning.efforts || []) : [];
    const eff = $('.effort');
    eff.replaceChildren();
    if (efforts.length) {
      eff.add(new Option('off', ''));
      for (const e of efforts) eff.add(new Option(e + (e === d.reasoning.default ? ' (server default)' : ''), e));
      eff.value = efforts.includes('low') ? 'low' : efforts[0];
    }
    $('.effwrap').style.display = efforts.length ? '' : 'none';
  };
  const lmInfo = (d) => {
    if (!d) return '';
    const ctx = d.context_length || d.max_context_length || d.max_model_len;
    const lim = d.limits || {};
    return [d.id, ctx && 'ctx ' + ctx.toLocaleString(), (d.input_modalities || (d.vision ? ['text', 'image'] : [])).join('+'),
      d.reasoning?.thinks && 'thinks (' + (d.reasoning.efforts || []).join('/') + ', default ' + d.reasoning.default + ')',
      lim.pdf_pages && 'PDF ' + lim.pdf_pages + ' pages', lim.images && 'images<=' + lim.images, lim.request_bytes && 'req<=' + Math.round(lim.request_bytes / 1048576) + 'MB'].filter(Boolean).join(' | ');
  };
  if (lm) {
    sel.addEventListener('input', () => { refreshEffort(); $('.info').textContent = lmInfo(lmDetails.get(sel.value)); });
    sel.addEventListener('change', () => { refreshEffort(); $('.info').textContent = lmInfo(lmDetails.get(sel.value)); });
    $('.load').onclick = async () => {
      try {
        const base = $('.url').value.replace(/\/$/, '');
        const r = await fetch(base + '/models');
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !Array.isArray(j.data)) {
          throw new Error(`HTTP ${r.status}: ${j?.error?.message || 'response has no model list (data[])'}`);
        }
        setOptions(j.data);
        lmDetails.clear();
        for (const d of j.data) lmDetails.set(d.id, d);
        refreshEffort();
        $('.info').textContent = lmInfo(lmDetails.get(sel.value));
        setStatus(status, 'ok', `loaded ${j.data.length} models (CORS ok)`);
      } catch (e) {
        setStatus(status, 'bad', `load failed: ${e.message}`);
      }
    };
  }

  $('.run').onclick = async () => {
    out.textContent = '';
    status.textContent = 'running...';
    const t0 = performance.now();
    try {
      let model, opts = {};
      if (lm) {
        const base = $('.url').value.replace(/\/$/, '');
        const id = sel.value;
        const d = lmDetails.get(id) || {};
        const efforts = d.reasoning?.thinks ? (d.reasoning.efforts || []) : [];
        const levelMap = {};
        for (const e of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) levelMap[e] = efforts.includes(e) ? e : null;
        model = {
          id, name: id, api: 'openai-completions', provider: 'lmstudio', baseUrl: base,
          reasoning: efforts.length > 0, input: d.vision ? ['text', 'image'] : ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: d.context_length || 32000, maxTokens: 8192,
          compat: { supportsReasoningEffort: efforts.length > 0, supportsDeveloperRole: false },
          ...(efforts.length ? { thinkingLevelMap: levelMap } : {}),
        };
        const m = createModels();
        m.setProvider(createProvider({
          id: 'lmstudio', name: 'LM Studio', baseUrl: base,
          auth: { apiKey: { name: 'LM Studio', resolve: async () => ({ auth: {} }) } },
          models: [model], api: openAICompletionsApi(),
        }));
        return await stream(m, m.getModel('lmstudio', id), { apiKey: 'lm-studio', headers: STRIP_SDK_HEADERS }, out, status, t0, $('.effort').value || undefined);
      }
      model = resolveModel(providerId, sel.value);
      opts = { apiKey: $('.key').value };
      await stream(models, model, opts, out, status, t0);
    } catch (e) {
      setStatus(status, 'bad', `FAIL: ${e.message}`);
    }
  };
}

async function stream(m, model, opts, out, status, t0, reasoning) {
  const ctx = { messages: [{ role: 'user', content: promptEl.value, timestamp: Date.now() }] };
  let first = null;
  const s = reasoning ? m.streamSimple(model, ctx, { ...opts, reasoning }) : m.stream(model, ctx, opts);
  let thinkChars = 0, firstAny = null;
  for await (const ev of s) {
    if (firstAny === null && (ev.type === 'thinking_delta' || ev.type === 'text_delta')) firstAny = performance.now() - t0;
    if (ev.type === 'thinking_delta') {
      thinkChars += ev.delta.length;
      status.textContent = `thinking... (${thinkChars} chars)`;
    } else if (ev.type === 'text_delta') {
      if (first === null) first = performance.now() - t0;
      out.textContent += ev.delta;
    } else if (ev.type === 'error') {
      setStatus(status, 'bad', `FAIL: ${ev.error.errorMessage}`);
      return;
    }
  }
  const fin = await s.result();
  const ms = Math.round(performance.now() - t0);
  status.replaceChildren(
    h('span', { class: 'ok', text: 'OK' }),
    ` first byte ${Math.round(firstAny ?? -1)}ms, first answer token ${Math.round(first ?? -1)}ms, total ${ms}ms${thinkChars ? `, thinking ${thinkChars} chars` : ''}, stop=${fin.stopReason}`,
  );
}

makeRow('OpenAI', { providerId: 'openai' });
makeRow('Anthropic', { providerId: 'anthropic' });
makeRow('Google Gemini', { providerId: 'google' });
makeRow('OpenRouter', { providerId: 'openrouter' });
makeRow('LM Studio (local, OpenAI-compatible)', { lm: true });
document.querySelector('.row:last-child .load').click();
