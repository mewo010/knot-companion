'use strict';
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, globalShortcut, ipcMain, screen, desktopCapturer, Tray, Menu, nativeImage } = require('electron');
const {
  GeminiRouter, parseLocalIntent, isVisionQuery, isComplexQuery, SYSTEM_PROMPT, buildPrompt,
} = require('./gemini-router');
const { createPcActions } = require('./pc-actions');
const barState = require('./bar-state');

if (!app.requestSingleInstanceLock()) app.quit();

const DEV = process.argv.includes('--dev');
const DEFAULT_POINT_QUESTION = 'What is this? Explain what I am pointing at and what I can do with it.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let overlay = null; let overlayDisplay = null; let router = null; let pc = null;
let state = 'idle'; let handsOn = true; let barOpen = false; let pendingPoint = null;
let promptGen = 0; let busy = false; let lastDisplay = null;
let guideTimer = null; let rlTimer = null;
const pendingConfirms = new Map(); let confirmSeq = 0;
let tray = null; let orbHidden = false; let isQuitting = false;

// 32x32 orb drawn as a PNG at build time: the tray never depends on an external .ico that may be missing.
const TRAY_ICON_PNG = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADIklEQVR42s2X204TYRDHufGOp/ANuOsdT+Klb8CFpSBoQQQElGPpAaHIURBEwVMMYDQeYmK45RGIApVyaOnumN/s99VdbGIxMd2LSb7OzDf//xx2ult3Y1TqLin10TG5Gk24DdGEGzHSgA7bZeNVD5pwI83j7rVY0o3FUs5gS8rJtqSdRZWUk0WHDR98qyXzN4cr0YTbGEu6TQqYcT63TpT2bj4sSSXBho8SSrpN3CXGPxGgpM3j7nWCtWacXQDaJkvSPnUu7dlzuTUdFHTY8FEyGWeXu8Qw7ameAD2lnC1pZ7sMDOijotyeKUp8tijxuUJQZj0bPvhaIsQgFjGrImDA460ZZ4cAZWAD2jFfkM7FM5U7jz2xv7Hhg68lYqqxQ8xKJP4oO2wV3GStGc8VpHOhoGBdS2fStXwqd58EBR02JbRgiMwYEpNlErGL7QgMnPbclN2Cd8x5GRMcoO7VE+l5eiI9ayfSa4QzOmxKZslUxE/CtAMM/2D6S9/I0FQEXz6V7pVTBel9diz3nh9L3/qx9G3kPVn3dNiUyIpXkYokUk7WPB0BAvU8Nkwuw0P/4n7wVS9TQPo38jLwMi8Dr47k/mtPOKPDpkTWvGpYEsQiZpvXil2w7J6w2UcC2c8WtY+UkmwISJb9L/IK+ODNkQy+/RkQdNjwwVdJrJh2LHiDeaEKkTIBthcLxJ89w0Q/KalmbsABG9rMyfBWTka2PeGMDpslwR3uEoNY/iqABaYlUK+TP1HaY5Fo7+dN9qtezymtBR/ezMnIu0MZfX8oYx8OVDijG/aT2MjrXW3FkveI6ixMnevGBBNs79FLOYO2/CwU23ubPf2lxEMGHNDxjweS/LSvwhkdNnzw5Y6tQnkWfG0AE2xdPLb/rFQ7fFp+03uGTLPfymm2AKa+7Ev66w8Vzuiw4YMvd7hLDGKVh3E6MAcN3gCmnUU/Adt/HT5f+ek3mZI1wBPfvqtwRqdV2P7dBu72rl2Yg+nyTlgEOxQEatyCWg9hzR/DMCyi2q/imv8ZheHvuPYvJGF4Jav9S2koXstD8WESik+zsHyc/vfP81981z8irgNRBwAAAABJRU5ErkJggg==';

const DEFAULT_SETTINGS = { toggleShortcut: 'CommandOrControl+Shift+Space' };
let settings = { ...DEFAULT_SETTINGS };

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

