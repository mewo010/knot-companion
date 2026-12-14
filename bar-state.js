'use strict';

/**
 * One owner for the command bar's open state, as a pure module.
 *
 * main.js is the only writer: it calls next(current, reason), applies the answer and
 * then sends bar:open or bar:close. The renderer never sets the state. It asks main
 * (api.setBarOpen) and waits for the message. That keeps the two sides in step.
 *
 * No Electron and no DOM here, so `node --test` can load this file.
 */

// Every path that can change the bar. A new path must add its reason here, so it
// cannot invent its own rule.
const REASONS = Object.freeze([
  'hotkey',          // the global toggle shortcut
  'hotkey-heal',     // the hotkey found the flag open with a hidden window: open again
  'tray',            // tray icon click or the tray menu item
  'orb-click',       // a click on the orb
  'second-instance', // a second launch of the app
  'point',           // Ctrl+Shift+T point-and-ask
  'settings',        // Settings picked from the tray
  'renderer-open',   // the renderer asked to open
  'renderer-close',  // the renderer asked to close (X, Escape, blur)
  'submit',          // a prompt was sent: main always closes the bar
  'overlay-close',   // the window close event (Alt+F4 or a stray close)
  'orb-hidden',      // the orb was hidden from the tray
]);

const TOGGLE_REASONS = new Set(['hotkey', 'tray', 'orb-click', 'second-instance']);
const OPEN_REASONS = new Set(['point', 'settings', 'renderer-open', 'hotkey-heal']);
const CLOSE_REASONS = new Set(['renderer-close', 'submit', 'overlay-close', 'orb-hidden']);

/** The next state is open, whatever it was. */
const open = () => true;

/** The next state is closed, whatever it was. */
const close = () => false;

/** The next state is the other one. */
const toggle = (current) => !current;

const isReason = (reason) => REASONS.includes(reason);

/**
 * Windows repeats a held global shortcut and Electron cannot ask for MOD_NOREPEAT.
 * The first callback of a press acts at once; every callback inside this window is a
 * repeat of the same physical press and must be ignored.
 */
const COOLDOWN_MS = 350;

/** True when a callback at `now` starts a new physical press, not a held-key repeat. */
function allowsPress(lastAt, now, cooldown = COOLDOWN_MS) {
  if (!lastAt) return true;
  return now - lastAt >= cooldown;
}

/**
 * Which reason a hotkey callback carries. When the flag says open but the window is not
 * visible, the flag is stuck, so the press must open again instead of closing nothing.
 * @param {boolean} current the open state main holds
 * @param {boolean} visible what the window reports for isVisible()
 * @returns {string} 'hotkey-heal' or 'hotkey'
 */
function pressReason(current, visible) {
  return current && !visible ? 'hotkey-heal' : 'hotkey';
}

/**
 * Next state for one reason. A value equal to `current` means "nothing to do", which
 * is how main.js guards a double open or a double close.
 * @param {boolean} current the open state main holds now
 * @param {string} reason one of REASONS
 * @returns {boolean} the next open state
 */
function next(current, reason) {
  if (TOGGLE_REASONS.has(reason)) return toggle(current);
  if (OPEN_REASONS.has(reason)) return open(current);
  if (CLOSE_REASONS.has(reason)) return close(current);
  throw new TypeError(`unknown bar reason: ${reason}`);
}

/** True when this reason flips the state, so main knows it must tell the renderer. */
function changes(current, reason) {
  return next(current, reason) !== !!current;
}

module.exports = {
  REASONS, TOGGLE_REASONS, OPEN_REASONS, CLOSE_REASONS,
  open, close, toggle, next, changes, isReason,
  COOLDOWN_MS, allowsPress, pressReason,
};
