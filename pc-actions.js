'use strict';
/**
 * pc-actions.js — "Hands" + guidance geometry.
 * A single persistent, hidden PowerShell host (STA, per-monitor DPI aware) receives
 * line-delimited JSON commands, so each action costs ~10-30 ms instead of a fresh
 * powershell.exe spawn. Abort kills the host (stops typing/clicking instantly) and respawns it.
 */
const { screen, shell, globalShortcut } = require('electron');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { parseCombo } = require('./gemini-router');

class AbortError extends Error { constructor(m = 'Aborted') { super(m); this.name = 'AbortError'; } }
class DeniedError extends Error { constructor(m = 'Cancelled') { super(m); this.name = 'DeniedError'; } }

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NativeIO {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
}
'@
try { [NativeIO]::SetProcessDpiAwarenessContext([IntPtr]::new(-4)) | Out-Null } catch { try { [NativeIO]::SetProcessDPIAware() | Out-Null } catch {} }

function Dec([string]$b) { [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)) }

function EscKeys([string]$s) {
  $sb = New-Object System.Text.StringBuilder
  foreach ($ch in $s.ToCharArray()) {
    $code = [int]$ch
    if ($code -eq 13) { continue }
    elseif ($code -eq 10) { [void]$sb.Append('{ENTER}') }
    elseif ($code -eq 9) { [void]$sb.Append('{TAB}') }
    elseif ('+^%~(){}[]'.IndexOf($ch) -ge 0) { [void]$sb.Append('{' + $ch + '}') }
    else { [void]$sb.Append($ch) }
  }
  $sb.ToString()
}

function Press($keys, $repeat) {
  for ($r = 0; $r -lt $repeat; $r++) {
    foreach ($k in $keys) { $f = 0; if ($k.e) { $f = 1 }; [NativeIO]::keybd_event([byte]$k.v, 0, [uint32]$f, [UIntPtr]::Zero); Start-Sleep -Milliseconds 12 }
    $rev = @($keys); [array]::Reverse($rev)
    foreach ($k in $rev) { $f = 2; if ($k.e) { $f = 3 }; [NativeIO]::keybd_event([byte]$k.v, 0, [uint32]$f, [UIntPtr]::Zero); Start-Sleep -Milliseconds 12 }
    Start-Sleep -Milliseconds 25
  }
}

