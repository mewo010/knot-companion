'use strict';
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, globalShortcut, ipcMain, screen, desktopCapturer } = require('electron');
const {
  GeminiRouter, parseLocalIntent, isVisionQuery, isComplexQuery, SYSTEM_PROMPT, buildPrompt,
} = require('./gemini-router');
const { createPcActions } = require('./pc-actions');

if (!app.requestSingleInstanceLock()) app.quit();

const DEV = process.argv.includes('--dev');
const DEFAULT_POINT_QUESTION = 'What is this? Explain what I am pointing at and what I can do with it.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let overlay = null; let overlayDisplay = null; let router = null; let pc = null;
let state = 'idle'; let handsOn = true; let barOpen = false; let pendingPoint = null;
let promptGen = 0; let busy = false; let lastDisplay = null;
let guideTimer = null; let rlTimer = null;
const pendingConfirms = new Map(); let confirmSeq = 0;

/* ───────────────────────── config ───────────────────────── */

/** Packaged builds cannot write next to main.js (asar), so userData/.env wins; dev keeps cwd/__dirname. */
function envFiles() {
  const list = [];
  try { list.push(path.join(app.getPath('userData'), '.env')); } catch { /* before ready */ }
  list.push(path.join(process.cwd(), '.env'), path.join(__dirname, '.env'));
  return [...new Set(list)];
}

function loadEnvFile() {
  for (const file of envFiles()) {
    try {
      const txt = fs.readFileSync(file, 'utf8');
      for (const line of txt.split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
        if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    } catch { /* no .env here */ }
  }
}

/** Undoes the wrapping people pick up when copying a key: quotes, spaces, "GEMINI_API_KEY=", "Bearer". */
function cleanApiKey(raw) {
  return String(raw || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, '')
    .replace(/^[\s"'`]+|[\s"'`]+$/g, '')
    .replace(/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|API_KEY|KEY)[=:]/i, '')
    .replace(/^Bearer/i, '')
    .replace(/["'`]/g, '');
}

/** Saves a key typed in the UI so the packaged .exe works without a hand-made .env. */
function saveApiKey(raw) {
  const key = cleanApiKey(raw);
  // Shape only: classic AIza... keys and the newer AQ.Ab8RN... keys both pass.
  // Gemini itself says whether the key is valid; rejecting it here would only guess wrong.
  if (!key) throw new Error('Paste your Gemini API key first.');
  if (key.length < 20) throw new Error(`That key is too short (${key.length} characters). Copy the whole key from aistudio.google.com/apikey.`);
  if (!/^[\x21-\x7e]+$/.test(key)) throw new Error('That key has spaces or unusual characters. Copy it again from aistudio.google.com/apikey.');
  const file = path.join(app.getPath('userData'), '.env');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `GEMINI_API_KEY=${key}\n`, 'utf8');
  process.env.GEMINI_API_KEY = key;
  if (router) { router.setApiKey(key); router.init().catch(() => {}); }
  return true;
}

/* ───────────────────────── overlay window ───────────────────────── */

const send = (ch, payload) => { if (overlay && !overlay.isDestroyed()) overlay.webContents.send(ch, payload); };

function createOverlay(display) {
  const b = display.bounds;
  overlay = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height,
    transparent: true, frame: false, alwaysOnTop: true, skipTaskbar: true, resizable: false, movable: false,
    hasShadow: false, fullscreenable: false, focusable: false, show: false, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  overlayDisplay = display;
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setIgnoreMouseEvents(true, { forward: true }); // click-through on every transparent pixel
  // No setContentProtection: on Windows it can black-frame the grab of a transparent window.
  // captureDisplay() hides the overlay with setOpacity(0) for a few frames instead.
  overlay.loadFile('index.html');
  overlay.once('ready-to-show', () => { fitOverlay(display); overlay.showInactive(); });
  overlay.webContents.on('did-finish-load', () => {
    send('hands', handsOn);
    send('key-status', { hasKey: !!process.env.GEMINI_API_KEY });
    if (!process.env.GEMINI_API_KEY) {
      send('card', { text: 'No Gemini key yet. Local commands still work; paste a key in the bar (key button) for AI answers.', ttl: 12000 });
    }
  });
  if (DEV) overlay.webContents.openDevTools({ mode: 'detach' });
}

function fitOverlay(display) {
  overlayDisplay = display;
  const b = display.bounds;
  const rect = { x: b.x, y: b.y, width: b.width, height: b.height };
  overlay.setBounds(rect); overlay.setBounds(rect); // twice: first call can use the previous monitor's scale factor
  send('display', { width: b.width, height: b.height, scaleFactor: display.scaleFactor });
}
function ensureOverlayOn(display) { if (!overlayDisplay || display.id !== overlayDisplay.id) fitOverlay(display); }
function currentDisplay() { return lastDisplay || overlayDisplay || screen.getPrimaryDisplay(); }

/* ───────────────────────── ui helpers ───────────────────────── */

function setState(s) { state = s; send('state', s); }
function showCard(text, opts = {}) { send('card', { text, anchor: opts.anchor || null, ttl: opts.ttl || 0 }); }
function showStatus(text) { send('status', text); }

function openBar(anchor) {
  barOpen = true;
  overlay.setFocusable(true); overlay.focus();
  if (state === 'idle') setState('listening');
  send('bar:open', { anchor: anchor || null });
}
function closeBar() {
  if (!barOpen) return;
  barOpen = false; pendingPoint = null;
  send('bar:close');
  overlay.setFocusable(false); // hands keyboard focus back to the previous app on Windows
  if (state === 'listening') setState('idle');
}

function requestConfirm(summary, reason) {
  return new Promise((resolve) => {
    const id = ++confirmSeq;
    const finish = (ok) => { clearTimeout(timer); pendingConfirms.delete(id); send('confirm:hide', { id }); resolve(ok); };
    const timer = setTimeout(() => finish(false), 20000);
    pendingConfirms.set(id, finish);
    send('confirm:show', { id, summary, reason });
  });
}

function setHands(on) {
  handsOn = !!on;
  send('hands', handsOn);
  if (!handsOn && state === 'acting') abortAll();
}

function abortAll() {
  promptGen++; busy = false;
  if (router) router.abort();
  if (pc) pc.abort();
  for (const f of [...pendingConfirms.values()]) f(false);
  clearTimeout(guideTimer); clearTimeout(rlTimer);
  send('clear-guide', { now: true }); send('card:hide');
  setState(barOpen ? 'listening' : 'idle');
}

/* ───────────────────────── screen capture ───────────────────────── */

async function captureDisplay(display) {
  // Windows black-frames a transparent always-on-top window in desktopCapturer grabs.
  // Hiding it with opacity 0 for a couple of frames is reliable and keeps the orb out of the shot.
  overlay.setOpacity(0);
  await sleep(50);
  let image = null;
  try {
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.round(display.size.width * display.scaleFactor),
        height: Math.round(display.size.height * display.scaleFactor),
      },
    });
    const src = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
    if (!src || src.thumbnail.isEmpty()) throw new Error('Screen capture returned an empty frame');
    image = src.thumbnail;
    if (image.getSize().width > 1280) image = image.resize({ width: 1280, quality: 'good' });
  } finally {
    overlay.setOpacity(1);       // restored immediately, even when the grab throws
    overlay.setIgnoreMouseEvents(true, { forward: true });
  }
  if (!image) throw new Error('Screen capture failed');
  const size = image.getSize();
  return { base64: image.toJPEG(75).toString('base64'), width: size.width, height: size.height };
}

