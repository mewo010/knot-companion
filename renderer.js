/* renderer.js: click-through hit-testing, command bar, answer card, confirmation badge. */
(() => {
  'use strict';
  const api = window.companion;
  const fx = window.OrbFX;
  const $ = (id) => document.getElementById(id);
  const el = {
    bar: $('bar'), input: $('input'), hands: $('hands'), quit: $('quit'),
    card: $('card'), cardText: $('card-text'), status: $('status'), tag: $('tag'),
    confirm: $('confirm'), cTitle: $('c-title'), cReason: $('c-reason'), allow: $('c-allow'), deny: $('c-deny'),
    keyBtn: $('keybtn'), keyPanel: $('keypanel'), keyInput: $('key-input'), keySave: $('key-save'), keyNote: $('key-note'),
  };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const show = (n) => n.classList.remove('hidden');
  const hide = (n) => n.classList.add('hidden');

  let interactive = false; let drag = null; let barOpen = false; let barOpenedAt = 0;
  let handsOn = false; let cardTimer = null; let statusTimer = null; let tagTimer = null; let confirmId = null;

  /* ---- click-through: only the orb and [data-hit] panels capture the mouse ---- */
  function setInteractive(on) { if (on !== interactive) { interactive = on; api.setInteractive(on); } }
  function overHit(x, y) {
    if (fx.hitOrb(x, y)) return true;
    const e = document.elementFromPoint(x, y);
    return !!(e && e.closest('[data-hit]'));
  }

  /* ---- placement ---- */
  function placeAt(node, x, y) {
    show(node);
    const r = node.getBoundingClientRect();
    node.style.left = `${clamp(x, 8, innerWidth - r.width - 8)}px`;
    node.style.top = `${clamp(y, 8, innerHeight - r.height - 8)}px`;
  }
  function placeNear(node, ax, ay, gap = 20) {
    show(node);
    const r = node.getBoundingClientRect();
    let x = ax + gap; let y = ay + gap;
    if (x + r.width > innerWidth - 8) x = ax - gap - r.width;
    if (y + r.height > innerHeight - 8) y = ay - gap - r.height;
    placeAt(node, x, y);
  }
  function placeBesideOrb(node) {
    show(node);
    const o = fx.getOrb(); const r = node.getBoundingClientRect();
    const x = o.x > innerWidth / 2 ? o.x - o.r - 18 - r.width : o.x + o.r + 18;
    placeAt(node, x, o.y - r.height / 2);
  }

  /* ---- command bar ---- */
  function showBar(anchor) {
    barOpen = true; barOpenedAt = performance.now();
    if (anchor) placeNear(el.bar, anchor.x, anchor.y, 26); else placeBesideOrb(el.bar);
    setInteractive(true);
    setTimeout(() => el.input.focus(), 30);
  }
  function hideBar() { barOpen = false; hide(el.bar); el.input.value = ''; hideKeyPanel(); }
  function toggleBar() {
    if (barOpen) { hideBar(); api.setBarOpen(false); }
    else { api.setBarOpen(true); showBar(null); }
  }
  async function submit() {
    const text = el.input.value.trim();
    hideBar();
    await api.submit(text);
  }
  el.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
    else if (e.key === 'Escape') { e.preventDefault(); hideBar(); api.setBarOpen(false); }
  });
  addEventListener('blur', () => {
    if (barOpen && performance.now() - barOpenedAt > 400) { hideBar(); api.setBarOpen(false); }
  });

  el.hands.addEventListener('click', () => api.setHands(!handsOn));
  el.quit.addEventListener('click', () => api.quit());

  /* ---- Gemini key panel: packaged builds have no .env to hand-edit ---- */
  const KEY_NOTE = "Saved in this app's user data folder, never in Git.";
  function showKeyPanel() {
    show(el.keyPanel);
    el.keyBtn.setAttribute('aria-expanded', 'true');
    const r = el.bar.getBoundingClientRect();
    placeNear(el.keyPanel, r.left, r.top + r.height, 8);
    setInteractive(true);
    setTimeout(() => el.keyInput.focus(), 30);
  }
  function hideKeyPanel() {
    hide(el.keyPanel);
    el.keyBtn.setAttribute('aria-expanded', 'false');
    el.keyInput.value = '';
    el.keyNote.classList.remove('bad');
    el.keyNote.textContent = KEY_NOTE;
  }
  el.keyBtn.addEventListener('click', () => {
    if (el.keyPanel.classList.contains('hidden')) showKeyPanel(); else hideKeyPanel();
  });
  el.keySave.addEventListener('click', async () => {
    const res = await api.setKey(el.keyInput.value.trim());
    if (res && res.ok) {
      el.keyBtn.classList.remove('attn');
      hideKeyPanel();
      showStatus('Key saved. Gemini is ready.');
      setInteractive(barOpen);
    } else {
      el.keyNote.classList.add('bad');
      el.keyNote.textContent = (res && res.error) || 'Could not save the key.';
    }
  });
  el.keyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); el.keySave.click(); }
    else if (e.key === 'Escape') { e.preventDefault(); hideKeyPanel(); }
  });
  function renderHands(on) {
    handsOn = !!on;
    el.hands.textContent = handsOn ? 'Hands on' : 'Hands off';
    el.hands.classList.toggle('on', handsOn);
    el.hands.setAttribute('aria-pressed', String(handsOn));
  }

  /* ---- orb pointer: hover, drag, click ---- */
  addEventListener('mousemove', (e) => {
    if (drag) {
      const dx = e.clientX - drag.sx; const dy = e.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) > 4) drag.moved = true;
      if (drag.moved) fx.setOrbTarget(drag.ox + dx, drag.oy + dy);
      return;
    }
    fx.setHover(fx.hitOrb(e.clientX, e.clientY));
    setInteractive(barOpen || overHit(e.clientX, e.clientY));
  });
  addEventListener('mousedown', (e) => {
    if (e.button === 0 && fx.hitOrb(e.clientX, e.clientY)) {
      const o = fx.getOrb();
      drag = { sx: e.clientX, sy: e.clientY, ox: o.x, oy: o.y, moved: false };
      e.preventDefault();
    }
  });
  addEventListener('mouseup', () => {
    if (!drag) return;
    const d = drag; drag = null;
    if (!d.moved) toggleBar();
    else { try { const o = fx.getOrb(); localStorage.setItem('orbPos', JSON.stringify({ fx: o.x / innerWidth, fy: o.y / innerHeight })); } catch { /* storage unavailable */ } }
  });

  /* ---- card, status, tag ---- */
  function showCard(text, anchor, ttl) {
    el.cardText.textContent = text;
    if (anchor) placeNear(el.card, anchor.x - 40, anchor.y, 14); else placeBesideOrb(el.card);
    clearTimeout(cardTimer);
    const words = text.split(/\s+/).length;
    cardTimer = setTimeout(() => hide(el.card), ttl || clamp(2500 + words * 350, 4000, 22000));
  }
  el.card.addEventListener('click', () => { hide(el.card); clearTimeout(cardTimer); });

  function showStatus(text) {
    el.status.textContent = text;
    show(el.status);
    const o = fx.getOrb(); const r = el.status.getBoundingClientRect();
    placeAt(el.status, o.x - r.width / 2, o.y - o.r - 18 - r.height);
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => hide(el.status), 3200);
  }

  function showTag(box, label) {
    if (!label) { hide(el.tag); return; }
    el.tag.textContent = label;
    show(el.tag);
    const r = el.tag.getBoundingClientRect();
    placeAt(el.tag, box.x, box.y - r.height - 8 < 8 ? box.y + box.h + 8 : box.y - r.height - 8);
    clearTimeout(tagTimer);
    tagTimer = setTimeout(() => hide(el.tag), 10000);
  }

  /* ---- confirmation badge ---- */
  function answerConfirm(ok) {
    if (confirmId == null) return;
    api.confirmResponse(confirmId, ok);
    confirmId = null; hide(el.confirm); el.confirm.classList.remove('run');
  }
  el.allow.addEventListener('click', () => answerConfirm(true));
  el.deny.addEventListener('click', () => answerConfirm(false));

  /* ---- main -> renderer ---- */
  api.on('state', (s) => fx.setState(s));
  api.on('hands', renderHands);
  api.on('display', () => { /* canvas resizes via the window resize event */ });
  api.on('guide', ({ box, label, mode, sticky }) => {
    fx.guide(box, { mode, sticky });
    if (mode === 'full') showTag(box, label); else hide(el.tag);
  });
  api.on('clear-guide', (p) => { if (p && p.now) fx.clearGuideNow(); else fx.clearGuide(); hide(el.tag); });
  api.on('card', ({ text, anchor, ttl }) => showCard(text, anchor, ttl));
  api.on('card:hide', () => hide(el.card));
  api.on('status', showStatus);
  api.on('bar:open', ({ anchor }) => showBar(anchor));
  api.on('bar:close', () => hideBar());
  api.on('confirm:show', ({ id, summary, reason }) => {
    confirmId = id;
    el.cTitle.textContent = summary;
    el.cReason.textContent = reason === 'enable-hands' ? 'Hands lets me type, click and open apps for you.' : `Needs your OK: ${reason}`;
    placeBesideOrb(el.confirm);
    el.confirm.classList.remove('run'); void el.confirm.offsetWidth; el.confirm.classList.add('run');
    setInteractive(true);
  });
  api.on('confirm:hide', ({ id }) => { if (id === confirmId || confirmId == null) { confirmId = null; hide(el.confirm); } });
  api.on('key-status', ({ hasKey }) => { el.keyBtn.classList.toggle('attn', !hasKey); });

  /* ---- boot ---- */
  try {
    const p = JSON.parse(localStorage.getItem('orbPos') || 'null');
    if (p) fx.snapOrb(p.fx * innerWidth, p.fy * innerHeight);
  } catch { /* first run */ }
  api.ready().then((info) => {
    if (!info) return;
    renderHands(info.handsOn);
    el.keyBtn.classList.toggle('attn', !info.hasKey);
  });
})();
