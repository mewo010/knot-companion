# AGENT.md: Orb Companion (single source of truth)

Windows screen companion in **Electron + JavaScript + HTML/CSS + PowerShell**. No native C++ toolchain.
Read this before changing architecture, routing, canvas code, or anything that can click or type.

## 1. What it is

- **Orb**: animated circle on a transparent, frameless, always-on-top overlay. Click-through everywhere except the orb and the small floating panels.
- **Thread + lasso**: when guiding, a spring-physics thread stretches from the orb's edge to the target and draws an imperfect hand-drawn loop around it. Always click-through.
- **Progressive guidance**: first ask about a target = thread + lasso + short reason. A repeat ask for the same target within 15 minutes = subtle pulsing ring only.
- **Point-and-ask**: `Ctrl+Shift+T` marks the cursor, opens the bar next to it, answers in a compact card near the target.
- **Hands**: typing, hotkeys, opening apps/URLs/files, clicking. **On at launch for safe actions**; destructive or ambiguous actions still need a confirmation badge. `Ctrl+Alt+H` toggles it off instantly.

## 2. Folder structure

```
AGENT.md          this file
package.json      scripts + electron devDependency
main.js           main process: overlay window, hotkeys, capture, prompt flow, IPC
preload.js        contextBridge API (channel allow-list)
gemini-router.js  local intents, models.list discovery, rate-limit guard, 429 failover (no Electron imports)
pc-actions.js     Hands: persistent PowerShell host, coordinate mapping, risk classification
index.html        overlay shell (strict CSP, no inline script)
styles.css        panels, bar, card, confirm badge
orb-canvas.js     orb, rope physics, lasso (window.OrbFX)
renderer.js       hit-testing, bar, cards, confirm UI
bar-state.js      the bar's open state as a pure module (no Electron), used by main.js
bar-state.test.js node:test proof that main and renderer end on the same bar state
```

## 3. Commands

```
npm install          install Electron
npm start            run
npm run dev          run with detached DevTools and router logging
npm run check        syntax-check every JS file, then run the bar-state tests
npm run test:intents print local-intent parses (works in plain Node, no API key)
```

Config: `GEMINI_API_KEY` env var, or a `.env` file next to `main.js` (`GEMINI_API_KEY=...`). Never commit `.env`.
Runtime files in Electron `userData`: `gemini-models.json` (24h model cache), `usage.json` (daily counters), `.env` (key saved from the UI), `settings.json` (`{"toggleShortcut":"CommandOrControl+Shift+Space"}`), optional `limits.json`.

## 4. Hotkeys

| Key | Action |
|---|---|
| `Ctrl+Shift+T` | point-and-ask at the cursor |
| `Ctrl+Shift+Space` (default, user can change it) | toggle the command bar |
| `Ctrl+Alt+H` | toggle Hands |
| `Ctrl+Alt+X` | **abort everything** |
| `Escape` | abort, registered only while an action is running |
| `Ctrl+Alt+Q` | quit (same as tray > Quit) |

Point-and-ask is throttled (leading edge, 600 ms). The bar shortcut is one toggle: it reads the real bar state and calls the same `openBar`/`closeBar` as the tray and the orb. Windows repeats a held global shortcut, so the first callback toggles at once and every callback in the next 350 ms is ignored (`bar-state.js` `allowsPress`). If the flag says open but the window is not visible, the press opens (`hotkey-heal`). The open path shows the window before it focuses it, and every window call is guarded, so one call that fails on Windows cannot stop the bar. Each hotkey callback, each `setBar`, the window state after it and the shortcut registration are written to `userData/knot-bar.log` (last 200 lines, packaged builds too). The key is stored in `userData/settings.json` and hot-swapped through `globalShortcut`; `Ctrl+Alt+X` is fixed and is never the user's key.

**The bar state has one owner: `main.js`.** `bar-state.js` holds the decision (`next(current, reason)` over a fixed reason list), `setBar()` is the only writer of the flag, and after each change it sends `bar:open` or `bar:close`. The renderer only renders: it asks with `api.setBarOpen()` / `api.toggleBar()` and waits for the message, so `submit()`, Escape, X and blur must never hide the bar on their own. A close also mutes the blur handler for 500 ms, because closing the bar blurs the window. `node --test bar-state.test.js` proves both sides agree after every path.

## 5. Gemini routing (`gemini-router.js`)

**Never hardcode one model id.** Order of decisions per submit:

1. **Local fast path** (`parseLocalIntent`): "open X", "type ...", "press ctrl+c", "volume up 20", "mute", "next track", "search for ...", "play <song> [on spotify|youtube]", "spotify play <song>", "youtube play <song>". Pure regex, no API call. A bare "play" or "play music" is still play/pause; "play <song>" means YouTube. Anything with `and`/`then`/`?` or more than 4 words after "open" falls through to Gemini.
2. **Text path**: no screenshot. Order `lite -> flash -> pro`.
3. **Vision path** (point-and-ask, or `isVisionQuery`): screenshot downscaled to max 1280 px wide, JPEG quality 75. Order `flash -> lite -> pro`. `complex` queries (long or multi-step) prefer `pro -> flash -> lite`.

