'use strict';
/**
 * gemini-router.js
 * 1) Zero-API local intent parser   2) models.list discovery + tiering
 * 3) RPM/TPM/RPD guard              4) 429 backoff + automatic tier failover
 * No Electron imports, so it runs under plain Node (npm run test:intents).
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// Only used when models.list is unreachable AND no cache exists.
const FALLBACK_MODELS = ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro'];
// Conservative free-tier defaults; override in <userData>/limits.json (by tier or exact model id).
const DEFAULT_LIMITS = {
  lite: { rpm: 15, tpm: 250000, rpd: 1000 },
  flash: { rpm: 10, tpm: 250000, rpd: 250 },
  pro: { rpm: 5, tpm: 250000, rpd: 100 },
};
const SAFETY = 0.9;
const IMAGE_TOKENS = 1300;

class AbortedError extends Error { constructor() { super('Aborted'); this.name = 'AbortError'; } }
class RateLimitedError extends Error {
  constructor(ms) { super(`All Gemini models are cooling down (~${Math.ceil(ms / 1000)}s)`); this.name = 'RateLimitedError'; this.retryAfterMs = ms; }
}
class ApiError extends Error {
  constructor(msg, status, extra = {}) { super(msg); this.name = 'ApiError'; this.status = status; Object.assign(this, extra); }
}

const jitter = (max) => Math.random() * max;
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new AbortedError());
    const onAbort = () => { clearTimeout(t); reject(new AbortedError()); };
    const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/* ───────────────────────── prompts ───────────────────────── */

const SYSTEM_PROMPT = `You are "Knot", a compact on-screen companion for a Windows PC. Reply with ONE JSON object only:
{"mode":"guide"|"act"|"answer","reply":"<=2 short sentences","box_2d":[ymin,xmin,ymax,xmax]|null,"actions":[]}
Rules:
- "mode": "guide" when you point at something on screen, "act" when you are also clicking, typing or opening, "answer" for plain answers.
- "box_2d" is [ymin,xmin,ymax,xmax]: integers normalized 0-1000 on the attached screenshot (0,0 is top-left). Box the element tightly. Use null when nothing on screen is relevant, and never invent elements.
- "actions" is only for Hands mode ON. Allowed: {"type":"open","target":"app, url or file"}, {"type":"play_media","platform":"youtube"|"spotify","query":"song or artist"}, {"type":"click","target":"element name","x":0-1000,"y":0-1000}, {"type":"type","text":"...","enter":false}, {"type":"hotkey","target":"ctrl+l"}. Max 6, in order, only what the user asked for. Never delete, send, pay or submit unless explicitly asked.
- To play a song, use "play_media" with "platform" youtube (the default) or spotify, and put the song and artist in "query". Do not open a search page for music.
- If Hands is OFF, return no actions; guide with "box_2d" instead.
- Be brief, plain text in "reply", no markdown.`;

function buildPrompt(question, { point, vision, hands }) {
  const lines = [`User request: ${question}`];
  lines.push(vision ? 'A screenshot of the user\'s screen is attached.' : 'No screenshot is attached; "box_2d" must be null.');
  if (point) lines.push(`The user used point-and-ask with the cursor at x=${Math.round(point.x)}, y=${Math.round(point.y)} (0-1000 on the screenshot). Answer about what is under or near that spot.`);
  lines.push(hands ? 'Hands mode: ON (actions allowed).' : 'Hands mode: OFF (no actions).');
  lines.push('Pick "mode" and fill "reply" before anything else; keep it under two sentences.');
  return lines.join('\n');
}

/* ───────────────────────── key combos ───────────────────────── */

