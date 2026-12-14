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
const OPEN_REASONS = new Set(['point', 'settings', 'renderer-open']);
const CLOSE_REASONS = new Set(['renderer-close', 'submit', 'overlay-close', 'orb-hidden']);

/** The next state is open, whatever it was. */
const open = () => true;

/** The next state is closed, whatever it was. */
const close = () => false;

/** The next state is the other one. */
const toggle = (current) => !current;

const isReason = (reason) => REASONS.includes(reason);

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
};