**Discovery**: at startup call `models.list`, keep models whose `supportedGenerationMethods` includes `generateContent`, drop embedding/image/audio/live/gemma-style models, then bucket by name into `lite`, `flash`, `pro`. Within a tier: stable before preview/exp, then higher version first. Cache 24 h in `userData`. If offline with no cache, use `FALLBACK_MODELS` (only then). A model that returns 404 or "unsupported" is marked dead for the session.

**Guard** (`UsageGuard`), per model, at 90% of the configured limit:

- RPM and TPM over a sliding 60 s window, RPD per Pacific-ish day (persisted).
- Defaults per tier (free tier, conservative): lite 15/250k/1000, flash 10/250k/250, pro 5/250k/100. Override in `limits.json`, keyed by tier or exact model id: `{"flash":{"rpm":8,"tpm":200000,"rpd":200}}`.
- Token estimate: chars/4 + 1300 per image + 300 output. Replaced with `usageMetadata` after the call.

**429 handling**: read `retryDelay` from the error details; exponential backoff `2s * 2^(strikes-1)` capped at 60 s, plus jitter; "PerDay" quota errors cool the model until the daily reset. Mark the model cooling, emit `rate-limit`, and **fail over to the next candidate in the same call**. If every candidate is cooling and the shortest wait is over 8 s, throw `RateLimitedError`. 5xx and network errors: retry once with backoff, then cool 15 s. 401/403: fatal, shown as a key error.

**Never** poll screenshots or call Gemini in a loop. Calls happen only on explicit submit or hotkey.

Model output contract: one JSON object `{mode: "guide"|"act"|"answer", reply, box_2d: [ymin,xmin,ymax,xmax] | null, actions: []}`, coordinates normalized 0-1000 relative to the screenshot. Always passed through `normalizeResult` (which still accepts the older `{answer, target}` shape); actions are whitelisted (`open`, `play_media`, `type`, `hotkey`, `click`), max 6. A `play_media` action is `{"type":"play_media","platform":"youtube"|"spotify","query":"song and artist"}`.

Vision calls are hard-bounded at 15 s (`timeoutMs`), flash-class models run with `thinkingBudget: 0`, and the per-fetch abort is capped at 15 s, so the orb can never sit in `thinking`.

## 6. Canvas standards (`orb-canvas.js`)

- One `requestAnimationFrame` loop, `dt` clamped to 33 ms. Canvas is `pointer-events: none`, scaled by `devicePixelRatio`.
- Orb states: `idle`, `listening`, `thinking`, `guiding`, `acting`, `rate_limited` (amber status ring). Colors and amplitude lerp, never snap.
- Thread: 26-node Verlet rope, 10 constraint iterations. Pen is an underdamped spring (k=130, c=13.5). Rest length tracks distance while flying, then relaxes to 1.028x so the thread sags and wiggles. Drawn as Catmull-Rom splines with per-node procedural wobble, plus a second thinner sketch pass.
- Lasso: ellipse around the box, radius modulated by two low harmonics plus outward drift and per-point jitter, 1.12 turns so it overshoots its start like a hand-drawn loop. Entry angle faces the orb.
- Auto retract after 14 s (ring: 9 s). No per-frame allocations beyond the point arrays; keep it at 60 fps.
- Do not add DOM work to the frame loop.

## 7. Click-through and overlay rules

- Window: `transparent`, `frame:false`, `alwaysOnTop('screen-saver')`, `skipTaskbar`, `focusable:false` by default, `setIgnoreMouseEvents(true, {forward:true})`.
- The renderer flips interactivity only while the pointer is over the orb or an element with `data-hit`. The thread, lasso, ring, tag and status never have `data-hit`.
- Window is made focusable only while the command bar is open, then set back to `focusable:false` so keyboard focus returns to the previous app. This is what lets typing land in the right window.
- The overlay covers **one display at a time** (the one under the cursor at trigger time). `ensureOverlayOn(display)` moves it. `display-metrics-changed` re-fits.

## 8. Screen capture and coordinates

- `desktopCapturer.getSources({types:['screen'], thumbnailSize: size*scaleFactor})`, source matched by `display_id`, falling back to `sources[0]`. Empty thumbnails throw instead of sending a black frame.
- The overlay is hidden with `setOpacity(0)` for ~50 ms around the grab and restored in a `finally`. Do **not** rely on `setContentProtection(true)`: on Windows it can black-frame a transparent window. Gemini must never see the orb or thread.
- Mapping: normalized `[0-1000]` -> `display.bounds` (DIP) -> lasso draws in window-local DIP. Clicks convert DIP -> physical with `screen.dipToScreenPoint`, which handles 125%/150% scaling and mixed-DPI monitors. The PowerShell host sets per-monitor-v2 DPI awareness so `SetCursorPos` takes physical pixels.

## 9. PC control ("Hands") and guardrails