const KEY_ALIASES = {
  control: 'ctrl', ctl: 'ctrl', ctrl: 'ctrl', shift: 'shift', alt: 'alt', option: 'alt',
  windows: 'win', win: 'win', super: 'win', enter: 'enter', return: 'enter', escape: 'esc', esc: 'esc',
  tab: 'tab', space: 'space', spacebar: 'space', backspace: 'backspace', delete: 'delete', del: 'delete',
  home: 'home', end: 'end', pageup: 'pageup', pagedown: 'pagedown', left: 'left', right: 'right', up: 'up', down: 'down',
  volumeup: 'volumeup', volumedown: 'volumedown', mute: 'mute', next: 'next', prev: 'prev', playpause: 'playpause',
};
const MODS = new Set(['ctrl', 'shift', 'alt', 'win']);

function canonKey(tok) {
  const t = String(tok).toLowerCase();
  if (KEY_ALIASES[t]) return KEY_ALIASES[t];
  if (/^f([1-9]|1[0-2])$/.test(t)) return t;
  if (/^[a-z0-9]$/.test(t)) return t;
  return null;
}

/** "Ctrl + Shift + T" | ['ctrl','t'] -> ['ctrl','shift','t'] (modifiers first) or null. */
function parseCombo(input) {
  const arr = Array.isArray(input)
    ? input
    : String(input || '').toLowerCase().replace(/\bplus\b/g, '+').split(/\s*\+\s*|\s+/).filter(Boolean);
  if (!arr.length || arr.length > 5) return null;
  const keys = [];
  for (const tok of arr) {
    const k = canonKey(tok);
    if (!k) return null;
    if (!keys.includes(k)) keys.push(k);
  }
  if (keys.filter((k) => !MODS.has(k)).length > 1) return null;
  keys.sort((a, b) => (MODS.has(b) ? 1 : 0) - (MODS.has(a) ? 1 : 0));
  return keys;
}

/* ───────────────────────── local fast path ───────────────────────── */

const truncQuery = (s) => (s.length > 34 ? s.slice(0, 33) + '…' : s);

const KNOWN_SITE = /^(youtube|google|gmail|github|reddit|twitter|x|facebook|instagram|netflix|amazon|wikipedia|maps|google maps|chatgpt|linkedin|twitch|spotify web)$/i;

/**
 * Returns { type:'open'|'type'|'hotkey', ..., summary } or null (null -> Gemini).
 * Pure regex, no network: runs in well under a millisecond.
 */
