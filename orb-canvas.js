/* orb-canvas.js: 60fps organic orb, spring-rope thread, hand-drawn lasso. Exposes window.OrbFX.
 * All drawing is on a pointer-events:none canvas; the window itself is click-through. */
(() => {
  'use strict';
  const canvas = document.getElementById('fx');
  const ctx = canvas.getContext('2d');
  let W = innerWidth; let H = innerHeight; let DPR = 1;

  function resize() {
    W = innerWidth; H = innerHeight; DPR = Math.max(1, devicePixelRatio || 1);
    canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
    canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
  }
  addEventListener('resize', resize); resize();

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const damp = (rate, dt) => 1 - Math.exp(-rate * dt);
  const rgb = (c, a = 1) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
  function rng(seed) {
    let s = (seed >>> 0) || 1;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  }

  /** Catmull-Rom spline through pts, emitted as cubic Beziers. */
  function splinePath(c, pts, closed) {
    const n = pts.length;
    if (n < 2) return;
    c.moveTo(pts[0].x, pts[0].y);
    const get = (i) => (closed ? pts[(i + n) % n] : pts[clamp(i, 0, n - 1)]);
    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const p0 = get(i - 1); const p1 = get(i); const p2 = get(i + 1); const p3 = get(i + 2);
      c.bezierCurveTo(
        p1.x + (p2.x - p0.x) / 6, p1.y + (p2.y - p0.y) / 6,
        p2.x - (p3.x - p1.x) / 6, p2.y - (p3.y - p1.y) / 6,
        p2.x, p2.y,
      );
    }
    if (closed) c.closePath();
  }

  /* ───────────────────────── orb ───────────────────────── */

  const STYLE = {
    idle: { col: [122, 162, 255], col2: [176, 132, 255], amp: 0.06, speed: 0.8 },
    listening: { col: [96, 225, 214], col2: [110, 170, 255], amp: 0.1, speed: 1.4 },
    thinking: { col: [168, 126, 255], col2: [255, 140, 214], amp: 0.15, speed: 2.2 },
    guiding: { col: [120, 240, 170], col2: [90, 200, 255], amp: 0.08, speed: 1.0 },
    acting: { col: [255, 130, 110], col2: [255, 190, 90], amp: 0.12, speed: 2.8 },
    rate_limited: { col: [150, 160, 190], col2: [130, 140, 170], amp: 0.05, speed: 0.6 },
  };
  const orb = {
    x: W - 84, y: H - 130, tx: W - 84, ty: H - 130, vx: 0, vy: 0, R: 20, state: 'idle',
    col: [122, 162, 255], col2: [176, 132, 255], amp: 0.06, speed: 0.8, hover: 0, hoverT: 0, t: 0,
    cx: 0, cy: 0, wThink: 0, wListen: 0, wAct: 0, wRl: 0,
  };

  function blob(cx, cy, R, t, amp, ph) {
    const N = 48; const pts = [];
    for (let i = 0; i < N; i++) {
      const th = (i / N) * Math.PI * 2;
      const n = Math.sin(th * 2 + t * 1.1 + ph) * 0.55 + Math.sin(th * 3 - t * 0.9 + ph * 1.7) * 0.3 + Math.sin(th * 5 + t * 1.7 + ph * 2.3) * 0.15;
      const r = R * (1 + amp * n * 2);
      pts.push({ x: cx + Math.cos(th) * r, y: cy + Math.sin(th) * r });
    }
    return pts;
  }

  function updateOrb(dt) {
    const k = 190; const c = 24;
    orb.vx += ((orb.tx - orb.x) * k - orb.vx * c) * dt;
    orb.vy += ((orb.ty - orb.y) * k - orb.vy * c) * dt;
    orb.x += orb.vx * dt; orb.y += orb.vy * dt;
  }

  function drawOrb(dt, now) {
    const st = STYLE[orb.state] || STYLE.idle;
    const a = damp(5, dt);
    for (let i = 0; i < 3; i++) { orb.col[i] = lerp(orb.col[i], st.col[i], a); orb.col2[i] = lerp(orb.col2[i], st.col2[i], a); }
    orb.amp = lerp(orb.amp, st.amp, a); orb.speed = lerp(orb.speed, st.speed, a);
    orb.hover = lerp(orb.hover, orb.hoverT, damp(10, dt));
    const w = damp(6, dt);
    orb.wThink = lerp(orb.wThink, orb.state === 'thinking' ? 1 : 0, w);
    orb.wListen = lerp(orb.wListen, orb.state === 'listening' ? 1 : 0, w);
    orb.wAct = lerp(orb.wAct, orb.state === 'acting' ? 1 : 0, w);
    orb.wRl = lerp(orb.wRl, orb.state === 'rate_limited' ? 1 : 0, w);
    orb.t += dt * orb.speed;

    const t = orb.t; const sec = now / 1000;
    const R = orb.R * (1 + 0.12 * orb.hover) * (1 + 0.03 * Math.sin(t * 1.6));
    let cx = orb.x; let cy = orb.y;
    if (thread.active && thread.alpha > 0.05) { // lean slightly toward the target
      const dx = thread.tip.x - cx; const dy = thread.tip.y - cy; const d = Math.hypot(dx, dy) || 1;
      cx += (dx / d) * 3 * thread.alpha; cy += (dy / d) * 3 * thread.alpha;
    }
    orb.cx = cx; orb.cy = cy; orb.rr = R;

    ctx.save();
    ctx.shadowColor = rgb(orb.col, 0.65); ctx.shadowBlur = 26 + 10 * orb.hover;
    ctx.beginPath(); splinePath(ctx, blob(cx, cy, R, t, orb.amp, 0), true);
    const g = ctx.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.1, cx, cy, R * 1.25);
    g.addColorStop(0, 'rgba(255,255,255,0.95)'); g.addColorStop(0.35, rgb(orb.col, 0.95)); g.addColorStop(1, rgb(orb.col2, 0.9));
    ctx.fillStyle = g; ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.beginPath(); splinePath(ctx, blob(cx, cy, R * 0.78, t * 1.3, orb.amp * 1.4, 2.1), true);
    ctx.fillStyle = rgb(orb.col2, 0.28); ctx.fill();
    ctx.restore();

    if (orb.wThink > 0.02) { // three comets orbiting while thinking
      ctx.save(); ctx.lineCap = 'round'; ctx.lineWidth = 2;
      for (let i = 0; i < 3; i++) {
        const s = sec * 2.4 + (i * Math.PI * 2) / 3;
        ctx.strokeStyle = `rgba(255,255,255,${0.55 * orb.wThink})`;
        ctx.beginPath(); ctx.arc(cx, cy, R + 9, s, s + 0.7); ctx.stroke();
      }
      ctx.restore();
    }
    if (orb.wListen > 0.02) { // slow ripple while the command bar is open
      const ph = (sec * 0.8) % 1;
      ctx.strokeStyle = rgb(orb.col, (1 - ph) * 0.5 * orb.wListen); ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(cx, cy, R + ph * 24, 0, Math.PI * 2); ctx.stroke();
    }
    if (orb.wAct > 0.02) {
      const ph = (sec * 2.2) % 1;
      ctx.strokeStyle = rgb(orb.col, (1 - ph) * 0.6 * orb.wAct); ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.arc(cx, cy, R + 4 + ph * 14, 0, Math.PI * 2); ctx.stroke();
    }
    if (orb.wRl > 0.02) { // subtle amber status ring
      ctx.strokeStyle = `rgba(255,184,64,${(0.5 + 0.3 * Math.sin(sec * 3.2)) * orb.wRl})`; ctx.lineWidth = 2.6;
      ctx.beginPath(); ctx.arc(cx, cy, R + 8, 0, Math.PI * 2); ctx.stroke();
    }
  }

  /* ───────────────────────── thread + lasso ───────────────────────── */

  const NODES = 26;
  const thread = {
    active: false, mode: 'full', phase: 'idle', alpha: 0, life: 0, retract: false, sticky: false,
    nodes: [], rest: 0, pen: { x: 0, y: 0, vx: 0, vy: 0 }, tip: { x: 0, y: 0 }, E: { x: 0, y: 0 },
    c: { x: 0, y: 0 }, rx: 30, ry: 30, theta0: 0, spin: 1, phi: [0, 0, 0], jit: [], seed: 1,
    loopT0: 0, loopP: 0, ringT: 0, box: null, breath: 0,
  };

  /** Point on the imperfect lasso loop; p is progress in turns (0 to ~1.12, slightly overshooting the start). */
  function loopPoint(p) {
    const th = thread.theta0 + thread.spin * p * Math.PI * 2;
    const k = 1 + 0.07 * Math.sin(2 * th + thread.phi[0]) + 0.05 * Math.sin(3 * th + thread.phi[1]) + 0.1 * p + thread.breath;
    return { x: thread.c.x + thread.rx * k * Math.cos(th), y: thread.c.y + thread.ry * k * Math.sin(th) };
  }

  function guide(box, opts = {}) {
    const rnd = rng((Math.random() * 1e9) | 0);
    thread.seed = (rnd() * 1000) | 0;
    thread.box = { x: box.x, y: box.y, w: box.w, h: box.h };
    thread.mode = opts.mode === 'ring' ? 'ring' : 'full';
    thread.sticky = !!opts.sticky;
    thread.active = true; thread.retract = false; thread.alpha = 0; thread.life = 0; thread.breath = 0;
    thread.c = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
    thread.rx = clamp(box.w / 2 + 16, 26, W * 0.45); thread.ry = clamp(box.h / 2 + 16, 26, H * 0.45);
    thread.phi = [rnd() * 6.28, rnd() * 6.28, rnd() * 6.28];
    thread.spin = rnd() < 0.5 ? 1 : -1;
    thread.theta0 = Math.atan2(orb.y - thread.c.y, orb.x - thread.c.x) + (rnd() - 0.5) * 0.6; // enter from the orb's side
    thread.jit = Array.from({ length: 160 }, () => (rnd() - 0.5) * 2.4);
    thread.E = loopPoint(0); thread.tip = { x: thread.c.x, y: thread.c.y };
    if (thread.mode === 'full') {
      thread.phase = 'fly';
      thread.pen = { x: orb.x, y: orb.y, vx: 0, vy: 0 };
      thread.nodes = Array.from({ length: NODES }, () => ({ x: orb.x, y: orb.y, px: orb.x, py: orb.y }));
      thread.rest = 0;
    } else { thread.phase = 'ring'; thread.ringT = 0; }
  }

  function orbEdge(toward) {
    const dx = toward.x - orb.cx; const dy = toward.y - orb.cy; const d = Math.hypot(dx, dy) || 1;
    return { x: orb.cx + (dx / d) * orb.R * 0.85, y: orb.cy + (dy / d) * orb.R * 0.85 };
  }

  function updateThread(dt) {
    if (!thread.active) return;
    thread.life += dt;
    const maxLife = thread.sticky ? Infinity : thread.mode === 'ring' ? 9 : 14;
    if (!thread.retract && thread.life > maxLife) thread.retract = true;
    thread.alpha = lerp(thread.alpha, thread.retract ? 0 : 1, damp(thread.retract ? 9 : 12, dt));
    if (thread.retract && thread.alpha < 0.02) { thread.active = false; return; }
    if (thread.mode === 'ring') { thread.ringT += dt; thread.tip = { x: thread.c.x, y: thread.c.y }; return; }

    const pen = thread.pen; const E = thread.E;
    thread.breath = thread.phase === 'done' ? 0.012 * Math.sin(thread.life * 2.4) : 0;
    if (thread.phase === 'fly') {
      const k = 130; const c = 13.5; // underdamped spring: pen overshoots then settles
      pen.vx += ((E.x - pen.x) * k - pen.vx * c) * dt; pen.vy += ((E.y - pen.y) * k - pen.vy * c) * dt;
      pen.x += pen.vx * dt; pen.y += pen.vy * dt;
      const d = Math.hypot(E.x - pen.x, E.y - pen.y); const sp = Math.hypot(pen.vx, pen.vy);
      if ((d < 5 && sp < 40) || thread.life > 1.8) { pen.x = E.x; pen.y = E.y; pen.vx = pen.vy = 0; thread.phase = 'loop'; thread.loopT0 = thread.life; }
      thread.tip = { x: pen.x, y: pen.y };
    }
    if (thread.phase === 'loop') {
      thread.loopP = clamp((thread.life - thread.loopT0) / 0.95, 0, 1);
      thread.tip = loopPoint(ease(thread.loopP) * 1.12);
      if (thread.loopP >= 1) thread.phase = 'done';
    }
    if (thread.phase === 'done') thread.tip = loopPoint(1.12);

    // Verlet rope from the orb's edge to the pen (or the lasso entry point once the pen has arrived).
    const end = thread.phase === 'fly' ? pen : E;
    const start = orbEdge(end);
    const dist = Math.hypot(end.x - start.x, end.y - start.y);
    const slack = thread.phase === 'fly' ? 1.0 : 1.028; // a little slack once placed: the thread sags and wiggles
    thread.rest = lerp(thread.rest, dist * slack, damp(thread.phase === 'fly' ? 30 : 4, dt));
    const seg = thread.rest / (NODES - 1);
    const nodes = thread.nodes; const g = 140; const damping = 0.985;
    for (let i = 1; i < NODES - 1; i++) {
      const n = nodes[i]; const vx = (n.x - n.px) * damping; const vy = (n.y - n.py) * damping;
      n.px = n.x; n.py = n.y; n.x += vx; n.y += vy + g * dt * dt;
    }
    const pin = () => {
      const a = nodes[0]; a.x = a.px = start.x; a.y = a.py = start.y;
      const b = nodes[NODES - 1]; b.x = b.px = end.x; b.y = b.py = end.y;
    };
    pin();
    for (let it = 0; it < 10; it++) {
      for (let i = 0; i < NODES - 1; i++) {
        const a = nodes[i]; const b = nodes[i + 1];
        const dx = b.x - a.x; const dy = b.y - a.y; const d = Math.hypot(dx, dy);
        if (d < 1e-4) continue;
        const diff = ((d - seg) / d) * 0.5 * 0.85;
        a.x += dx * diff; a.y += dy * diff; b.x -= dx * diff; b.y -= dy * diff;
      }
      pin();
    }
  }

  function wobbledTether(t, variant) {
    const n = thread.nodes; const out = [];
    for (let i = 0; i < n.length; i++) {
      const a = n[Math.max(0, i - 1)]; const b = n[Math.min(n.length - 1, i + 1)];
      const tx = b.x - a.x; const ty = b.y - a.y; const l = Math.hypot(tx, ty) || 1;
      const env = Math.sin((Math.PI * i) / (n.length - 1));
      const amp = variant ? 2.6 : 1.6;
      const off = (Math.sin(t * 2.1 + i * 0.85 + thread.seed + variant * 2) + 0.5 * Math.sin(t * 3.3 + i * 1.7 + variant)) * env * amp;
      out.push({ x: n[i].x + (-ty / l) * off, y: n[i].y + (tx / l) * off });
    }
    return out;
  }

  function wobbledLoop(t, variant) {
    const pEnd = thread.phase === 'loop' ? ease(thread.loopP) * 1.12 : thread.phase === 'done' ? 1.12 : 0;
    const count = Math.max(0, Math.ceil(pEnd * 72)); const out = [];
    for (let i = 0; i <= count; i++) {
      const p = count ? (i / count) * pEnd : 0;
      const q = loopPoint(p);
      const j = thread.jit[i % thread.jit.length] * (variant ? -1.4 : 1) + Math.sin(t * 1.5 + i * 0.4 + variant) * 0.9;
      const dx = q.x - thread.c.x; const dy = q.y - thread.c.y; const l = Math.hypot(dx, dy) || 1;
      out.push({ x: q.x + (dx / l) * j, y: q.y + (dy / l) * j });
    }
    return out;
  }

  function strokeLine(pts, alpha, width, color, blur) {
    if (pts.length < 2) return;
    ctx.save();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = width;
    ctx.strokeStyle = color; ctx.globalAlpha = alpha;
    ctx.shadowColor = rgb(orb.col, 0.8); ctx.shadowBlur = blur;
    ctx.beginPath(); splinePath(ctx, pts, false); ctx.stroke();
    ctx.restore();
  }

  function drawRing(now) {
    const a = thread.alpha; const t = now / 1000;
    const s = ease(clamp(thread.ringT / 0.35, 0, 1));
    const pulse = 1 + 0.03 * Math.sin(t * 3);
    for (let pass = 0; pass < 2; pass++) {
      const pts = [];
      for (let i = 0; i < 44; i++) {
        const th = (i / 44) * Math.PI * 2;
        const j = thread.jit[(i + pass * 17) % thread.jit.length] * (pass ? -0.8 : 0.6);
        const k = (1 + 0.04 * Math.sin(2 * th + thread.phi[0] + pass)) * pulse * s;
        pts.push({ x: thread.c.x + (thread.rx * k + j) * Math.cos(th), y: thread.c.y + (thread.ry * k + j) * Math.sin(th) });
      }
      ctx.save();
      ctx.lineWidth = pass ? 1.2 : 2; ctx.strokeStyle = rgb(orb.col, 0.85); ctx.globalAlpha = a * (pass ? 0.4 : 0.8);
      ctx.shadowColor = rgb(orb.col, 0.7); ctx.shadowBlur = 8;
      ctx.beginPath(); splinePath(ctx, pts, true); ctx.stroke(); ctx.restore();
    }
    const ph = (thread.ringT * 0.8) % 1; // soft expanding ripple
    ctx.save(); ctx.globalAlpha = a * (1 - ph) * 0.3; ctx.strokeStyle = rgb(orb.col, 1); ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.ellipse(thread.c.x, thread.c.y, thread.rx * (1 + ph * 0.5), thread.ry * (1 + ph * 0.5), 0, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
  }

  function drawThread(now) {
    if (!thread.active || thread.alpha < 0.01) return;
    if (thread.mode === 'ring') { drawRing(now); return; }
    const t = now / 1000; const a = thread.alpha;
    const build = (variant) => {
      const tether = wobbledTether(t, variant);
      const loop = thread.phase === 'fly' ? [] : wobbledLoop(t, variant);
      return loop.length > 1 ? tether.concat(loop.slice(1)) : tether;
    };
    const main = build(0); const sketch = build(1);
    const col = rgb([Math.min(255, orb.col[0] + 50), Math.min(255, orb.col[1] + 50), Math.min(255, orb.col[2] + 50)], 1);
    strokeLine(main, a * 0.22, 8, rgb(orb.col, 1), 0);                      // soft glow
    strokeLine(sketch, a * 0.4, 1.3, col, 0);                               // second, sketchier pass
    strokeLine(main, a * 0.95, 2.3 + (thread.phase === 'done' ? 0.4 * Math.sin(t * 3) : 0), col, 10);
    if (thread.phase !== 'done') { // pen tip
      ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = '#fff'; ctx.shadowColor = rgb(orb.col, 1); ctx.shadowBlur = 12;
      ctx.beginPath(); ctx.arc(thread.tip.x, thread.tip.y, 3.2, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
  }

  /* ───────────────────────── frame loop ───────────────────────── */

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.033, (now - last) / 1000); last = now;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    updateOrb(dt); updateThread(dt);
    drawThread(now);
    drawOrb(dt, now);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  window.OrbFX = {
    setState(s) { if (STYLE[s]) orb.state = s; },
    getState() { return orb.state; },
    guide,
    clearGuide() { if (thread.active) thread.retract = true; },
    clearGuideNow() { thread.active = false; thread.alpha = 0; },
    hitOrb(x, y) { return Math.hypot(x - orb.x, y - orb.y) < orb.R + 12; },
    getOrb() { return { x: orb.x, y: orb.y, r: orb.R }; },
    setOrbTarget(x, y) { orb.tx = clamp(x, orb.R + 4, W - orb.R - 4); orb.ty = clamp(y, orb.R + 4, H - orb.R - 4); },
    snapOrb(x, y) { orb.x = orb.tx = clamp(x, orb.R + 4, W - orb.R - 4); orb.y = orb.ty = clamp(y, orb.R + 4, H - orb.R - 4); orb.vx = orb.vy = 0; },
    setHover(on) { orb.hoverT = on ? 1 : 0; },
    getGuideBox() { return thread.active ? thread.box : null; },
  };
})();