/* ───────────────────────── prompt flow ───────────────────────── */

function wireRouterEvents() {
  router.on('event', (e) => {
    if (e.type === 'rate-limit') {
      setState('rate_limited');
      showStatus(e.exhausted
        ? `All models cooling down (~${Math.ceil(e.cooldownMs / 1000)}s)`
        : `Rate limited on ${e.model}. ${e.next ? `Switching to ${e.next}` : 'Cooling down'}`);
      clearTimeout(rlTimer);
      rlTimer = setTimeout(() => { if (state === 'rate_limited') setState(busy ? 'thinking' : 'idle'); }, Math.min(e.cooldownMs || 3000, 6000));
    } else if (e.type === 'models-ready' && DEV) {
      console.log('[router] models', e.source, JSON.stringify(e.tiers));
    }
  });
}

async function runLocal(intent, stale) {
  try {
    if (intent.type === 'open') await pc.openTarget(intent.target);
    else if (intent.type === 'type') await pc.typeText(intent.text, intent.enter);
    else if (intent.type === 'hotkey') await pc.pressHotkey(intent.keys, { repeat: intent.repeat });
    if (!stale()) showStatus(intent.summary);
  } catch (err) { reportError(err, stale); }
}

function reportError(err, stale) {
  if (err.name === 'AbortError') return;
  if (stale && stale()) return;
  if (err.name === 'DeniedError') { showStatus(err.message === 'Hands is off' ? 'Hands is off. Skipped.' : 'Skipped.'); return; }
  if (err.name === 'RateLimitedError') {
    setState('rate_limited');
    showCard(`${err.message}. Try again shortly.`);
    clearTimeout(rlTimer);
    rlTimer = setTimeout(() => { if (state === 'rate_limited') setState('idle'); }, Math.min(err.retryAfterMs || 3000, 6000));
    return;
  }
  if (err.fatal || err.status === 401 || err.status === 403) { showCard(`Gemini rejected the API key (${err.status || 'auth'}). Set a working key from the key button.`, { ttl: 10000 }); return; }
  if (err.timeout) { showCard('The screen request timed out. Nothing was clicked. Try again.', { ttl: 9000 }); return; }
  showCard(`Something went wrong: ${err.message}`, { ttl: 9000 });
}