/* ───────────────────────── settings (userData/settings.json) ───────────────────────── */

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    const j = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    if (j && typeof j.toggleShortcut === 'string' && j.toggleShortcut.trim()) settings.toggleShortcut = j.toggleShortcut.trim();
  } catch { /* first run: defaults */ }
}
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  } catch (err) { console.warn('[settings] could not save:', err.message); }
}

/* ───────────────────────── bar log (userData/knot-bar.log) ───────────────────────── */

// The bar log exists in packaged builds, not only DEV, so a bar that does not show can be
// read back on the user's machine. Each write is guarded: a logging error must never stop
// the hotkey. The file keeps the last 200 lines, trimmed once when the app starts.
const BAR_LOG_LINES = 200;
let barLogStarted = false;

function barLogFile() {
  try { return path.join(app.getPath('userData'), 'knot-bar.log'); } catch { return null; }
}

function startBarLog() {
  const file = barLogFile();
  if (!file) return;
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* already there */ }
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
    if (lines.length > BAR_LOG_LINES) fs.writeFileSync(file, `${lines.slice(-BAR_LOG_LINES).join('\n')}\n`, 'utf8');
  } catch { /* first run: no file yet */ }
}

const asText = (p) => {
  if (typeof p === 'string') return p;
  try { return JSON.stringify(p); } catch { return String(p); }
};

function logBar(...parts) {
  try {
    if (!barLogStarted) { barLogStarted = true; startBarLog(); }
    const file = barLogFile();
    if (!file) return;
    const text = parts.map(asText).join(' ');
    fs.appendFileSync(file, `${new Date().toISOString()} ${text}\n`, 'utf8');
    if (DEV) console.log(`[bar] ${text}`);
  } catch { /* never throw from the logger */ }
}

function logBarError(tag, err) {
  try { logBar(tag, 'THREW', String(err && err.message), String(err && err.stack)); } catch { /* never throw */ }
}

/* ───────────────────────── overlay window ───────────────────────── */

const send = (ch, payload) => {
  try {
    if (!overlay || overlay.isDestroyed()) return false;
    overlay.webContents.send(ch, payload);
    return true;
  } catch (err) { logBar(`send ${ch} failed:`, err.message); return false; }
};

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
  // The overlay must never die on Alt+F4 or an accidental close: keep the orb alive in the tray.
  overlay.on('close', (e) => {
    if (isQuitting) return;
    e.preventDefault();
    closeBar('overlay-close');
  });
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

/** True only when the bar is open and the overlay window can still show it. */
function isBarOpen() {
  return !!barOpen && !!overlay && !overlay.isDestroyed();
}

/** What the window really reports. Each read is guarded, so one bad call cannot hide the rest. */
function windowState() {
  if (!overlay || overlay.isDestroyed()) return { visible: 'no-window', focusable: 'no-window', focused: 'no-window' };
  const read = (fn) => { try { return fn(); } catch (err) { return `error:${err.message}`; } };
  return {
    visible: read(() => overlay.isVisible()),
    focusable: read(() => overlay.isFocusable()),
    focused: read(() => overlay.isFocused()),
  };
}

/** True only when the window can show the bar right now. */
function windowShowsBar() {
  const s = windowState();
  return s.visible === true;
}

/** One guarded window call: a call that fails on Windows is logged and the rest continue. */
function tryWindow(tag, fn) {
  try { return fn(); } catch (err) { logBar(`${tag} failed:`, err.message); return null; }
}

/** The pair main must agree on: the flag it holds and whether the renderer was told. */
function logBarWindow(tag, told) {
  const w = windowState();
  logBar(tag, `barOpen=${barOpen}`, `visible=${w.visible}`, `focusable=${w.focusable}`, `focused=${w.focused}`, `rendererTold=${told === undefined ? 'n/a' : told}`);
}

/**
 * The only writer of barOpen. bar-state.next() decides the next value from the reason;
 * this function applies it and sends bar:open or bar:close. Every path calls openBar,
 * closeBar or toggleBar, so no path can change the flag on its own and leave the
 * renderer behind.
 */