Write-Output '{"ready":true}'
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }
  $id = 0
  try {
    $c = $line | ConvertFrom-Json
    $id = $c.id
    switch ($c.op) {
      'ping' { }
      'release' { foreach ($vk in 0x10, 0x11, 0x12, 0x5B) { [NativeIO]::keybd_event([byte]$vk, 0, 2, [UIntPtr]::Zero) } }
      'move' { [NativeIO]::SetCursorPos([int]$c.x, [int]$c.y) | Out-Null }
      'click' {
        [NativeIO]::SetCursorPos([int]$c.x, [int]$c.y) | Out-Null
        Start-Sleep -Milliseconds 40
        $down = 0x0002; $up = 0x0004
        if ($c.button -eq 'right') { $down = 0x0008; $up = 0x0010 }
        $n = 1; if ($c.double) { $n = 2 }
        for ($i = 0; $i -lt $n; $i++) {
          [NativeIO]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 35
          [NativeIO]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 60
        }
      }
      'keys' {
        $n = 1; if ($c.repeat) { $n = [int]$c.repeat }
        Press @($c.keys) $n
      }
      'type' {
        $text = Dec $c.b64
        for ($i = 0; $i -lt $text.Length; $i += 12) {
          $len = [Math]::Min(12, $text.Length - $i)
          [System.Windows.Forms.SendKeys]::SendWait((EscKeys $text.Substring($i, $len)))
          Start-Sleep -Milliseconds 8
        }
      }
      'paste' {
        $text = Dec $c.b64
        $prev = $null
        try { if ([System.Windows.Forms.Clipboard]::ContainsText()) { $prev = [System.Windows.Forms.Clipboard]::GetText() } } catch {}
        [System.Windows.Forms.Clipboard]::SetText($text)
        Start-Sleep -Milliseconds 60
        Press @(@{ v = 0x11 }, @{ v = 0x56 }) 1
        Start-Sleep -Milliseconds 150
        if ($null -ne $prev) { try { [System.Windows.Forms.Clipboard]::SetText($prev) } catch {} }
      }
      'open' { Start-Process -FilePath (Dec $c.b64) }
      'focus' {
        $p = @(Get-Process -Name ([string]$c.name) -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }) | Select-Object -First 1
        if ($null -eq $p) { throw ([string]$c.name + ' window not found') }
        [void][NativeIO]::ShowWindow($p.MainWindowHandle, 9)
        [void][NativeIO]::SetForegroundWindow($p.MainWindowHandle)
        Start-Sleep -Milliseconds 200
      }
    }
    Write-Output ('{"id":' + $id + ',"ok":true}')
  } catch {
    $m = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$_.Exception.Message))
    Write-Output ('{"id":' + $id + ',"ok":false,"err":"' + $m + '"}')
  }
}
`;

/* ───────────────────────── PowerShell host ───────────────────────── */

class PsHost {
  constructor() { this.proc = null; this.buf = ''; this.pending = new Map(); this.seq = 0; this.ready = null; this._res = null; }

  start() {
    if (this.proc) return this.ready;
    const enc = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
    const proc = spawn('powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc; this.buf = '';
    this.ready = new Promise((res) => { this._res = res; });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => this._onData(d));
    proc.stderr.on('data', () => {});
    proc.stdin.on('error', () => {});
    proc.on('error', () => { if (this.proc === proc) { this.proc = null; this._failAll(new Error('Could not start powershell.exe')); } });
    proc.on('exit', () => { if (this.proc === proc) { this.proc = null; this._failAll(new Error('PowerShell helper exited')); } });
    return this.ready;
  }

  _onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.ready) { if (this._res) this._res(); continue; }
      const p = this.pending.get(m.id);
      if (!p) continue;
      this.pending.delete(m.id); clearTimeout(p.timer);
      if (m.ok) p.resolve();
      else p.reject(new Error(m.err ? Buffer.from(m.err, 'base64').toString('utf8') : 'PowerShell action failed'));
    }
  }

  async send(op, payload = {}, timeoutMs = 10000) {
    if (process.platform !== 'win32') throw new Error('PC control works on Windows only.');
    await this.start();
    return new Promise((resolve, reject) => {
      if (!this.proc) return reject(new AbortError());
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('PowerShell action timed out')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ id, op, ...payload }) + '\n');
    });
  }

  _failAll(err) { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); } this.pending.clear(); }
  kill() { const p = this.proc; this.proc = null; this._failAll(new AbortError()); if (p) { try { p.kill(); } catch { /* gone */ } } }
}

/* ───────────────────────── helpers ───────────────────────── */

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

const VK = {
  ctrl: { v: 0x11 }, shift: { v: 0x10 }, alt: { v: 0x12 }, win: { v: 0x5B, e: true },
  enter: { v: 0x0D }, esc: { v: 0x1B }, tab: { v: 0x09 }, space: { v: 0x20 }, backspace: { v: 0x08 },
  delete: { v: 0x2E, e: true }, home: { v: 0x24, e: true }, end: { v: 0x23, e: true },
  pageup: { v: 0x21, e: true }, pagedown: { v: 0x22, e: true },
  left: { v: 0x25, e: true }, up: { v: 0x26, e: true }, right: { v: 0x27, e: true }, down: { v: 0x28, e: true },
  volumeup: { v: 0xAF }, volumedown: { v: 0xAE }, mute: { v: 0xAD },
  next: { v: 0xB0 }, prev: { v: 0xB1 }, playpause: { v: 0xB3 },
};
function keyObjs(keys) {
  return keys.map((k) => {
    if (VK[k]) return VK[k];
    if (/^f\d+$/.test(k)) return { v: 0x70 + parseInt(k.slice(1), 10) - 1 };
    if (/^[a-z]$/.test(k)) return { v: k.toUpperCase().charCodeAt(0) };
    if (/^[0-9]$/.test(k)) return { v: k.charCodeAt(0) };
    throw new Error(`Unknown key: ${k}`);
  });
}

const SITES = {
  youtube: 'https://www.youtube.com', google: 'https://www.google.com', gmail: 'https://mail.google.com',
  github: 'https://github.com', reddit: 'https://www.reddit.com', twitter: 'https://x.com', x: 'https://x.com',
  facebook: 'https://www.facebook.com', instagram: 'https://www.instagram.com', netflix: 'https://www.netflix.com',
  amazon: 'https://www.amazon.com', wikipedia: 'https://www.wikipedia.org', maps: 'https://maps.google.com',
  'google maps': 'https://maps.google.com', chatgpt: 'https://chatgpt.com', linkedin: 'https://www.linkedin.com', twitch: 'https://www.twitch.tv',
};
const APPS = {
  chrome: 'chrome', 'google chrome': 'chrome', edge: 'msedge', 'microsoft edge': 'msedge', firefox: 'firefox',
  notepad: 'notepad', calculator: 'calc', calc: 'calc', paint: 'mspaint', explorer: 'explorer',
  'file explorer': 'explorer', files: 'explorer', 'task manager': 'taskmgr', settings: 'ms-settings:',
  'control panel': 'control', terminal: 'wt', cmd: 'cmd', 'command prompt': 'cmd', powershell: 'powershell',
  word: 'winword', excel: 'excel', powerpoint: 'powerpnt', outlook: 'outlook', spotify: 'spotify:',
  'vs code': 'code', vscode: 'code', 'visual studio code': 'code', 'snipping tool': 'snippingtool',
  camera: 'microsoft.windows.camera:', clock: 'ms-clock:', 'microsoft store': 'ms-windows-store:', store: 'ms-windows-store:',
};

const EXEC_EXT = /\.(exe|bat|cmd|ps1|vbs|msi|scr|reg|js|jar|com|pif)$/i;
const WEB_TLD = /\.(com|org|net|io|dev|ai|co|app|gg|tv|me|info|xyz|site|us|uk|ca|de|fr|jp|in|au|nl|se|no|es|it|br|ru|cn|edu|gov|mil|ly|so|sh|to|cc|fm|online|store|tech|pro|link|page|blog|wiki)(\/|$)/i;

const START_MENU_DIRS = () => [
  path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
];
const USER_DIRS = () => ['Desktop', 'Downloads', 'Documents']
  .map((d) => path.join(process.env.USERPROFILE || os.homedir(), d));
const slug = (s) => String(s || '')
  .toLowerCase()
  .replace(/\.(lnk|url|appref-ms)$/i, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

function walkDir(dir, out, depth = 0) {
  if (depth > 4) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkDir(full, out, depth + 1);
    else out.push(full);
  }
}

/** Windows Store / UWP apps are only listed by Get-StartApps. */
function loadStartApps() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile('powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress'],
      { windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) return resolve([]);
        try {
          const parsed = JSON.parse(String(stdout).trim());
          return resolve(Array.isArray(parsed) ? parsed : [parsed]);
        } catch { resolve([]); }
      });
  });
}

/**
 * Built once at startup so "discord", "spotify", "steam" or "my report.pdf" resolve
 * without guessing: Start Menu shortcuts, Store apps, Desktop/Downloads/Documents files.
 */
class AppIndex {
  constructor() { this.menu = new Map(); this.uwp = new Map(); this.files = new Map(); this.building = null; }

  build() {
    if (this.building) return this.building;
    this.building = (async () => {
      const shortcuts = [];
      for (const dir of START_MENU_DIRS()) walkDir(dir, shortcuts);
      for (const full of shortcuts) {
        if (!/\.(lnk|appref-ms)$/i.test(full)) continue;
        const key = slug(path.basename(full));
        if (key && !this.menu.has(key)) {
          this.menu.set(key, { kind: 'shortcut', value: full, label: path.basename(full, path.extname(full)) });
        }
      }
      for (const dir of USER_DIRS()) {
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          const key = slug(e.name);
          if (key && !this.files.has(key)) {
            this.files.set(key, { kind: e.isDirectory() ? 'path' : 'file', value: path.join(dir, e.name), label: e.name });
          }
        }
      }
      const apps = await loadStartApps();
      for (const a of apps) {
        const key = slug(a && a.Name);
        if (key && a.AppID && !this.uwp.has(key)) {
          this.uwp.set(key, { kind: 'uwp', value: String(a.AppID), label: String(a.Name) });
        }
      }
      return this;
    })().catch(() => this);
    return this.building;
  }

  lookup(raw) {
    const q = slug(raw);
    if (!q) return null;
    for (const table of [this.menu, this.uwp, this.files]) {
      if (table.has(q)) return table.get(q);
      for (const [k, v] of table) if (k.startsWith(q)) return v;
      for (const [k, v] of table) if (k.includes(q)) return v;
    }
    return null;
  }
}

function resolveOpenTarget(raw, index) {
  const t = String(raw || '').trim().replace(/^["'“”]+|["'“”]+$/g, '');
  if (!t) throw new Error('Nothing to open');
  const key = t.toLowerCase().replace(/^(?:the|my|a)\s+/, '').replace(/\s+(?:app|application|program|website|site)$/, '');
  if (/^https?:\/\//i.test(t)) return { kind: 'url', value: t, label: trunc(t, 48) };
  if (/^[a-z]:\\|^\\\\/i.test(t)) return { kind: 'path', value: t, label: trunc(t, 48) };

  // A real file or folder wins over everything that could look like a domain.
  const onDisk = [t, ...USER_DIRS().map((d) => path.join(d, t))]
    .find((p) => { try { return fs.existsSync(p); } catch { return false; } });
  if (onDisk) return { kind: 'path', value: onDisk, label: path.basename(onDisk) };

  if (SITES[key]) return { kind: 'url', value: SITES[key], label: key };
  if (!/\s/.test(t) && WEB_TLD.test(t)) return { kind: 'url', value: `https://${t}`, label: t };
  if (index) {
    const hit = index.lookup(key) || index.lookup(t);
    if (hit) return { ...hit, label: trunc(hit.label || key, 48) };
  }
  if (APPS[key]) return { kind: 'app', value: APPS[key], label: key };
  if (/^[a-z][a-z0-9+.-]+:/i.test(t)) return { kind: 'uri', value: t, label: trunc(t, 48) };
  if (!/^[\w .&'()+-]+$/.test(t)) throw new Error('That name has characters Windows cannot launch');
  return { kind: 'app', value: t, label: t };
}

/** Launches an already-resolved target. `app` names still go through the PowerShell host. */
async function launchResolved(res) {
  if (res.kind === 'url' || res.kind === 'uri') { await shell.openExternal(res.value); return; }
  if (res.kind === 'shortcut' || res.kind === 'path' || res.kind === 'file') {
    const err = await shell.openPath(res.value);
    if (err) throw new Error(err);
    return;
  }
  if (res.kind === 'uwp') {
    const child = spawn('explorer.exe', [`shell:AppsFolder\\${res.value}`], { windowsHide: true, stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    await sleep(150);
    return;
  }
  throw new Error(`Do not know how to open ${res.value}`);
}

/** Normalized 0-1000 point/box -> display-local DIP and global DIP. */
const dipFromNorm = (display, nx, ny) => {
  const b = display.bounds;
  return { x: b.x + (clamp(nx, 0, 1000) / 1000) * b.width, y: b.y + (clamp(ny, 0, 1000) / 1000) * b.height };
};
function normBox(box) {
  let x0, y0, x1, y1;
  if (Array.isArray(box) && box.length === 4) [y0, x0, y1, x1] = box.map(Number); // Gemini box_2d order
  else if (box && 'x0' in box) ({ x0, y0, x1, y1 } = box);
  else if (box && 'w' in box) { x0 = box.x; y0 = box.y; x1 = box.x + box.w; y1 = box.y + box.h; }
  else throw new Error('Invalid box');
  [x0, y0, x1, y1] = [x0, y0, x1, y1].map((n) => clamp(Number(n), 0, 1000));
  return { x0: Math.min(x0, x1), y0: Math.min(y0, y1), x1: Math.max(x0, x1), y1: Math.max(y0, y1) };
}

/**
 * Normalized 0-1000 box -> window-local DIP (what the canvas draws), global DIP (multi-monitor)
 * and physical pixels (per-monitor DPI). Gemini's screenshot is the full display, so the mapping
 * is display-relative and never cursor-relative.
 */
function normBoxToScreen(display, box) {
  const nb = normBox(box);
  const b = display.bounds;
  const local = {
    x: (nb.x0 / 1000) * b.width, y: (nb.y0 / 1000) * b.height,
    w: Math.max(8, ((nb.x1 - nb.x0) / 1000) * b.width), h: Math.max(8, ((nb.y1 - nb.y0) / 1000) * b.height),
  };
  const global = { x: b.x + local.x, y: b.y + local.y, w: local.w, h: local.h };
  let physical = null;
  try {
    const topLeft = screen.dipToScreenPoint({ x: Math.round(global.x), y: Math.round(global.y) });
    const bottomRight = screen.dipToScreenPoint({ x: Math.round(global.x + local.w), y: Math.round(global.y + local.h) });
    physical = { x: topLeft.x, y: topLeft.y, w: bottomRight.x - topLeft.x, h: bottomRight.y - topLeft.y };
  } catch { physical = null; }
  return { local, global, physical, scaleFactor: display.scaleFactor || 1 };
}

/* ───────────────────────── safety classification ───────────────────────── */

const RISKY_APPS = /^(cmd|powershell|powershell_ise|pwsh|wt|regedit|mshta|wscript|cscript|msiexec|diskpart|taskkill|shutdown|bash|wsl)(\.exe)?$/i;
const DANGEROUS_TEXT = /\b(rm|del|erase|rmdir|rd|format|shutdown|taskkill|diskpart|remove-item|set-executionpolicy|invoke-expression|iex|reg\s+(add|delete)|curl|wget)\b/i;
const RISKY_LABEL = /\b(delete|remove|erase|discard|send|submit|post|publish|pay|purchase|buy|order|checkout|confirm|transfer|sign out|log ?out|uninstall|format|reset|empty|reply|share|apply|donate)\b/i;

function classifyRisk(a) {
  switch (a.type) {
    case 'open': {
      const r = a.res;
      const v = String(r.value || '');
      if (r.kind === 'url' || r.kind === 'uwp') return null;
      if (r.kind === 'uri') return /^(ms-|microsoft\.)/i.test(v) ? null : 'opens a non-web link';
      if (r.kind === 'path' || r.kind === 'file') return EXEC_EXT.test(v) ? 'launches an executable file' : null;
      if (r.kind === 'shortcut') {
        const base = path.basename(v).replace(/\.(lnk|appref-ms)$/i, '');
        return RISKY_APPS.test(base) || /(command prompt|powershell|registry editor|disk|terminal)/i.test(base)
          ? 'opens a command shell or system tool' : null;
      }
      if (r.kind === 'app') return (RISKY_APPS.test(v) || /\.\w{2,4}$/.test(v)) ? 'opens a command shell, system tool or executable' : null;
      return null;
    }
    case 'type':
      if (a.enter) return 'presses Enter after typing (may submit or send)';
      if (DANGEROUS_TEXT.test(a.text)) return 'text looks like a system command';
      return null;
    case 'hotkey':
      if (a.keys.includes('delete')) return 'delete shortcut';
      if (a.keys.includes('alt') && a.keys.includes('f4')) return 'closes the active window';
      if (a.keys.includes('enter')) return 'Enter may submit or send';
      return null;
    case 'click':
      return RISKY_LABEL.test(a.label || '') ? `"${a.label}" looks destructive or sends something` : null;
    case 'play_media':
      return null; // opens a song in the browser or the Spotify app: safe
    default:
      return null;
  }
}

/* ───────────────────────── factory ───────────────────────── */

/**
 * ctx: { getHands, setHands, requestConfirm(summary, reason), setState, sendOverlay(ch, payload),
 *        getDisplay(), ensureOverlayOn(display), onAbort() }
 */
function createPcActions(ctx) {
  const host = new PsHost();
  const apps = new AppIndex();
  let epoch = 0; let chain = Promise.resolve(); let depth = 0; let escOn = false;
  const history = new Map();
  const assertEpoch = (e) => { if (e !== epoch) throw new AbortError(); };

  function beginActing() {
    depth++;
    if (depth === 1) {
      ctx.setState('acting');
      try { escOn = globalShortcut.register('Escape', () => ctx.onAbort()); } catch { escOn = false; }
    }
  }
  function endActing() {
    if (depth > 0) depth--;
    if (depth === 0) {
      if (escOn) { try { globalShortcut.unregister('Escape'); } catch { /* ignore */ } escOn = false; }
      ctx.setState('idle');
    }
  }
  function enqueue(fn) {
    const mine = epoch;
    const task = chain.then(() => { assertEpoch(mine); return fn(mine); });
    chain = task.catch(() => {});
    return task;
  }
  async function gate(action) {
    if (!ctx.getHands()) {
      const ok = await ctx.requestConfirm(`Hands is off. Turn it on to: ${action.summary}?`, 'enable-hands');
      if (!ok) throw new DeniedError('Hands is off');
      ctx.setHands(true);
    }
    const risk = classifyRisk(action);
    if (risk) {
      const ok = await ctx.requestConfirm(action.summary, risk);
      if (!ok) throw new DeniedError('Cancelled');
    }
  }
  async function perform(action, runner) {
    await gate(action);
    return enqueue(async (e) => {
      beginActing();
      try { await runner(e); } finally { endActing(); }
    });
  }

  /* ---- IPC-exposed actions ---- */

  function guideTarget(box, label = '', opts = {}) {
    const display = opts.display || ctx.getDisplay();
    const nb = normBox(box);
    const geom = normBoxToScreen(display, box);
    const local = geom.local;
    ctx.ensureOverlayOn(display);
    // Progressive guidance: first ask = thread + lasso, repeat of the same target = subtle ring.
    const key = String(label || `${Math.round(nb.x0 / 50)}:${Math.round(nb.y0 / 50)}`).toLowerCase().trim();
    const prev = history.get(key); const now = Date.now();
    const mode = opts.mode || (prev && now - prev.t < 15 * 60e3 ? 'ring' : 'full');
    history.set(key, { t: now, n: (prev ? prev.n : 0) + 1 });
    if (history.size > 100) history.delete(history.keys().next().value);
    ctx.sendOverlay('guide', { box: local, label: String(label || ''), mode });
    return { box: local, mode, global: geom.global, physical: geom.physical, scaleFactor: geom.scaleFactor };
  }

  async function openTarget(target) {
    await apps.build().catch(() => {});
    const res = resolveOpenTarget(target, apps);
    const action = { type: 'open', res, summary: `Open ${res.label}` };
    return perform(action, async (e) => {
      if (res.kind === 'app') { await host.send('open', { b64: b64(res.value) }); assertEpoch(e); return; }
      await launchResolved(res);
      assertEpoch(e);
    });
  }

  async function typeText(text, pressEnter = false) {
    text = String(text == null ? '' : text);
    if (!text) throw new Error('Nothing to type');
    if (text.length > 2000) throw new Error('Text too long (max 2000 characters)');
    const action = { type: 'type', text, enter: !!pressEnter, summary: `Type "${trunc(text, 40)}"${pressEnter ? ' + Enter' : ''}` };
    return perform(action, async (e) => {
      await sleep(120); assertEpoch(e); // let focus return to the previous window
      const ascii = /^[\x20-\x7E\r\n\t]*$/.test(text);
      await host.send(ascii ? 'type' : 'paste', { b64: b64(text) }, 10000 + text.length * 40); assertEpoch(e);
      if (pressEnter) await host.send('keys', { keys: keyObjs(['enter']) });
    });
  }

  async function pressHotkey(keys, opts = {}) {
    const combo = parseCombo(keys);
    if (!combo) throw new Error(`Unrecognized keys: ${Array.isArray(keys) ? keys.join('+') : keys}`);
    const repeat = clamp(parseInt(opts.repeat, 10) || 1, 1, 50);
    const action = { type: 'hotkey', keys: combo, summary: `Press ${combo.join('+')}${repeat > 1 ? ` x${repeat}` : ''}` };
    return perform(action, async (e) => {
      await sleep(60); assertEpoch(e);
      await host.send('keys', { keys: keyObjs(combo), repeat }, 10000 + repeat * 150);
    });
  }

  /** x,y are normalized 0-1000 on the display (default) or global DIP with {space:'dip'}. */
  async function clickAt(x, y, opts = {}) {
    const display = opts.display || ctx.getDisplay();
    const dip = opts.space === 'dip' ? { x: Number(x), y: Number(y) } : dipFromNorm(display, Number(x), Number(y));
    if (!Number.isFinite(dip.x) || !Number.isFinite(dip.y)) throw new Error('Invalid click coordinates');
    const phys = screen.dipToScreenPoint({ x: Math.round(dip.x), y: Math.round(dip.y) }); // handles 125%/150% + mixed DPI
    const label = String(opts.label || '');
    const action = { type: 'click', label, summary: `Click ${label ? `"${trunc(label, 40)}"` : `at (${Math.round(dip.x)}, ${Math.round(dip.y)})`}` };
    return perform(action, async (e) => {
      const b = display.bounds;
      ctx.ensureOverlayOn(display);
      ctx.sendOverlay('guide', { box: { x: dip.x - b.x - 24, y: dip.y - b.y - 24, w: 48, h: 48 }, label, mode: 'full' });
      await sleep(950); assertEpoch(e);
      await host.send('click', { x: phys.x, y: phys.y, button: opts.button === 'right' ? 'right' : 'left', double: !!opts.double });
      assertEpoch(e);
      await sleep(250);
      ctx.sendOverlay('clear-guide', {});
    });
  }

  /* ---- music: YouTube direct play, Spotify desktop play ---- */

  const YT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

  /** Reads the first video id out of the YouTube results page. 5 s cap; null means "fall back to the search page". */
  async function findYouTubeVideoId(query) {
    try {
      const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
        headers: { 'User-Agent': YT_UA, 'Accept-Language': 'en-US,en;q=0.9' },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const html = await res.text();
      const m = html.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
      return m ? m[1] : null;
    } catch { return null; }
  }

  /**
   * YouTube: resolve the top result and open /watch?v=...&autoplay=1 so it starts playing.
   * Spotify: spotify:search:<query> opens the desktop client on the results, then focus + Enter
   * starts the top track. Enter is only sent when the Spotify window was actually focused.
   */
  async function playMedia(platform, query) {
    const q = String(query || '').trim();
    if (!q) throw new Error('Nothing to play');
    if (q.length > 160) throw new Error('That song name is too long');
    const p = /spotify/i.test(String(platform || '')) ? 'spotify' : 'youtube';
    const action = { type: 'play_media', platform: p, query: q, summary: `Play "${trunc(q, 40)}" on ${p === 'spotify' ? 'Spotify' : 'YouTube'}` };
    return perform(action, async (e) => {
      if (p === 'spotify') {
        try { await shell.openExternal(`spotify:search:${encodeURIComponent(q)}`); }
        catch { await shell.openExternal(`https://open.spotify.com/search/${encodeURIComponent(q)}`); }
        await sleep(1200); assertEpoch(e); // let the client render the results
        let focused = false;
        try { await host.send('focus', { name: 'spotify' }, 6000); focused = true; } catch { focused = false; }
        assertEpoch(e);
        if (focused) { await sleep(150); await host.send('keys', { keys: keyObjs(['enter']) }); }
        return;
      }
      const id = await findYouTubeVideoId(q);
      assertEpoch(e);
      await shell.openExternal(id
        ? `https://www.youtube.com/watch?v=${id}&autoplay=1`
        : `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`);
    });
  }

  /* ---- lifecycle ---- */

  function abort() {
    epoch++; depth = 0;
    if (escOn) { try { globalShortcut.unregister('Escape'); } catch { /* ignore */ } escOn = false; }
    const wasRunning = !!host.proc;
    host.kill();
    ctx.sendOverlay('clear-guide', {});
    if (wasRunning && process.platform === 'win32') {
      // respawn and release any modifier a half-finished combo may have left down
      setTimeout(() => { host.send('release').catch(() => {}); }, 60);
    }
  }
  function warm() {
    if (process.platform !== 'win32') return;
    apps.build().catch(() => {});
    host.start();
  }
  function shutdown() { host.kill(); if (escOn) { try { globalShortcut.unregister('Escape'); } catch { /* ignore */ } } }

  return { guideTarget, openTarget, typeText, pressHotkey, clickAt, playMedia, findYouTubeVideoId, abort, warm, shutdown, resolveOpenTarget, classifyRisk, apps };
}

module.exports = {
  createPcActions, resolveOpenTarget, classifyRisk, launchResolved, AppIndex,
  AbortError, DeniedError, dipFromNorm, normBox, normBoxToScreen,
};