async function runActions(actions, display, stale) {
  for (const a of actions.slice(0, 6)) {
    if (stale()) return;
    try {
      if (a.type === 'open') await pc.openTarget(a.target);
      else if (a.type === 'type') await pc.typeText(a.text, a.enter);
      else if (a.type === 'hotkey') await pc.pressHotkey(a.keys);
      else if (a.type === 'click') await pc.clickAt(a.x, a.y, { label: a.label, double: a.double, display });
    } catch (err) { reportError(err, stale); return; }
    await sleep(350);
  }
}

async function runPrompt(rawText) {
  const text = String(rawText || '').trim();
  const point = pendingPoint; pendingPoint = null;
  if (!text && !point) return { ok: false };
  const gen = ++promptGen; const stale = () => gen !== promptGen;
  busy = true;
  closeBar(); send('card:hide'); send('clear-guide', { now: true });
  clearTimeout(guideTimer);
  setState('thinking');

  try {
    // 1) zero-API local fast path
    if (!point) {
      const intent = parseLocalIntent(text);
      if (intent) { await runLocal(intent, stale); return { ok: true, path: 'local' }; }
    }

    // 2) Gemini: text path or screenshot path
    const vision = !!point || isVisionQuery(text);
    const display = point ? point.display : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    ensureOverlayOn(display); lastDisplay = display;
    let image = null;
    if (vision) {
      await sleep(120);
      if (stale()) return { ok: false };
      image = (await captureDisplay(display)).base64;
    }
    if (stale()) return { ok: false };

    let norm = null;
    if (point) {
      const b = display.bounds;
      norm = { x: ((point.dip.x - b.x) / b.width) * 1000, y: ((point.dip.y - b.y) / b.height) * 1000 };
    }
    const res = await router.generate({
      kind: vision ? 'vision' : 'text', system: SYSTEM_PROMPT, complex: isComplexQuery(text),
      prompt: buildPrompt(text || DEFAULT_POINT_QUESTION, { point: norm, vision, hands: handsOn }), imageBase64: image,
      timeoutMs: vision ? 15000 : 30000,
    });
    if (stale()) return { ok: false };
    await present(res.parsed, display, vision, stale);
    return { ok: true, path: vision ? 'vision' : 'text', model: res.model };
  } catch (err) {
    reportError(err, stale);
    return { ok: false, error: err.message };
  } finally {
    // Whatever happened (timeout, API error, abort), the orb must not stay purple and spinning.
    if (!stale()) {
      busy = false;
      if (state === 'thinking' || state === 'acting') setState('idle');
    } else if (state === 'thinking') {
      setState('idle');
    }
  }
}

async function present(parsed, display, vision, stale) {
  let target = vision && parsed.target ? parsed.target : null;
  let note = '';
  if (!target && parsed.actions.length) {
    const click = parsed.actions.find((a) => a.type === 'click');
    if (click) target = { box_2d: [click.y - 18, click.x - 18, click.y + 18, click.x + 18], label: click.label };
  }
  if (parsed.actions.length && !handsOn) note = ' (Hands is off. Turn it on with Ctrl+Alt+H to let me do this.)';

  let anchor = null;
  if (target && target.box_2d) {
    const g = pc.guideTarget(target.box_2d, target.label, { display });
    anchor = { x: g.box.x + g.box.w / 2, y: g.box.y + g.box.h };
    setState('guiding');
    clearTimeout(guideTimer);
    guideTimer = setTimeout(() => { if (state === 'guiding') setState('idle'); }, 13000);
  }
  const text = parsed.reply || parsed.answer || (target ? target.label : 'Done.');
  showCard(text + note, { anchor });
  if (handsOn && parsed.actions.length) await runActions(parsed.actions, display, stale);
}

/* ───────────────────────── hotkeys ───────────────────────── */

const throttled = (fn, ms) => { let last = 0; return (...a) => { const n = Date.now(); if (n - last < ms) return; last = n; fn(...a); }; };

const onPointHotkey = throttled(() => {
  const cur = screen.getCursorScreenPoint();
  const disp = screen.getDisplayNearestPoint(cur);
  ensureOverlayOn(disp);
  pendingPoint = { display: disp, dip: cur };
  const lx = cur.x - disp.bounds.x; const ly = cur.y - disp.bounds.y;
  send('guide', { box: { x: lx - 18, y: ly - 18, w: 36, h: 36 }, label: '', mode: 'ring', sticky: true });
  openBar({ x: lx, y: ly });
}, 600);