function parseLocalIntent(input) {
  let t = String(input || '').trim();
  if (!t || t.length > 200) return null;
  t = t.replace(/[.!]+$/, '').trim();
  for (let i = 0; i < 2; i++) t = t.replace(/^(?:please|pls|hey|ok|okay|can you|could you|would you|will you|i want you to|i want to|i need to)\s+/i, '');
  t = t.replace(/\s+(?:please|for me|now|thanks|thank you)$/i, '').trim();
  let m;

  // volume
  if ((m = t.match(/^(?:turn |set |make )?(?:the )?(?:sound |system )?volume (up|down)(?: (?:by )?(\d{1,3}) ?%?)?$/i)) ||
      (m = t.match(/^turn (up|down) (?:the )?(?:sound |system )?volume(?: (?:by )?(\d{1,3}) ?%?)?$/i))) {
    const up = m[1].toLowerCase() === 'up';
    const steps = Math.min(50, m[2] ? Math.max(1, Math.ceil(parseInt(m[2], 10) / 2)) : 5);
    return { type: 'hotkey', keys: [up ? 'volumeup' : 'volumedown'], repeat: steps, summary: `Volume ${up ? 'up' : 'down'}` };
  }
  if ((m = t.match(/^(?:make it |it'?s too quiet,? |turn it )?(louder|quieter|softer)$/i))) {
    const up = m[1].toLowerCase() === 'louder';
    return { type: 'hotkey', keys: [up ? 'volumeup' : 'volumedown'], repeat: 5, summary: `Volume ${up ? 'up' : 'down'}` };
  }
  if (/^(?:un)?mute(?: (?:the )?(?:sound|volume|audio|pc|computer))?$/i.test(t)) {
    return { type: 'hotkey', keys: ['mute'], repeat: 1, summary: 'Toggle mute' };
  }

  // media
  if ((m = t.match(/^(next|skip)(?: (?:song|track))?$/i))) return { type: 'hotkey', keys: ['next'], repeat: 1, summary: 'Next track' };
  if ((m = t.match(/^(?:previous|prev|last)(?: (?:song|track))$/i))) return { type: 'hotkey', keys: ['prev'], repeat: 1, summary: 'Previous track' };
  if (/^(?:play|pause|resume|play\/pause|play pause)(?: (?:the )?(?:music|song|media|video))?$/i.test(t)) {
    return { type: 'hotkey', keys: ['playpause'], repeat: 1, summary: 'Play/pause' };
  }

  // music: "play blinding lights on spotify", "spotify play ...", "play ... on youtube", "play ..."
  const mediaTail = '(?:\\s+(?:app|desktop|player|web))?$';
  const onSomewhere = t.match(new RegExp(`^(?:play|put on|listen to)\\s+(.{1,120}?)\\s+(?:on|in|with)\\s+(?:the\\s+)?(spotify|youtube|yt|you tube)${mediaTail}`, 'i'));
  const platformLast = onSomewhere || t.match(new RegExp(`^(?:play|put on|listen to)\\s+(.{1,120}?)\\s+(spotify|youtube|yt|you tube)${mediaTail}`, 'i'));
  if (platformLast) {
    const platform = /spotify/i.test(platformLast[2]) ? 'spotify' : 'youtube';
    const query = platformLast[1].trim().replace(/^["'“”]+|["'“”]+$/g, '');
    if (query && !/^(?:music|song|video|it|that|this|something)$/i.test(query)) {
      return { type: 'play_media', platform, query, summary: `Play "${truncQuery(query)}" on ${platform === 'spotify' ? 'Spotify' : 'YouTube'}` };
    }
  }
  if ((m = t.match(/^(spotify|youtube|yt|you tube)\s*[:,]?\s*(?:play|search(?:\s+for)?)\s+(.{1,120})$/i))) {
    const platform = /spotify/i.test(m[1]) ? 'spotify' : 'youtube';
    const query = m[2].trim().replace(/^["'“”]+|["'“”]+$/g, '');
    if (query) return { type: 'play_media', platform, query, summary: `Play "${truncQuery(query)}" on ${platform === 'spotify' ? 'Spotify' : 'YouTube'}` };
  }
  if ((m = t.match(/^(?:play|put on|listen to)\s+(.{2,120})$/i)) && !/^(?:music|song|video)$/i.test(m[1].trim())) {
    const query = m[1].trim().replace(/^["'“”]+|["'“”]+$/g, '');
    if (query && !/\b(?:and then|then play)\b/i.test(query)) {
      return { type: 'play_media', platform: 'youtube', query, summary: `Play "${truncQuery(query)}" on YouTube` };
    }
  }

  // type <text> [and press enter]
  if ((m = t.match(/^type\s+(.+)$/i))) {
    let text = m[1];
    let enter = false;
    const e = text.match(/^(.*?)\s+(?:and\s+)?(?:then\s+)?(?:press\s+)?(?:enter|return)$/i);
    if (e && e[1].trim()) { text = e[1]; enter = true; }
    text = text.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '');
    if (text) return { type: 'type', text, enter, summary: `Type "${text.length > 40 ? text.slice(0, 39) + '…' : text}"${enter ? ' + Enter' : ''}` };
  }

  // press <keys>
  if ((m = t.match(/^(?:press|hit|hold)\s+(.+)$/i))) {
    const cleaned = m[1].replace(/\b(?:the|key|keys|button|on|my|keyboard)\b/gi, ' ').trim();
    const keys = parseCombo(cleaned);
    if (keys) return { type: 'hotkey', keys, repeat: 1, summary: `Press ${keys.join('+')}` };
  }

  // search -> browser URL (no API)
  if ((m = t.match(/^(?:search|google|look up)(?: google)?(?: for)?\s+(.{2,120})$/i))) {
    const q = m[1].trim();
    return { type: 'open', target: `https://www.google.com/search?q=${encodeURIComponent(q)}`, summary: `Search "${q.length > 40 ? q.slice(0, 39) + '…' : q}"` };
  }

  // open / launch
  if ((m = t.match(/^(open|launch|start|run|go to|goto|browse to|visit|take me to)\s+(.+)$/i))) {
    const verb = m[1].toLowerCase();
    let target = m[2].trim().replace(/^(?:the|my|up|a)\s+/i, '').replace(/\s+(?:app|application|program)$/i, '').trim();
    if (!target || /[?]/.test(target) || target.split(/\s+/).length > 4) return null;
    if (/\b(?:and|then|that|which|how|why|what|where|when|but|so)\b/i.test(target)) return null;
    if (/^(?:go to|goto|browse to|visit|take me to)$/.test(verb) && !(/\./.test(target) || KNOWN_SITE.test(target))) return null;
    return { type: 'open', target, summary: `Open ${target}` };
  }
  return null;
}

const VISION_RE = /\b(where|click|button|icon|menu|tab|window|screen|screenshot|this|that|here|point|show me|guide|find|locate|highlight|how (?:do|can|to) i|look at|on my|in this|toolbar|settings page|dialog)\b/i;
function isVisionQuery(text) { return VISION_RE.test(String(text || '')); }
function isComplexQuery(text) {
  const s = String(text || '');
  return s.split(/\s+/).length > 28 || /\b(step by step|steps|workflow|multi-?step|first .* then|and then|plan)\b/i.test(s);
}

/* ───────────────────────── result parsing ───────────────────────── */

function parseModelJson(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(raw); } catch { /* fall through */ }
  const m = raw.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* fall through */ } }
  return { answer: raw.slice(0, 600) };
}

function boxOrNull(b) {
  if (!Array.isArray(b) || b.length !== 4 || !b.every((n) => Number.isFinite(Number(n)))) return null;
  const [y0, x0, y1, x1] = b.map((n) => Math.min(1000, Math.max(0, Number(n))));
  if (x1 <= x0 || y1 <= y0) return null;
  return [y0, x0, y1, x1];
}

/**
 * Accepts the current contract {mode, reply, box_2d, actions} and the older
 * {answer, target:{box_2d,label}, actions}; always returns the current shape.
 */
function normalizeResult(raw) {
  const out = { mode: 'answer', reply: '', answer: '', box_2d: null, target: null, actions: [] };
  if (!raw || typeof raw !== 'object') return out;
  out.reply = String(raw.reply ?? raw.answer ?? raw.text ?? '').slice(0, 600);
  out.answer = out.reply;
  out.box_2d = boxOrNull(raw.box_2d) || boxOrNull(raw.target && raw.target.box_2d);
  if (out.box_2d) {
    out.target = {
      box_2d: out.box_2d,
      label: String((raw.target && raw.target.label) || raw.label || '').slice(0, 60),
    };
  }
  if (Array.isArray(raw.actions)) {
    for (const a of raw.actions.slice(0, 6)) {
      if (!a || typeof a !== 'object') continue;
      if (a.type === 'open' && typeof a.target === 'string' && a.target) out.actions.push({ type: 'open', target: a.target.slice(0, 300) });
      else if (a.type === 'play_media') {
        const platform = /spotify/i.test(String(a.platform || a.target || '')) ? 'spotify' : 'youtube';
        const query = String(a.query || a.text || a.target || '').trim().slice(0, 160);
        if (query && !/^(?:youtube|spotify|yt)$/i.test(query)) out.actions.push({ type: 'play_media', platform, query });
      }
      else if (a.type === 'type' && typeof a.text === 'string' && a.text) out.actions.push({ type: 'type', text: a.text.slice(0, 1000), enter: !!a.enter });
      else if (a.type === 'hotkey') {
        const keys = a.keys ?? a.target;
        if (typeof keys === 'string' || Array.isArray(keys)) out.actions.push({ type: 'hotkey', keys });
      } else if (a.type === 'click') {
        const box = boxOrNull(a.box_2d);
        const x = Number.isFinite(Number(a.x)) ? Number(a.x) : box ? (box[1] + box[3]) / 2 : NaN;
        const y = Number.isFinite(Number(a.y)) ? Number(a.y) : box ? (box[0] + box[2]) / 2 : NaN;
        if (Number.isFinite(x) && Number.isFinite(y)) {
          out.actions.push({
            type: 'click', x: Math.min(1000, Math.max(0, x)), y: Math.min(1000, Math.max(0, y)),
            label: String(a.label || a.target || '').slice(0, 60), double: !!a.double,
          });
        }
      }
    }
  }
  const declared = ['guide', 'act', 'answer'].includes(raw.mode) ? raw.mode : null;
  out.mode = declared || (out.actions.length ? 'act' : out.target ? 'guide' : 'answer');
  if (out.mode === 'act' && !out.actions.length) out.mode = out.target ? 'guide' : 'answer';
  return out;
}

/* ───────────────────────── model tiering ───────────────────────── */

const EXCLUDE = /(embed|aqa|imagen|veo|tts|audio|live|image|robotics|computer-use|gemma|learnlm|vision|deep-research|customtools)/i;
const tierOf = (n) => (/flash-lite|-lite/.test(n) ? 'lite' : /flash/.test(n) ? 'flash' : /pro/.test(n) ? 'pro' : null);
const versionOf = (n) => { const m = n.match(/gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; };
const isStable = (n) => !/(preview|exp|experimental|thinking)/.test(n);

function buildTiers(names) {
  const tiers = { lite: [], flash: [], pro: [] };
  for (const raw of names) {
    const n = raw.replace(/^models\//, '');
    if (!/^gemini/.test(n) || EXCLUDE.test(n)) continue;
    const t = tierOf(n);
    if (t) tiers[t].push(n);
  }
  for (const t of Object.keys(tiers)) {
    tiers[t].sort((a, b) => (isStable(b) - isStable(a)) || (versionOf(b) - versionOf(a)) || a.localeCompare(b));
  }
  return tiers;
}

/* ───────────────────────── usage guard ───────────────────────── */

class UsageGuard {
  constructor(file, limits) {
    this.file = file; this.limits = limits;
    this.reqs = new Map(); this.toks = new Map(); this.cool = new Map(); this.strikes = new Map();
    this.day = this._day(); this.counts = {}; this._timer = null;
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j.day === this.day) this.counts = j.counts || {}; } catch { /* first run */ }
  }
  _day() { return new Date(Date.now() - 8 * 3600e3).toISOString().slice(0, 10); } // ~Pacific day
  _roll() { const d = this._day(); if (d !== this.day) { this.day = d; this.counts = {}; } }
  _save() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      try { fs.writeFileSync(this.file, JSON.stringify({ day: this.day, counts: this.counts })); } catch { /* ignore */ }
    }, 1000);
    if (this._timer.unref) this._timer.unref();
  }
  msToReset() {
    const n = new Date();
    const r = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), 8, 0, 0));
    if (r <= n) r.setUTCDate(r.getUTCDate() + 1);
    return r - n;
  }
  lim(model, tier) {
    const l = this.limits[model] || this.limits[tier] || DEFAULT_LIMITS.flash;
    return { rpm: Math.max(1, Math.floor(l.rpm * SAFETY)), tpm: Math.floor(l.tpm * SAFETY), rpd: Math.max(1, Math.floor(l.rpd * SAFETY)) };
  }
  check(model, tier, est) {
    this._roll();
    const now = Date.now(); const L = this.lim(model, tier);
    const cr = (this.cool.get(model) || 0) - now;
    if (cr > 0) return { ok: false, waitMs: cr, reason: 'cooldown' };
    if ((this.counts[model] || 0) >= L.rpd) return { ok: false, waitMs: this.msToReset(), reason: 'rpd' };
    const rq = (this.reqs.get(model) || []).filter((t) => now - t < 60000); this.reqs.set(model, rq);
    if (rq.length >= L.rpm) return { ok: false, waitMs: rq[0] + 60000 - now + 50, reason: 'rpm' };
    const tk = (this.toks.get(model) || []).filter((e) => now - e.t < 60000); this.toks.set(model, tk);
    const used = tk.reduce((s, e) => s + e.n, 0);
    if (tk.length && used + est > L.tpm) return { ok: false, waitMs: tk[0].t + 60000 - now + 50, reason: 'tpm' };
    return { ok: true, waitMs: 0 };
  }
  reserve(model, est) {
    const now = Date.now();
    if (!this.reqs.has(model)) this.reqs.set(model, []);
    if (!this.toks.has(model)) this.toks.set(model, []);
    this.reqs.get(model).push(now);
    const e = { t: now, n: est }; this.toks.get(model).push(e);
    this.counts[model] = (this.counts[model] || 0) + 1; this._save();
    return e;
  }
  cooldown(model, ms) { this.cool.set(model, Date.now() + ms); }
  strike(model) { const n = (this.strikes.get(model) || 0) + 1; this.strikes.set(model, n); return n; }
  clearStrikes(model) { this.strikes.delete(model); }
}