Implementation: one hidden, persistent `powershell.exe -STA` host reading line-delimited JSON (`user32.dll` `SetCursorPos`/`mouse_event`/`keybd_event`, `SendKeys`, clipboard paste for non-ASCII text, `Start-Process`). Text is sent base64 to survive encodings. Typical action latency is tens of milliseconds.

IPC actions (all go through the same gate): `guideTarget(box, label)`, `openTarget(target)`, `playMedia(platform, query)`, `typeText(text, pressEnter)`, `pressHotkey(keys)`, `clickAt(x, y)`.

`playMedia` is a safe action (no Allow click):

- **youtube**: fetch `youtube.com/results?search_query=...` with a desktop User-Agent and a 5 s timeout, take the first `"videoId":"<11 chars>"`, then `shell.openExternal('https://www.youtube.com/watch?v=<id>&autoplay=1')`. If the scrape fails or returns nothing, open the results page instead. The node fetch never blocks the UI for more than 5 s.
- **spotify**: `shell.openExternal('spotify:search:<encoded query>')` (falls back to `open.spotify.com/search/...` when the client is not installed), wait 1.2 s, focus the Spotify main window through the PowerShell host (`focus` op: `Get-Process spotify` -> `ShowWindow` + `SetForegroundWindow`), then send `Enter`. `Enter` is sent **only** when the focus call succeeded, so it can never land in an unrelated window.

**Rules. Do not weaken them.**

1. Hands is **on at every launch** for safe actions (open app/file/URL, click, type without Enter). Safe actions run without a prompt; risky ones still need an Allow click. When Hands is off, any action asks "turn Hands on?" first.
   - `openTarget` resolution order: URL -> real path on disk -> Start Menu `.lnk` index -> Store app (`Get-StartApps` -> `explorer.exe shell:AppsFolder\<AppID>`) -> built-in app map (`ms-settings:`, `calc`, `notepad`, `explorer`, `wt`) -> `Start-Process` fallback. Shortcuts and Store apps count as safe; executables and shell tools still ask.
2. `guideTarget` (visual only) never needs Hands.
3. These always need an Allow click (20 s timeout = deny):
   - opening `cmd`, `powershell`, `pwsh`, `wt`, `regedit`, `wscript`, `diskpart`, any executable name or file path, any non-web URI
   - typing with Enter, or text that looks like a system command (`rm`, `del`, `format`, `shutdown`, `Remove-Item`, `iex`, `curl`, ...)
   - `Delete`, `Alt+F4`, `Enter` as a hotkey
   - clicks whose label matches delete/remove/send/submit/post/pay/buy/confirm/transfer/sign out/uninstall/reset/share/...
4. Max 6 model-proposed actions per request; at most 2000 characters per type action.
5. Before a click, the lasso wraps the target for ~1 s so the user can see it.
6. **Abort** (`Ctrl+Alt+X`, or `Escape` while acting): bumps an epoch (queued actions die), kills the PowerShell host (stops typing/clicking immediately), rejects pending confirmations, clears guides, resets the orb to `idle`, respawns the host and releases any held modifier keys.
7. Screenshots are captured only on explicit user action. Nothing runs in the background.
8. **Never quit on close.** `X` on the bar, `Alt+F4` and `window-all-closed` only collapse the bar; the process, the orb and the tray stay alive. Only tray > Quit, `Ctrl+Alt+Q` or `app.isQuitting` exit the app. Tray menu: Open/Close Command Bar, Hide/Show Orb, Settings, Quit. The tray icon is an inline PNG (`TRAY_ICON_PNG`), so it cannot fail on a missing `.ico`.
9. **Settings**: `userData/settings.json` holds `toggleShortcut` (default `CommandOrControl+Shift+Space`). While the recorder is open the app unregisters its own global keys so the renderer sees every combo; on save, `globalShortcut.register` runs first and a key already taken by Windows/an app is refused with an inline warning and the old key is restored. The renderer converts `keydown` to an accelerator (`Control+Alt+K`, `F9`, ...), and never treats `Escape` as a shortcut.
10. Model output is untrusted input: it is validated, whitelisted and gated like user input. Never `eval`, never pass it to a shell string. Text and targets reach PowerShell only base64-encoded.
11. The renderer is sandboxed (`contextIsolation`, `sandbox`, strict CSP, channel allow-list in `preload.js`) and main verifies `event.sender` on every IPC handler.

## 10. Conventions

- Plain CommonJS, `'use strict'`, no build step, no runtime dependencies besides Electron.
- `gemini-router.js` must stay importable from plain Node. Keep Electron imports out of it.
- UI copy: sentence case, say what happened and what to do. Errors do not apologize.
- When adding an action type: add it to `normalizeResult`, `classifyRisk`, `runActions`, `runLocal` (if the local fast path can emit it), the system prompt, and this file.
- Test checklist after changes: lasso aligned on 100%/125%/150% displays; second monitor; rate-limit fallback; abort mid-typing; overlay absent from screenshots.