function setBar(reason, anchor) {
  try {
    if (!overlay || overlay.isDestroyed()) { logBar(`setBar(${reason}) ignored: no overlay`); return; }
    const want = barState.next(barOpen, reason);
    // A heal press must open even though the flag already says open: the flag is wrong.
    const forced = reason === 'hotkey-heal';
    if (!forced && want === barOpen) { logBarWindow(`setBar(${reason}) no change`, false); return; }
    const was = barOpen;
    barOpen = want;
    let told = false;
    if (want) {
      if (orbHidden) setOrbHidden(false);
      if (barState.TOGGLE_REASONS.has(reason) || forced) pendingPoint = null; // a toggle is not a point question
      tryWindow('ensureOverlayOn', () => ensureOverlayOn(screen.getDisplayNearestPoint(screen.getCursorScreenPoint())));
      // Show first: on Windows a focus() on a hidden window can leave the bar invisible.
      if (orbHidden || !windowShowsBar()) tryWindow('showInactive', () => overlay.showInactive());
      tryWindow('setAlwaysOnTop', () => overlay.setAlwaysOnTop(true, 'screen-saver'));
      tryWindow('setFocusable(true)', () => overlay.setFocusable(true));
      tryWindow('focus', () => overlay.focus()); // a window that cannot focus still shows the bar
      if (state === 'idle') setState('listening');
      told = send('bar:open', { anchor: anchor || null });
    } else {
      pendingPoint = null;
      told = send('bar:close');
      tryWindow('setIgnoreMouseEvents(true)', () => overlay.setIgnoreMouseEvents(true, { forward: true })); // the closed bar never blocks a click
      tryWindow('setFocusable(false)', () => overlay.setFocusable(false)); // hands keyboard focus back to the previous app on Windows
      if (state === 'listening') setState('idle');
    }
    logBar(`bar state ${was} -> ${barOpen} (${reason})`);
    logBarWindow(`after ${reason}`, told);
    refreshTray();
  } catch (err) { logBarError(`setBar(${reason})`, err); }
}

function openBar(anchor, reason = 'renderer-open') { setBar(reason, anchor); }
function closeBar(reason = 'renderer-close') { setBar(reason); }
function toggleBar(reason = 'hotkey') { setBar(reason); }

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
    else if (intent.type === 'play_media') await pc.playMedia(intent.platform, intent.query);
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
      else if (a.type === 'play_media') await pc.playMedia(a.platform, a.query);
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
  closeBar('submit'); send('card:hide'); send('clear-guide', { now: true });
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
  openBar({ x: lx, y: ly }, 'point');
}, 600);

// Windows repeats the global shortcut while the keys are held, and Electron cannot ask
// for MOD_NOREPEAT. One physical press must toggle once, so the first callback acts at
// once and every callback in the next 350 ms is ignored. The old wait-for-quiet timer
// re-armed on each repeat, so two callbacks 150 ms apart toggled twice and the bar opened
// and closed in a blink.
let lastToggleAt = 0;
function onToggleBar() {
  try {
    const now = Date.now();
    logBar('hotkey callback', `t=${now}`, `shortcut=${settings.toggleShortcut}`, `barOpen=${barOpen}`);
    if (!barState.allowsPress(lastToggleAt, now)) {
      logBar('hotkey ignored', `t=${now}`, `since=${now - lastToggleAt}ms`, `cooldown=${barState.COOLDOWN_MS}ms`);
      return;
    }
    lastToggleAt = now;
    // A global shortcut fires even while the overlay holds focus; log that it did.
    const reason = barState.pressReason(barOpen, windowShowsBar());
    logBar('hotkey press', `t=${now}`, `reason=${reason}`);
    setBar(reason);
  } catch (err) { logBarError('hotkey handler', err); }
}

const ownShortcuts = new Set();

function hotkeyTable() {
  return [
    ['Control+Shift+T', onPointHotkey],
    [settings.toggleShortcut, onToggleBar],
    ['Control+Alt+X', abortAll],
    ['Control+Alt+H', () => setHands(!handsOn)],
    ['Control+Alt+Q', quitApp],
  ];
}