function toApiError(status, data) {
  const e = (data && data.error) || {};
  const details = Array.isArray(e.details) ? e.details : [];
  let retryDelayMs = 0; let daily = false;
  for (const d of details) {
    if (typeof d.retryDelay === 'string') { const m = d.retryDelay.match(/(\d+(?:\.\d+)?)s/); if (m) retryDelayMs = Math.ceil(parseFloat(m[1]) * 1000); }
    if (Array.isArray(d.violations)) for (const v of d.violations) if (/PerDay/i.test(`${v.quotaId || ''}${v.quotaMetric || ''}`)) daily = true;
  }
  return new ApiError(e.message || `HTTP ${status}`, status, { retryDelayMs, daily });
}

/* ───────────────────────── router ───────────────────────── */

class GeminiRouter extends EventEmitter {
  constructor({ userDataDir, apiKey }) {
    super();
    this.dir = userDataDir; this.apiKey = apiKey || '';
    this.tiers = buildTiers(FALLBACK_MODELS); this.source = 'fallback';
    this.dead = new Set(); this.controllers = new Set();
    let limits = {};
    try { limits = JSON.parse(fs.readFileSync(path.join(this.dir, 'limits.json'), 'utf8')); } catch { /* defaults */ }
    this.guard = new UsageGuard(path.join(this.dir, 'usage.json'), { ...DEFAULT_LIMITS, ...limits });
  }

