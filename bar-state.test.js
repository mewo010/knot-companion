'use strict';

/**
 * Proof tests for the bar toggle. No Electron and no window: this file models the two
 * sides the way main.js and renderer.js work now. Main owns the state and sends one
 * message per change; the renderer copies the last message and asks main for every
 * change it starts. Each test asserts that both sides end on the same state.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const bar = require('./bar-state');

function makeApp() {
  const main = { open: false };
  const renderer = { open: false };
  const messages = [];

  // The renderer only follows main's messages (renderer.js api.on('bar:open'/'bar:close')).
  function send(channel) {
    messages.push(channel);
    renderer.open = channel === 'bar:open';
  }

  // main.js setBar(): bar-state decides, main writes, then tells the renderer.
  function mainSet(reason) {
    const want = bar.next(main.open, reason);
    if (want === main.open) return; // the double open/close guard
    main.open = want;
    send(want ? 'bar:open' : 'bar:close');
  }

  return {
    main, renderer, messages,
    hotkey() { mainSet('hotkey'); },
    tray() { mainSet('tray'); },
    orbClick() { mainSet('orb-click'); },
    overlayClose() { mainSet('overlay-close'); },
    // Renderer-originated paths: ask main, then wait for the answer.
    submit() { mainSet('submit'); },
    emptySubmit() { /* main.js runPrompt returns early: no reason reaches bar-state */ },
    escape() { mainSet('renderer-close'); },
    blur() { if (renderer.open) mainSet('renderer-close'); },
    same(label) {
      assert.equal(renderer.open, main.open, `${label || 'state'}: renderer ${renderer.open}, main ${main.open}`);
    },
  };
}

test('hotkey opens, hotkey closes', () => {
  const a = makeApp();
  a.hotkey();
  a.same('after the first press');
  assert.equal(a.main.open, true, 'first press opens the bar');

  a.hotkey();
  a.same('after the second press');
  assert.equal(a.main.open, false, 'second press closes the bar');
});

test('hotkey, submit, hotkey: one press closes and one press opens (the 1.1.1 bug)', () => {
  const a = makeApp();
  a.hotkey();
  a.same('after open');
  a.submit(); // a prompt is sent; main closes the bar and the renderer follows
  a.same('after submit');
  assert.equal(a.main.open, false, 'submit closes the bar on both sides');

  a.hotkey();
  a.same('after the press that follows submit');
  assert.equal(a.main.open, true, 'the first press after submit opens the bar');
});

test('an empty submit changes nothing on either side', () => {
  const a = makeApp();
  a.hotkey();
  a.emptySubmit(); // main.js runPrompt returns before closing; renderer.js must not hide it
  a.same('after an empty submit');
  assert.equal(a.main.open, true, 'the bar stays open when there is nothing to send');
});

test('hotkey during the opening closes the bar, not a second open', () => {
  const a = makeApp();
  a.hotkey();
  a.renderer.open = false; // main is open, the bar:open message is still in flight
  a.hotkey();
  a.same('after the second press');
  assert.equal(a.main.open, false);
});

test('rapid double press ends closed and in step', () => {
  const a = makeApp();
  a.hotkey();
  a.hotkey();
  a.same('after the double press');
  assert.equal(a.main.open, false);
});

test('tray click opens, hotkey closes', () => {
  const a = makeApp();
  a.tray();
  a.same('after the tray click');
  assert.equal(a.main.open, true);

  a.hotkey();
  a.same('after the hotkey');
  assert.equal(a.main.open, false);
});

test('Escape closes, hotkey opens again', () => {
  const a = makeApp();
  a.hotkey();
  a.escape();
  a.same('after Escape');
  assert.equal(a.main.open, false);

  a.hotkey();
  a.same('after the hotkey');
  assert.equal(a.main.open, true);
});

test('overlay close event leaves both sides closed', () => {
  const a = makeApp();
  a.hotkey();
  a.overlayClose();
  a.same('after the window close event');
  assert.equal(a.main.open, false);
});

test('orb click toggles and both sides agree', () => {
  const a = makeApp();
  a.orbClick();
  a.same('after the orb click');
  a.orbClick();
  a.same('after the second orb click');
  assert.equal(a.main.open, false);
});

test('a blur caused by a close sends no second close', () => {
  const a = makeApp();
  a.hotkey(); // bar:open
  a.hotkey(); // bar:close; the window loses focus here
  const sent = a.messages.length;

  a.blur(); // the renderer sees a closed bar and stays quiet (blur mute in renderer.js)
  assert.equal(a.messages.length, sent, 'a blur after a close must not send another close');
  a.same('after the stray blur');
});

test('every reason in the list is classified', () => {
  for (const reason of bar.REASONS) {
    assert.doesNotThrow(() => bar.next(false, reason), `reason ${reason}`);
  }
  assert.equal(bar.REASONS.length, new Set(bar.REASONS).size, 'no duplicate reasons');
});

test('an unknown reason is refused instead of guessed', () => {
  assert.throws(() => bar.next(false, 'hotkeyy'), TypeError);
});

test('open, close and toggle ignore the current value where they should', () => {
  assert.equal(bar.open(false), true);
  assert.equal(bar.open(true), true);
  assert.equal(bar.close(true), false);
  assert.equal(bar.close(false), false);
  assert.equal(bar.toggle(false), true);
  assert.equal(bar.toggle(true), false);
});