/** Registers every hotkey that is not already held by this app. The toggle key is the user's. */
function registerShortcuts() {
  const stored = settings.toggleShortcut;
  let toggleOk = null;
  let toggleAfter = null;
  for (const [acc, fn] of hotkeyTable()) {
    try {
      if (globalShortcut.isRegistered(acc)) {
        ownShortcuts.add(acc);
        if (acc === stored) { toggleOk = true; toggleAfter = true; }
        logBar('shortcut already registered', acc);
        continue;
      }
      const ok = globalShortcut.register(acc, fn);
      const after = globalShortcut.isRegistered(acc);
      logBar('shortcut', acc, `register=${ok}`, `isRegistered=${after}`);
      if (acc === stored) { toggleOk = ok; toggleAfter = after; }
      if (ok) ownShortcuts.add(acc);
      else console.warn(`[shortcut] could not register ${acc} (already in use?)`);
    } catch (err) {
      if (acc === stored) { toggleOk = `error:${err.message}`; }
      logBar('shortcut failed', acc, err.message);
      console.warn(`[shortcut] ${acc}: ${err.message}`);
    }
  }
  logBar('toggle shortcut', `stored=${stored}`, `register=${toggleOk}`, `isRegistered=${toggleAfter}`);
}

/** Frees only the shortcuts this app owns, so a recording session never steals a system key. */
function unregisterOwnShortcuts() {
  lastToggleAt = 0; // a fresh registration must not inherit the old cooldown
  for (const acc of ownShortcuts) { try { globalShortcut.unregister(acc); } catch { /* gone */ } }
  ownShortcuts.clear();
}

const isAccelerator = (acc) => /^[A-Za-z0-9+]{2,60}$/.test(acc) && /[A-Za-z0-9]$/.test(acc);

/** Saves a new toggle key; a key already taken by Windows or another app is refused and the old one stays. */
function setToggleShortcut(raw) {
  const acc = String(raw || '').trim();
  if (!acc) return { ok: false, error: 'Pick a key or a key combination.' };
  if (!isAccelerator(acc)) return { ok: false, error: 'That is not a shortcut I can register.' };
  const prev = settings.toggleShortcut;
  if (acc === prev && globalShortcut.isRegistered(prev)) return { ok: true, shortcut: acc };

  unregisterOwnShortcuts();
  let ok = false;
  try { ok = globalShortcut.register(acc, onToggleBar); } catch (err) { ok = false; logBar('set shortcut failed', acc, err.message); }
  logBar('set shortcut', acc, `register=${ok}`, `isRegistered=${tryWindow('isRegistered', () => globalShortcut.isRegistered(acc))}`);
  if (ok) {
    ownShortcuts.add(acc);
    settings.toggleShortcut = acc;
    saveSettings();
    registerShortcuts(); // put the fixed hotkeys and any skipped key back
    refreshTray();
    send('settings:changed', { shortcut: acc });
    return { ok: true, shortcut: acc };
  }
  registerShortcuts(); // restores the previous toggle key and the fixed hotkeys
  return { ok: false, error: `${acc} is already used by Windows or another app. The old shortcut still works.` };
}

/* ───────────────────────── system tray ───────────────────────── */

function quitApp() { isQuitting = true; app.quit(); }

function trayImage() {
  try {
    const img = nativeImage.createFromBuffer(Buffer.from(TRAY_ICON_PNG, 'base64'));
    if (img.isEmpty()) return nativeImage.createEmpty();
    return img.resize({ width: 16, height: 16 });
  } catch { return nativeImage.createEmpty(); }
}

function refreshTray() {
  if (!tray) return;
  try {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: isBarOpen() ? 'Close Command Bar' : 'Open Command Bar', click: () => toggleBar('tray') },
      { label: orbHidden ? 'Show Orb' : 'Hide Orb', click: () => setOrbHidden(!orbHidden) },
      { label: 'Settings', click: () => openSettings() },
      { type: 'separator' },
      { label: 'Quit Knot Companion', click: () => quitApp() },
    ]));
  } catch (err) { console.warn('[tray] menu failed:', err.message); }
}