  async init() {
    const cacheFile = path.join(this.dir, 'gemini-models.json');
    let cache = null;
    try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* none */ }
    if (cache && Array.isArray(cache.models) && cache.models.length) {
      this.tiers = buildTiers(cache.models); this.source = 'cache';
    }
    const fresh = cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS;
    if (!fresh && this.apiKey) {
      try {
        const models = await this.refreshModels();
        fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: Date.now(), models }));
      } catch (err) { this.emit('event', { type: 'discovery-failed', message: err.message }); }
    }
    this.emit('event', { type: 'models-ready', tiers: this.tiers, source: this.source });
  }

  /** models.list -> names that support generateContent; rebuilds tiers. */
  async refreshModels() {
    const names = []; let pageToken = '';
    for (let i = 0; i < 5; i++) {
      const url = `${API_BASE}/models?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const res = await fetch(url, { headers: { 'x-goog-api-key': this.apiKey }, signal: AbortSignal.timeout(8000) });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw toApiError(res.status, data);
      for (const m of data.models || []) {
        if ((m.supportedGenerationMethods || []).includes('generateContent')) names.push(m.name);
      }
      pageToken = data.nextPageToken || '';
      if (!pageToken) break;
    }
    if (!names.length) throw new ApiError('models.list returned no generateContent models', 0);
    const tiers = buildTiers(names);
    if (tiers.lite.length + tiers.flash.length + tiers.pro.length === 0) throw new ApiError('No Gemini text models on this key', 0);
    this.tiers = tiers; this.source = 'models.list';
    return names;
  }

  setApiKey(k) { this.apiKey = k || ''; }
  abort() { for (const c of this.controllers) c.abort(); this.controllers.clear(); }

  _order(kind, complex) {
    if (kind === 'vision') return complex ? ['pro', 'flash', 'lite'] : ['flash', 'lite', 'pro'];
    return complex ? ['flash', 'pro', 'lite'] : ['lite', 'flash', 'pro'];
  }
  _candidates(order) {
    const out = [];
    for (const tier of order) for (const name of this.tiers[tier].slice(0, 2)) if (!this.dead.has(name)) out.push({ name, tier });
    return out;
  }

  async generate(opts) {
    if (!this.apiKey) throw new ApiError('No Gemini API key. Set GEMINI_API_KEY.', 401, { fatal: true });
    const kind = opts.kind === 'vision' ? 'vision' : 'text';
    const order = this._order(kind, !!opts.complex);
    const est = Math.ceil(((opts.system || SYSTEM_PROMPT).length + (opts.prompt || '').length) / 4) + (opts.imageBase64 ? IMAGE_TOKENS : 0) + 300;
    const ctl = new AbortController(); this.controllers.add(ctl);
    // Hard ceiling: vision must finish fast or fail visibly (the orb must never sit in "thinking").
    const timeoutMs = Math.min(60000, Math.max(3000, Number(opts.timeoutMs) || (kind === 'vision' ? 15000 : 30000)));
    const deadline = Date.now() + timeoutMs;
    const transient = new Map(); let lastErr = null;
    try {
      for (let round = 0; round < 8; round++) {
        const cands = this._candidates(order);
        if (!cands.length) throw new ApiError('No usable Gemini models for this key', 0);
        let chosen = null; let minWait = Infinity;
        for (const c of cands) {
          const chk = this.guard.check(c.name, c.tier, est);
          if (chk.ok) { chosen = c; break; }
          minWait = Math.min(minWait, chk.waitMs);
        }
        if (!chosen) {
          if (minWait > 8000 || Date.now() + minWait > deadline) {
            this.emit('event', { type: 'rate-limit', model: null, cooldownMs: minWait, exhausted: true });
            throw new RateLimitedError(minWait);
          }
          this.emit('event', { type: 'waiting', ms: minWait });
          await sleep(minWait + jitter(250), ctl.signal);
          continue;
        }
        const slot = this.guard.reserve(chosen.name, est);
        try {
          this.emit('event', { type: 'model', model: chosen.name, tier: chosen.tier });
          const out = await this._call(chosen, opts, ctl, deadline);
          if (out.tokens) slot.n = out.tokens;
          this.guard.clearStrikes(chosen.name);
          return { ...out, model: chosen.name, tier: chosen.tier, parsed: normalizeResult(parseModelJson(out.text)) };
        } catch (err) {
          if (err.name === 'AbortError' || ctl.signal.aborted) throw new AbortedError();
          if (err.name === 'TimeoutError' || err.timeout) {
            throw new ApiError(`Gemini did not answer within ${Math.round(timeoutMs / 1000)}s`, 0, { timeout: true });
          }
          lastErr = err;
          if (err.status === 429) {
            const strikes = this.guard.strike(chosen.name);
            let ms = err.daily ? this.guard.msToReset() : Math.max(err.retryDelayMs || 0, Math.min(60000, 2000 * 2 ** (strikes - 1)));
            ms += jitter(1000);
            this.guard.cooldown(chosen.name, ms);
            const next = this._candidates(order).find((c) => c.name !== chosen.name && this.guard.check(c.name, c.tier, est).ok);
            this.emit('event', { type: 'rate-limit', model: chosen.name, cooldownMs: ms, next: next ? next.name : null });
            continue;
          }
          if (err.status === 401 || err.status === 403 || (err.status === 400 && /api key/i.test(err.message))) {
            err.fatal = true; throw err;
          }
          if (err.status === 404 || (err.status === 400 && /(not found|not supported|unsupported|modalit|image)/i.test(err.message))) {
            this.dead.add(chosen.name); continue;
          }
          if (err.status >= 500 || err.transient) {
            const n = (transient.get(chosen.name) || 0) + 1; transient.set(chosen.name, n);
            if (n >= 2) this.guard.cooldown(chosen.name, 15000);
            else await sleep(Math.min(8000, 600 * 2 ** (n - 1)) + jitter(400), ctl.signal);
            continue;
          }
          throw err;
        }
      }
      throw lastErr || new ApiError('Gemini request failed', 0);
    } finally {
      this.controllers.delete(ctl);
    }
  }

  async _call(m, opts, ctl, deadline) {
    const parts = [];
    if (opts.imageBase64) parts.push({ inlineData: { mimeType: 'image/jpeg', data: opts.imageBase64 } });
    parts.push({ text: opts.prompt });
    const vision = opts.kind === 'vision';
    // Flash-class models answer vision fastest with thinking turned off; pro rejects a 0 budget.
    const thinking = vision && m.tier !== 'pro';
    const build = (withThinking) => ({
      systemInstruction: { parts: [{ text: opts.system || SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts }],
      generationConfig: withThinking
        ? { temperature: 0.3, responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } }
        : { temperature: 0.3, responseMimeType: 'application/json' },
    });
    const remaining = Math.max(1500, Math.min(15000, (deadline || Date.now() + 15000) - Date.now()));

    const post = async (body) => {
      const timeoutSignal = AbortSignal.timeout(remaining);
      const signal = AbortSignal.any ? AbortSignal.any([ctl.signal, timeoutSignal]) : timeoutSignal;
      try {
        return await fetch(`${API_BASE}/models/${m.name}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
          body: JSON.stringify(body),
          signal,
        });
      } catch (e) {
        if (ctl.signal.aborted) throw new AbortedError();
        if (timeoutSignal.aborted || e.name === 'TimeoutError' || e.name === 'AbortError') {
          throw new ApiError('The vision request timed out', 0, { timeout: true });
        }
        throw new ApiError(`Network error: ${e.message}`, 0, { transient: true });
      }
    };

    let res = await post(build(thinking));
    let data = await res.json().catch(() => null);
    if (!res.ok && res.status === 400 && thinking && /thinking/i.test(JSON.stringify(data || ''))) {
      res = await post(build(false)); // model predates thinkingConfig
      data = await res.json().catch(() => null);
    }
    if (!res.ok) throw toApiError(res.status, data);
    const cand = data && data.candidates && data.candidates[0];
    const text = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts.map((p) => p.text || '').join('') : '';
    if (!text) {
      const why = (data && data.promptFeedback && data.promptFeedback.blockReason) || (cand && cand.finishReason) || 'empty response';
      throw new ApiError(`Gemini returned no text (${why})`, 0, { transient: !data || !data.promptFeedback });
    }
    return { text, tokens: data.usageMetadata && data.usageMetadata.totalTokenCount };
  }

  getStatus() { return { source: this.source, tiers: this.tiers, dead: [...this.dead], counts: this.guard.counts }; }
}

module.exports = {
  GeminiRouter, AbortedError, RateLimitedError, ApiError,
  parseLocalIntent, parseCombo, isVisionQuery, isComplexQuery,
  SYSTEM_PROMPT, buildPrompt, buildTiers, normalizeResult, parseModelJson, boxOrNull,
};