const onToggleBar = throttled(() => {
  if (barOpen) { closeBar(); return; }
  pendingPoint = null;
  ensureOverlayOn(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()));
  openBar(null);
}, 300);

function registerShortcuts() {
  const table = [
    ['Control+Shift+T', onPointHotkey],
    ['Control+Shift+Space', onToggleBar],
    ['Control+Alt+X', abortAll],
    ['Control+Alt+H', () => setHands(!handsOn)],
    ['Control+Alt+Q', () => app.quit()],
  ];
  for (const [acc, fn] of table) {
    if (!globalShortcut.register(acc, fn)) console.warn(`[shortcut] could not register ${acc} (already in use?)`);
  }
}

/* ───────────────────────── IPC ───────────────────────── */

function trusted(e) { return overlay && e.sender === overlay.webContents; }
const safe = (fn) => async (e, ...args) => {
  if (!trusted(e)) return { ok: false, error: 'untrusted sender' };
  try { return { ok: true, result: await fn(...args) }; } catch (err) { return { ok: false, error: err.message, name: err.name }; }
};

function registerIpc() {
  ipcMain.on('ui:set-interactive', (e, on) => { if (trusted(e)) overlay.setIgnoreMouseEvents(!on, { forward: true }); });
  ipcMain.on('ui:bar', (e, open) => {
    if (!trusted(e)) return;
    if (open) { barOpen = true; overlay.setFocusable(true); overlay.focus(); if (state === 'idle') setState('listening'); }
    else {
      const hadPoint = !!pendingPoint;
      closeBar();
      if (hadPoint) send('clear-guide', { now: true });
    }
  });
  ipcMain.handle('ui:submit', (e, text) => (trusted(e) ? runPrompt(text) : { ok: false }));
  ipcMain.on('ui:hands', (e, on) => { if (trusted(e)) setHands(on); });
  ipcMain.on('ui:confirm', (e, { id, ok }) => { if (trusted(e)) { const f = pendingConfirms.get(id); if (f) f(!!ok); } });
  ipcMain.on('ui:abort', (e) => { if (trusted(e)) abortAll(); });
  ipcMain.on('ui:quit', (e) => { if (trusted(e)) app.quit(); });
  ipcMain.handle('ui:ready', (e) => (trusted(e) ? { handsOn, hasKey: !!process.env.GEMINI_API_KEY, platform: process.platform } : null));
  ipcMain.handle('ui:set-key', (e, key) => {
    if (!trusted(e)) return { ok: false, error: 'untrusted sender' };
    try {
      saveApiKey(key);
      send('key-status', { hasKey: true });
      showStatus('Key saved. Gemini is ready.');
      return { ok: true };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  ipcMain.handle('pc:guideTarget', safe((box, label) => pc.guideTarget(box, String(label || '')).box));
  ipcMain.handle('pc:openTarget', safe((t) => pc.openTarget(String(t))));
  ipcMain.handle('pc:typeText', safe((t, enter) => pc.typeText(String(t), !!enter)));
  ipcMain.handle('pc:pressHotkey', safe((k) => pc.pressHotkey(k)));
  ipcMain.handle('pc:clickAt', safe((x, y, o) => pc.clickAt(Number(x), Number(y), { label: o && o.label, button: o && o.button, double: !!(o && o.double) })));
}

/* ───────────────────────── lifecycle ───────────────────────── */

app.whenReady().then(() => {
  loadEnvFile();
  router = new GeminiRouter({ userDataDir: app.getPath('userData'), apiKey: process.env.GEMINI_API_KEY });
  wireRouterEvents();
  pc = createPcActions({
    getHands: () => handsOn, setHands, requestConfirm, setState,
    sendOverlay: send, getDisplay: currentDisplay, ensureOverlayOn, onAbort: abortAll,
  });
  registerIpc();
  createOverlay(screen.getPrimaryDisplay());
  registerShortcuts();
  pc.warm();
  router.init().catch((err) => console.warn('[router] init failed:', err.message));

  const refit = () => {
    if (!overlay) return;
    const fresh = screen.getAllDisplays().find((d) => overlayDisplay && d.id === overlayDisplay.id) || screen.getPrimaryDisplay();
    fitOverlay(fresh);
  };
  screen.on('display-metrics-changed', refit);
  screen.on('display-added', refit);
  screen.on('display-removed', refit);
});

app.on('second-instance', () => { if (overlay) onToggleBar(); });
app.on('will-quit', () => { globalShortcut.unregisterAll(); if (pc) pc.shutdown(); });
app.on('window-all-closed', () => app.quit());