function createTray() {
  if (tray) return;
  try {
    tray = new Tray(trayImage());
    tray.setToolTip('Knot Companion');
    tray.on('click', () => toggleBar('tray'));
    refreshTray();
  } catch (err) {
    tray = null;
    console.warn('[tray] unavailable:', err.message);
  }
}

function setOrbHidden(hidden) {
  orbHidden = !!hidden;
  if (overlay && !overlay.isDestroyed()) {
    if (orbHidden) { closeBar('orb-hidden'); overlay.hide(); }
    else {
      overlay.showInactive();
      overlay.setAlwaysOnTop(true, 'screen-saver');
      overlay.setIgnoreMouseEvents(!barOpen, { forward: true });
    }
  }
  refreshTray();
}

function openSettings() {
  ensureOverlayOn(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()));
  openBar(null, 'settings');
  send('settings:open');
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
    if (open === 'toggle') { toggleBar('orb-click'); return; } // one owner decides, even for the orb
    if (open) openBar(null, 'renderer-open'); // same path as the hotkey and the tray
    else {
      const hadPoint = !!pendingPoint;
      closeBar('renderer-close');
      if (hadPoint) send('clear-guide', { now: true });
    }
  });
  ipcMain.handle('ui:submit', (e, text) => (trusted(e) ? runPrompt(text) : { ok: false }));
  ipcMain.on('ui:hands', (e, on) => { if (trusted(e)) setHands(on); });
  ipcMain.on('ui:confirm', (e, { id, ok }) => { if (trusted(e)) { const f = pendingConfirms.get(id); if (f) f(!!ok); } });
  ipcMain.on('ui:abort', (e) => { if (trusted(e)) abortAll(); });
  ipcMain.on('ui:quit', (e) => { if (trusted(e)) quitApp(); });
  ipcMain.handle('settings:get', (e) => (trusted(e)
    ? { ok: true, shortcut: settings.toggleShortcut, defaultShortcut: DEFAULT_SETTINGS.toggleShortcut, orbHidden }
    : { ok: false }));
  ipcMain.handle('settings:set-shortcut', (e, acc) => (trusted(e) ? setToggleShortcut(acc) : { ok: false, error: 'untrusted sender' }));
  ipcMain.handle('settings:reset-shortcut', (e) => (trusted(e) ? setToggleShortcut(DEFAULT_SETTINGS.toggleShortcut) : { ok: false, error: 'untrusted sender' }));
  // While the recorder listens, this app holds no global keys, so every combo reaches the renderer.
  ipcMain.on('settings:record-start', (e) => { if (trusted(e)) unregisterOwnShortcuts(); });
  ipcMain.on('settings:record-stop', (e) => { if (trusted(e)) registerShortcuts(); });
  // barOpen: a hotkey pressed before the renderer finished loading must not leave it behind.
  ipcMain.handle('ui:ready', (e) => (trusted(e) ? { handsOn, hasKey: !!process.env.GEMINI_API_KEY, platform: process.platform, barOpen } : null));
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
  loadSettings();
  logBar('app start', `version=${app.getVersion()}`, `storedShortcut=${settings.toggleShortcut}`, `log=${barLogFile()}`);
  router = new GeminiRouter({ userDataDir: app.getPath('userData'), apiKey: process.env.GEMINI_API_KEY });
  wireRouterEvents();
  pc = createPcActions({
    getHands: () => handsOn, setHands, requestConfirm, setState,
    sendOverlay: send, getDisplay: currentDisplay, ensureOverlayOn, onAbort: abortAll,
  });
  registerIpc();
  createOverlay(screen.getPrimaryDisplay());
  createTray();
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

app.on('second-instance', () => { if (overlay) toggleBar('second-instance'); });
app.on('will-quit', () => { isQuitting = true; logBar('app quit'); globalShortcut.unregisterAll(); if (pc) pc.shutdown(); if (tray) { try { tray.destroy(); } catch { /* gone */ } tray = null; } });
// Never exit when the last window closes: the tray and the orb stay alive until Quit is chosen.
// Electron fires this with no event object, so the handler only has to do nothing (no app.quit()).
app.on('window-all-closed', () => { /* stay alive in the tray */ });
