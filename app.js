(function () {
  'use strict';
  const S = window.TrussSim;
  const $ = id => document.getElementById(id);
  const cv = $('cv'), ctx = cv.getContext('2d');
  let W = 0, H = 0, DPR = 1;

  // ---------- state ----------
  const save = JSON.parse(localStorage.getItem('truss.save') || '{"stars":{},"designs":{}}');
  const persist = () => localStorage.setItem('truss.save', JSON.stringify(save));
  let li = 0, level = S.LEVELS[0], design = null, mat = 'steel';
  let undo = [], redo = [];
  let tool = 'build'; // build | erase
  let preview = null, previewTimer = 0, stressOn = true, soundOn = true;
  let drag = null, hover = null, pointer = { x: 0, y: 0, wx: 0, wy: 0 };
  let sim = null; // running test
  let T = { s: 1, ox: 0, oy: 0 }; // world->screen
  let shake = 0, particles = [], time = 0;
  const memberStats = new Map(); // member obj -> {util,kind}

  // ---------- audio ----------
  let AC = null, master = null, engine = null;
  function audio() {
    if (!soundOn) return null;
    if (!AC) {
      try { AC = new (window.AudioContext || window.webkitAudioContext)(); master = AC.createGain(); master.gain.value = 0.5; master.connect(AC.destination); } catch (e) { return null; }
    }
    if (AC.state === 'suspended') AC.resume();
    return AC;
  }
  function noiseBuf(dur) {
    const b = AC.createBuffer(1, AC.sampleRate * dur, AC.sampleRate), d = b.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return b;
  }
  function blip(freq, dur, type, vol, slide) {
    if (!audio()) return;
    const o = AC.createOscillator(), g = AC.createGain();
    o.type = type || 'sine'; o.frequency.value = freq;
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(20, freq * slide), AC.currentTime + dur);
    g.gain.setValueAtTime(vol || 0.2, AC.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, AC.currentTime + dur);
    o.connect(g); g.connect(master); o.start(); o.stop(AC.currentTime + dur);
  }
  function burst(dur, freq, q, vol, type) {
    if (!audio()) return;
    const s = AC.createBufferSource(); s.buffer = noiseBuf(dur);
    const f = AC.createBiquadFilter(); f.type = type || 'bandpass'; f.frequency.value = freq; f.Q.value = q || 1;
    const g = AC.createGain(); g.gain.setValueAtTime(vol, AC.currentTime); g.gain.exponentialRampToValueAtTime(0.0001, AC.currentTime + dur);
    s.connect(f); f.connect(g); g.connect(master); s.start();
  }
  const sfx = {
    place() { blip(520 + Math.random() * 60, 0.08, 'triangle', 0.15, 0.7); },
    node() { blip(300, 0.05, 'sine', 0.1); },
    erase() { burst(0.12, 800, 2, 0.15); },
    snap() { burst(0.25, 2500, 0.8, 0.8, 'highpass'); blip(110, 0.3, 'sawtooth', 0.25, 0.4); },
    creak() { blip(180 + Math.random() * 120, 0.35, 'sawtooth', 0.04, 1.3 + Math.random() * .5); },
    splash() { burst(0.9, 700, 0.5, 0.7, 'lowpass'); },
    win() { [523, 659, 784, 1047].forEach((f, i) => setTimeout(() => blip(f, 0.4, 'triangle', 0.22), i * 120)); },
    fail() { [330, 277, 220].forEach((f, i) => setTimeout(() => blip(f, 0.4, 'sawtooth', 0.12), i * 160)); },
    engineStart() {
      if (!audio() || engine) return;
      const o = AC.createOscillator(), o2 = AC.createOscillator(), g = AC.createGain();
      o.type = 'sawtooth'; o2.type = 'square'; o.frequency.value = 48; o2.frequency.value = 24; g.gain.value = 0.05;
      const f = AC.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 260;
      o.connect(f); o2.connect(f); f.connect(g); g.connect(master); o.start(); o2.start();
      engine = { o, o2, g };
    },
    engineStop() { if (engine) { try { engine.g.gain.setTargetAtTime(0, AC.currentTime, 0.05); engine.o.stop(AC.currentTime + 0.3); engine.o2.stop(AC.currentTime + 0.3); } catch (e) {} engine = null; } },
    engineRev(v) { if (engine) { engine.o.frequency.value = 40 + v * 12; engine.o2.frequency.value = 20 + v * 6; } },
  };

  // ---------- helpers ----------
  const toS = (x, y) => [x * T.s + T.ox, -y * T.s + T.oy];
  const toW = (px, py) => [(px - T.ox) / T.s, -(py - T.oy) / T.s];
  function layout() {
    DPR = Math.min(2, window.devicePixelRatio || 1);
    W = innerWidth; H = innerHeight;
    cv.width = W * DPR; cv.height = H * DPR;
    const v = level.view;
    const narrow = W < 640; const padTop = narrow ? 112 : 70, padBot = narrow ? 110 : 50;
    const s = Math.min(W / (v.x1 - v.x0), (H - padTop - padBot) / (v.y1 - v.y0));
    T.s = s;
    T.ox = W / 2 - (v.x0 + v.x1) / 2 * s;
    T.oy = padTop + ((H - padTop - padBot) / 2) + (v.y0 + v.y1) / 2 * s;
  }
  addEventListener('resize', layout);

  function snapshot() { return JSON.stringify({ nodes: design.nodes, members: design.members, nextId: design.nextId }); }
  function restore(js) { design = JSON.parse(js); }
  function pushUndo() { undo.push(snapshot()); if (undo.length > 100) undo.shift(); redo = []; }
  function changed() {
    save.designs[level.id] = snapshot(); persist();
    schedulePreview(); updateHud();
  }

  function nodeAt(x, y, tol) {
    tol = tol || 0.01;
    for (const n of design.nodes) if (Math.abs(n.x - x) < tol && Math.abs(n.y - y) < tol) return n;
    return null;
  }
  function inBounds(x, y) { const b = level.bounds; return x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1; }
  function snapPt(wx, wy) { return [Math.round(wx), Math.round(wy)]; }

  function addMember(ax, ay, bx, by, m) {
    // split along any existing nodes lying on the segment
    const pts = [[ax, ay], [bx, by]];
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    for (const n of design.nodes) {
      const t = ((n.x - ax) * dx + (n.y - ay) * dy) / L2;
      if (t > 1e-6 && t < 1 - 1e-6) {
        const px = ax + t * dx, py = ay + t * dy;
        if (Math.hypot(px - n.x, py - n.y) < 1e-6) pts.push([n.x, n.y, t]);
      }
    }
    pts[0][2] = 0; pts[1][2] = 1;
    pts.sort((p, q) => p[2] - q[2]);
    // also split integer points along the line for road so it's usable as deck
    let made = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const na = getNode(pts[i][0], pts[i][1]), nb = getNode(pts[i + 1][0], pts[i + 1][1]);
      const ex = design.members.find(q => (q.a === na.id && q.b === nb.id) || (q.a === nb.id && q.b === na.id));
      if (ex) { if (ex.mat !== m) { ex.mat = m; made++; } continue; }
      design.members.push({ a: na.id, b: nb.id, mat: m }); made++;
    }
    return made;
  }
  function getNode(x, y) {
    let n = nodeAt(x, y);
    if (!n) {
      n = { id: design.nextId++, x, y }; design.nodes.push(n);
      // split any member that passes through the new joint
      const byId = S.nodeMap(design);
      for (const m of design.members.slice()) {
        const A = byId[m.a], B = byId[m.b];
        if (!A || !B || m.a === n.id || m.b === n.id) continue;
        const dx = B.x - A.x, dy = B.y - A.y, L2 = dx * dx + dy * dy;
        const t = ((x - A.x) * dx + (y - A.y) * dy) / L2;
        if (t > 1e-6 && t < 1 - 1e-6 && Math.hypot(A.x + t * dx - x, A.y + t * dy - y) < 1e-6) {
          design.members.splice(design.members.indexOf(m), 1);
          design.members.push({ a: m.a, b: n.id, mat: m.mat }, { a: n.id, b: m.b, mat: m.mat });
        }
      }
    }
    return n;
  }
  function cleanup() {
    // remove loose non-fixed nodes with no members
    const used = new Set();
    for (const m of design.members) { used.add(m.a); used.add(m.b); }
    design.nodes = design.nodes.filter(n => n.fixed || used.has(n.id));
  }

  // member under pointer
  function memberAt(wx, wy, tolPx) {
    const tol = (tolPx || 9) / T.s;
    const byId = S.nodeMap(design);
    let best = null, bd = tol;
    for (const m of design.members) {
      const a = byId[m.a], b = byId[m.b];
      const dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy;
      let t = ((wx - a.x) * dx + (wy - a.y) * dy) / L2; t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(wx - (a.x + t * dx), wy - (a.y + t * dy));
      if (d < bd) { bd = d; best = m; }
    }
    return best;
  }
  function nodeNear(wx, wy, tolPx) {
    const tol = (tolPx || 12) / T.s; let best = null, bd = tol;
    for (const n of design.nodes) { const d = Math.hypot(n.x - wx, n.y - wy); if (d < bd) { bd = d; best = n; } }
    return best;
  }

  // ---------- preview analysis ----------
  function schedulePreview() { clearTimeout(previewTimer); previewTimer = setTimeout(runPreview, 120); }
  function runPreview() {
    if (!design) return;
    const r = S.loadTest(level, design, { full: true, step: 0.5 });
    preview = r;
    memberStats.clear();
    if (r.P) r.P.mem.forEach((e, k) => memberStats.set(e.m, { util: r.maxUtil[k], e }));
    updateStatus();
  }
  function statusText() {
    const r = preview;
    const c = S.cost(design);
    if (!r) return 'Drag to build.';
    if (r.reason === 'gap') return 'Road has a gap — the truck can\'t cross. Lay roadway along the deck line.';
    if (r.reason === 'floating') return 'Some roadway isn\'t connected to the banks.';
    if (r.reason === 'mech') return 'Unstable — the red joint can slide. Triangulate it.';
    if (r.ok) return c > level.budget ? 'Strong enough, but over budget by $' + (c - level.budget) + '.' : 'Holds! Peak stress ' + Math.round(r.worst * 100) + '%. Press Test.';
    return 'Predicted failure: a ' + (r.failKind || 'member') + ' at ' + Math.round(r.failUtil * 100) + '% load. Strengthen the red members.';
  }
  function updateStatus() { if (!sim) $('status').textContent = statusText(); }

  // ---------- HUD ----------
  function buildPalette() {
    const p = $('palette'); p.innerHTML = '';
    level.mats.forEach((k, i) => {
      const m = S.MATS[k];
      const b = document.createElement('button'); b.className = 'mat' + (k === mat ? ' sel' : ''); b.dataset.k = k;
      b.innerHTML = '<i style="background:' + m.color + '"></i><span>' + m.name + '<small>$' + m.price + '/m</small></span><kbd>' + (i + 1) + '</kbd>';
      b.onclick = () => { selectMat(k); };
      p.appendChild(b);
    });
  }
  function selectMat(k) {
    if (!level.mats.includes(k)) return;
    mat = k; tool = 'build';
    for (const b of $('palette').children) b.classList.toggle('sel', b.dataset.k === k);
    updateTool();
  }
  function updateTool() { cv.style.cursor = tool === 'erase' ? 'not-allowed' : 'crosshair'; }
  function starsFor(c) { return c <= level.par[1] ? 3 : c <= level.par[0] ? 2 : c <= level.budget ? 1 : 0; }
  function updateHud() {
    const c = S.cost(design);
    const mx = Math.max(level.budget * 1.1, c);
    const f = $('costfill');
    f.style.width = Math.min(100, c / mx * 100) + '%';
    f.style.background = c > level.budget ? '#d9533f' : c <= level.par[1] ? '#e5c24b' : '#4fb286';
    $('parmark1').style.left = level.par[0] / mx * 100 + '%';
    $('parmark2').style.left = level.par[1] / mx * 100 + '%';
    $('costtxt').textContent = '$' + c.toLocaleString() + ' / $' + level.budget.toLocaleString();
    const st = save.stars[level.id] || 0;
    $('stars').textContent = '★'.repeat(st) + '☆'.repeat(3 - st);
  }

  // ---------- level loading ----------
  function loadLevel(i) {
    li = i; level = S.LEVELS[i];
    const sv = save.designs[level.id];
    design = sv ? JSON.parse(sv) : S.baseDesign(level);
    // ensure anchors (in case of tweaks)
    undo = []; redo = []; sim = null; particles = [];
    if (!level.mats.includes(mat)) mat = level.mats[1] || level.mats[0];
    $('lvlname').textContent = level.id + '. ' + level.name;
    layout(); buildPalette(); updateTool(); runPreview(); updateHud();
    $('status').textContent = level.blurb;
    $('result').classList.add('hidden');
    $('hud').classList.remove('hidden');
    $('btnTest').textContent = 'Test ▶';
  }

  // ---------- input ----------
  function ptr(e) {
    const r = cv.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const [wx, wy] = toW(px, py);
    pointer = { x: px, y: py, wx, wy };
    return pointer;
  }
  cv.addEventListener('contextmenu', e => e.preventDefault());
  cv.addEventListener('pointerdown', e => {
    if (!design) return;
    audio();
    if (sim) { if (sim.done) endSim(); return; }
    cv.setPointerCapture(e.pointerId);
    const p = ptr(e);
    if (tool === 'erase' || e.button === 2) { doErase(p); return; }
    let [sx, sy] = snapPt(p.wx, p.wy);
    const nn = nodeNear(p.wx, p.wy, 14);
    if (nn) { sx = nn.x; sy = nn.y; }
    if (!inBounds(sx, sy)) { return; }
    drag = { x: sx, y: sy, ex: sx, ey: sy };
  });
  cv.addEventListener('pointermove', e => {
    const p = ptr(e);
    if (drag) {
      let [sx, sy] = snapPt(p.wx, p.wy);
      const nn = nodeNear(p.wx, p.wy, 14);
      if (nn) { sx = nn.x; sy = nn.y; }
      drag.ex = sx; drag.ey = sy;
    }
    hover = null;
    if (design && !sim) {
      const n = nodeNear(p.wx, p.wy, 14);
      if (n) hover = { node: n };
      else { const m = memberAt(p.wx, p.wy); if (m) hover = { member: m }; }
    }
    updateTip(e);
  });
  cv.addEventListener('pointerup', e => {
    if (!drag) return;
    const d = drag; drag = null;
    if (d.ex === d.x && d.ey === d.y) return;
    if (!inBounds(d.ex, d.ey)) { toast('Out of the build area.'); return; }
    const m = S.MATS[mat];
    if (m.road) {
      if (d.y !== level.roadY || d.ey !== level.roadY) { toast('Roadway must lie on the road line.'); return; }
      if (Math.min(d.x, d.ex) < level.roadX0 || Math.max(d.x, d.ex) > level.roadX1) { toast('Roadway only spans the gap.'); return; }
    }
    if (!m.road && d.y === level.roadY && d.ey === level.roadY && false) return;
    const len = Math.hypot(d.ex - d.x, d.ey - d.y);
    if (len > 12) { toast('Members are at most 12 m long.'); return; }
    pushUndo();
    const made = addMember(d.x, d.y, d.ex, d.ey, mat);
    if (made) { sfx.place(); changed(); } else undo.pop();
  });
  function doErase(p) {
    const n = nodeNear(p.wx, p.wy, 12);
    if (n && !n.fixed) {
      pushUndo();
      design.members = design.members.filter(m => m.a !== n.id && m.b !== n.id);
      design.nodes = design.nodes.filter(q => q !== n);
      cleanup(); sfx.erase(); changed(); return;
    }
    const m = memberAt(p.wx, p.wy, 10);
    if (m) {
      pushUndo();
      design.members = design.members.filter(q => q !== m);
      cleanup(); sfx.erase(); changed();
    }
  }
  function doUndo() { if (sim || !undo.length) return; redo.push(snapshot()); restore(undo.pop()); changed(); }
  function doRedo() { if (sim || !redo.length) return; undo.push(snapshot()); restore(redo.pop()); changed(); }
  addEventListener('keydown', e => {
    if (!design || $('hud').classList.contains('hidden')) return;
    const k = e.key.toLowerCase();
    if (k >= '1' && k <= '9') { const m = level.mats[+k - 1]; if (m) selectMat(m); }
    else if (k === 'e') { tool = tool === 'erase' ? 'build' : 'erase'; updateTool(); toast(tool === 'erase' ? 'Erase: click a member or joint' : 'Build'); }
    else if (k === ' ') { e.preventDefault(); startTest(); }
    else if (k === 'z') { e.shiftKey ? doRedo() : doUndo(); }
    else if (k === 's') toggleStress();
    else if (k === 'escape') { if (sim) endSim(); drag = null; }
  });
  function toggleStress() { stressOn = !stressOn; $('btnStress').classList.toggle('on', stressOn); }
  $('btnStress').onclick = toggleStress;
  $('btnSound').onclick = () => { soundOn = !soundOn; $('btnSound').classList.toggle('on', soundOn); if (!soundOn) sfx.engineStop(); };
  $('btnUndo').onclick = doUndo; $('btnRedo').onclick = doRedo;
  $('btnClear').onclick = () => { if (sim) return; pushUndo(); design = S.baseDesign(level); changed(); };
  $('btnTest').onclick = () => { sim ? endSim() : startTest(); };
  $('btnMenu').onclick = () => { if (sim) endSim(); showLevels(); };
  let toastT = 0;
  function toast(t) { $('status').textContent = t; clearTimeout(toastT); toastT = setTimeout(updateStatus, 2400); }

  function updateTip(e) {
    const tip = $('tip');
    if (!hover || !hover.member || drag) { tip.classList.add('hidden'); return; }
    const st = memberStats.get(hover.member);
    const m = S.MATS[hover.member.mat];
    const byId = S.nodeMap(design);
    const L = S.dist(byId[hover.member.a], byId[hover.member.b]);
    let h = '<b>' + m.name + '</b> · ' + L.toFixed(1) + ' m · $' + Math.round(L * m.price);
    if (st) {
      const cap = st.e.cap;
      h += '<br>peak load ' + Math.round(st.util * 100) + '%';
      if (!m.tensionOnly && cap.buckles) h += '<br>buckles at ' + Math.round(cap.C / 1000) + ' kN';
    }
    tip.innerHTML = h; tip.classList.remove('hidden');
    tip.style.left = Math.min(W - 180, e.clientX + 14) + 'px'; tip.style.top = (e.clientY + 14) + 'px';
  }

  // ---------- test run ----------
  function startTest() {
    if (sim) return;
    const c = S.cost(design);
    const r = S.loadTest(level, design, { full: false, step: 0.25 });
    if (r.reason === 'gap' || r.reason === 'floating') { toast('The road has a gap. Lay roadway between the banks.'); flashGap(r.gapAt); return; }
    if (r.reason === 'mech') { toast('Unstable structure — the red joint can move. Add a diagonal.'); mechFlash = { node: r.mechNode, t: 2.5, P: r.P }; return; }
    sim = { r, cost: c, t: 0, phase: 'run', frames: r.frames, step: 0.25, x0: level.roadX0 - level.truck.length - 1, speed: 5, scale: 1, done: false };
    // choose displacement scale
    let md = 0.001;
    for (const f of r.frames) for (const d of f.disp) md = Math.max(md, Math.hypot(d[0], d[1]));
    sim.scale = Math.max(1, Math.min(60, 0.6 / md));
    sim.failFrame = r.failFrame;
    $('btnTest').textContent = 'Stop ■';
    $('status').textContent = level.truck.name + ' (' + level.truck.weight + ' t) crossing…';
    sfx.engineStart();
  }
  let mechFlash = null, gapFlash = null;
  function flashGap(x) { gapFlash = { x, t: 2 }; }

  function endSim() {
    sim = null; sfx.engineStop();
    $('btnTest').textContent = 'Test ▶';
    $('result').classList.add('hidden');
    updateStatus();
  }

  function simStep(dt) {
    const s = sim; if (!s || s.done) return;
    s.t += dt;
    const r = s.r;
    if (s.phase === 'run') {
      const x = s.x0 + s.t * s.speed;
      const fi = (x - s.x0) / s.step;
      s.truckX = x;
      const i0 = Math.max(0, Math.min(s.frames.length - 1, Math.floor(fi)));
      const i1 = Math.min(s.frames.length - 1, i0 + 1);
      s.fa = fi - Math.floor(fi); s.i0 = i0; s.i1 = i1;
      sfx.engineRev(s.speed);
      const fr = s.frames[i0];
      let mu = 0; for (const u of fr.util) mu = Math.max(mu, u);
      if (mu > 0.75 && Math.random() < dt * 4 * mu) sfx.creak();
      if (r.failMember && i0 >= s.failFrame) { beginCollapse(); return; }
      if (i0 >= s.frames.length - 1 || fi >= s.frames.length - 1) { finishRun(true); }
    } else if (s.phase === 'collapse') {
      collapseStep(dt);
    }
  }

  // verlet collapse
  function beginCollapse() {
    const s = sim, r = s.r, P = r.P;
    s.phase = 'collapse'; s.ct = 0;
    const fr = s.frames[s.failFrame];
    s.pts = P.nodes.map((n, i) => {
      const d = fr.disp[i]; const x = n.x + d[0] * s.scale, y = n.y + d[1] * s.scale;
      return { x, y, px: x, py: y, fixed: !!n.fixed || !P.reach[i] && false };
    });
    s.broken = new Set();
    P.mem.forEach((e, k) => { if (fr.util[k] > 1) s.broken.add(k); });
    s.cons = P.mem.map((e, k) => ({ a: e.ia, b: e.ib, L: e.L, k, rope: e.mat.tensionOnly }));
    s.axle = level.truck.axles.map((a, j) => ({ x: s.truckX - a, y: level.roadY + 0.4, vy: 0, vx: s.speed, ground: true }));
    shake = 1; sfx.snap(); sfx.engineStop(); sfx.fail();
    for (const k of s.broken) {
      const e = P.mem[k], a = s.pts[e.ia], b = s.pts[e.ib];
      for (let i = 0; i < 14; i++) particles.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, vx: (Math.random() - .5) * 8, vy: Math.random() * 6, life: 1 + Math.random(), c: e.mat.color, sz: 2 + Math.random() * 3 });
    }
    $('status').textContent = 'CRACK! ' + (r.failKind === 'buckle' ? 'A compression member buckled.' : r.failKind === 'snap' ? 'A tension member snapped.' : 'A member crushed.');
  }
  function deckYAt(s, x) {
    const P = s.r.P;
    let best = null;
    for (const rd of P.roads) {
      const k = P.mem.indexOf(rd.e);
      if (s.broken.has(k)) continue;
      const a = s.pts[rd.left], b = s.pts[rd.right];
      if (x >= a.x && x <= b.x && b.x > a.x) { const t = (x - a.x) / (b.x - a.x); const y = a.y + t * (b.y - a.y); if (best === null || y > best) best = y; }
    }
    return best;
  }
  function collapseStep(dt) {
    const s = sim; s.ct += dt;
    const sub = 4, h = Math.min(dt, 0.033) / sub;
    for (let it = 0; it < sub; it++) {
      for (const p of s.pts) {
        if (p.fixed) continue;
        const vx = (p.x - p.px) * 0.995, vy = (p.y - p.py) * 0.995;
        p.px = p.x; p.py = p.y; p.x += vx; p.y += vy - 9.8 * h * h;
      }
      for (let k = 0; k < 6; k++) {
        for (const c of s.cons) {
          if (s.broken.has(c.k)) continue;
          const a = s.pts[c.a], b = s.pts[c.b];
          const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1e-6;
          if (c.rope && d < c.L) continue;
          const diff = (d - c.L) / d;
          const fa = a.fixed || !s.r.P.reach[c.a] && false ? 0 : 1, fb = b.fixed ? 0 : 1;
          const tw = fa + fb; if (!tw) continue;
          a.x += dx * diff * fa / tw; a.y += dy * diff * fa / tw;
          b.x -= dx * diff * fb / tw; b.y -= dy * diff * fb / tw;
          // break overstretched (collapse is violent)
          if (Math.abs(d - c.L) > c.L * 0.5) s.broken.add(c.k);
        }
      }
      // axles
      for (const ax of s.axle) {
        const dy = deckYAt(s, ax.x);
        if (ax.x <= level.roadX0 - 0.0 && ax.vy === 0 && ax.ground) { ax.y = level.roadY; ax.x += ax.vx * h; continue; }
        const floorY = ax.x < level.roadX0 || ax.x > level.roadX1 ? level.roadY : dy;
        ax.x += ax.vx * h * 0.7;
        if (floorY !== null && floorY !== undefined && ax.y <= floorY + 0.02 && ax.vy <= 0.5) { ax.y = floorY; ax.vy = 0; ax.ground = true; }
        else { ax.ground = false; ax.vy -= 9.8 * h; ax.y += ax.vy * h; if (floorY !== null && floorY !== undefined && ax.y < floorY) { ax.y = floorY; ax.vy = 0; } }
        if (ax.y < level.water + 0.5 && !ax.splashed) { ax.splashed = true; sfx.splash(); for (let i = 0; i < 30; i++) particles.push({ x: ax.x, y: level.water + 0.5, vx: (Math.random() - .5) * 6, vy: 3 + Math.random() * 6, life: 1.2, c: '#cfe8ff', sz: 3 }); }
      }
    }
    // free node splash
    for (const p of s.pts) {
      if (p.y < level.water && !p.splashed && !p.fixed) { p.splashed = true; if (Math.random() < 0.3) { sfx.splash(); } }
      if (p.y < level.water - 2) { p.px = p.x; p.py = p.y; }
    }
    if (s.ct > 3.5 && !s.done) finishRun(false);
  }

  function finishRun(ok) {
    const s = sim; s.done = true; sfx.engineStop();
    const c = s.cost;
    const over = c > level.budget;
    let title, body, stars = 0;
    if (!ok) { title = 'The bridge failed'; body = 'A ' + (s.r.failKind === 'buckle' ? 'compression member buckled' : s.r.failKind === 'snap' ? 'tension member snapped' : 'member crushed') + ' under the ' + level.truck.name.toLowerCase() + '. Keep building and try again — the stress colours show where it was weakest.'; }
    else if (over) { title = 'Strong, but too expensive'; body = 'It held, but costs $' + c.toLocaleString() + ' against a budget of $' + level.budget.toLocaleString() + '. Trim the fat — peak stress was only ' + Math.round(s.r.worst * 100) + '%.'; sfx.fail(); }
    else {
      stars = starsFor(c);
      title = stars === 3 ? 'Beautiful.' : 'It holds!';
      body = 'Cost $' + c.toLocaleString() + ' · peak stress ' + Math.round(s.r.worst * 100) + '% · max sag ' + (s.r.maxDefl * 1000).toFixed(0) + ' mm.' + (stars < 3 ? ' Par for 3 stars is $' + level.par[1].toLocaleString() + '.' : ' Par beaten.');
      sfx.win();
      if (stars > (save.stars[level.id] || 0)) { save.stars[level.id] = stars; persist(); }
      updateHud();
    }
    $('rtitle').textContent = title; $('rbody').textContent = body;
    $('rstars').textContent = ok && !over ? '★'.repeat(stars) + '☆'.repeat(3 - stars) : '';
    $('rNext').classList.toggle('hidden', !(ok && !over && li + 1 < S.LEVELS.length));
    setTimeout(() => { if (sim && sim.done) $('result').classList.remove('hidden'); }, ok ? 500 : 900);
  }
  $('rRetry').onclick = endSim;
  $('rNext').onclick = () => { endSim(); loadLevel(li + 1); };

  // ---------- rendering ----------
  function rr(x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

  function stressColor(u, tension) {
    u = Math.min(1.2, u);
    // blue (tension) / red (compression), saturating with load, white-hot when over
    const t = Math.min(1, u);
    const base = tension ? [70, 150, 255] : [255, 90, 70];
    const lo = [150, 160, 170];
    const c = lo.map((v, i) => Math.round(v + (base[i] - v) * Math.min(1, t * 1.4)));
    if (u > 0.95) return '#ffffff';
    return 'rgb(' + c.join(',') + ')';
  }

  function drawScene() {
    const v = level.view;
    // sky
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#6fa6d8'); g.addColorStop(0.6, '#cfe3f0'); g.addColorStop(1, '#e8eef0');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    // distant hills
    ctx.fillStyle = '#9db8b0';
    ctx.beginPath(); ctx.moveTo(0, H);
    for (let x = 0; x <= W; x += 20) { const y = toS(0, level.roadY - 4)[1] - 30 - 25 * Math.sin(x * 0.012 + 1) - 14 * Math.sin(x * 0.031); ctx.lineTo(x, y); }
    ctx.lineTo(W, H); ctx.fill();
    ctx.fillStyle = '#7fa08f';
    ctx.beginPath(); ctx.moveTo(0, H);
    for (let x = 0; x <= W; x += 20) { const y = toS(0, level.roadY - 4)[1] + 5 - 18 * Math.sin(x * 0.02 + 3) - 9 * Math.sin(x * 0.05); ctx.lineTo(x, y); }
    ctx.lineTo(W, H); ctx.fill();
    // water
    const wy = toS(0, level.water)[1];
    ctx.fillStyle = '#2d6e9c'; ctx.fillRect(0, wy, W, H - wy);
    ctx.strokeStyle = '#7fb8dc'; ctx.lineWidth = 2; ctx.beginPath();
    for (let x = 0; x <= W; x += 8) { const y = wy + Math.sin(x * 0.04 + time * 1.5) * 2 + Math.sin(x * 0.013 - time) * 2; x ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
    ctx.stroke();
    // cliffs: left up to x=0, right from roadX1
    const ry = toS(0, level.roadY)[1];
    drawCliff(true); drawCliff(false);
    // pier for level 4
    for (const a of level.anchors) if (a[0] > 0 && a[0] < level.roadX1) { drawPier(); break; }
    // build area outline
    if (!sim) {
      const b = level.bounds, p0 = toS(b.x0, b.y1), p1 = toS(b.x1, b.y0);
      ctx.setLineDash([6, 6]); ctx.strokeStyle = '#ffffff55'; ctx.lineWidth = 1; ctx.strokeRect(p0[0], p0[1], p1[0] - p0[0], p1[1] - p0[1]); ctx.setLineDash([]);
      // grid dots
      ctx.fillStyle = '#ffffff40';
      for (let x = Math.ceil(b.x0); x <= b.x1; x++) for (let y = Math.ceil(b.y0); y <= b.y1; y++) {
        const [sx, sy] = toS(x, y); ctx.fillRect(sx - 1, sy - 1, 2, 2);
      }
    }
    // road line hint
    const [lx] = toS(level.roadX0, 0), [rx] = toS(level.roadX1, 0);
    ctx.strokeStyle = '#ffd45e88'; ctx.setLineDash([4, 6]); ctx.lineWidth = 1.5;
    if (!sim) { ctx.beginPath(); ctx.moveTo(lx, ry); ctx.lineTo(rx, ry); ctx.stroke(); }
    ctx.setLineDash([]);
  }
  function earthPath(left) {
    const ry = toS(0, level.roadY)[1];
    const x = left ? toS(level.roadX0, 0)[0] : toS(level.roadX1, 0)[0];
    const edge = left ? 0 : W;
    ctx.beginPath();
    ctx.moveTo(edge, ry); ctx.lineTo(x, ry);
    // rugged face
    const n = 14, bottom = H + 10;
    for (let i = 1; i <= n; i++) {
      const t = i / n, y = ry + (bottom - ry) * t;
      const wob = (Math.sin(i * 12.9898) * 43758.5453 % 1) * 6;
      ctx.lineTo(x + (left ? -1 : 1) * (Math.abs(wob) + 2 + Math.sin(t * 7) * 3) * T.s / 14, y);
    }
    ctx.lineTo(edge, bottom); ctx.closePath();
  }
  function drawCliff(left) {
    earthPath(left);
    const g = ctx.createLinearGradient(0, toS(0, 0)[1], 0, H);
    g.addColorStop(0, '#6a5337'); g.addColorStop(1, '#3d2f20');
    ctx.fillStyle = g; ctx.fill();
    // grass lip
    const ry = toS(0, level.roadY)[1], x = left ? toS(level.roadX0, 0)[0] : toS(level.roadX1, 0)[0];
    ctx.fillStyle = '#6e9a4b';
    const gw = left ? x : W - x;
    ctx.fillRect(left ? 0 : x, ry, gw, Math.max(4, T.s * 0.2));
    // strata
    ctx.strokeStyle = '#00000022'; ctx.lineWidth = 1;
    for (let i = 1; i < 14; i++) { const y = ry + i * T.s * 1.1; ctx.beginPath(); ctx.moveTo(left ? 0 : x, y); ctx.lineTo(left ? x : W, y + (i % 2 ? 4 : -3)); ctx.stroke(); }
  }
  function drawPier() {
    const cx = toS(level.roadX1 / 2, 0)[0], top = toS(0, Math.max(...level.anchors.filter(q => q[0] > 0 && q[0] < level.roadX1).map(q => q[1])) - 0.4)[1], bot = toS(0, level.water - 4)[1];
    ctx.fillStyle = '#6a5337';
    const w = T.s * 3.4;
    ctx.beginPath(); ctx.moveTo(cx - w / 2, top); ctx.lineTo(cx + w / 2, top); ctx.lineTo(cx + w * 0.7, bot); ctx.lineTo(cx - w * 0.7, bot); ctx.fill();
    ctx.fillStyle = '#7a6444'; ctx.fillRect(cx - w * .6, top - 4, w * 1.2, 8);
  }

  function nodePos(i, frame, scale) {
    const n = design.nodes[i];
    return [n.x, n.y];
  }

  function drawBridge() {
    const byId = S.nodeMap(design);
    // bridge state source
    let pos;           // id -> [x,y]
    let broken = null, P = sim ? sim.r.P : null;
    const ids = design.nodes;
    pos = {};
    if (sim && sim.phase === 'collapse') {
      P.nodes.forEach((n, i) => pos[n.id] = [sim.pts[i].x, sim.pts[i].y]);
      broken = sim.broken;
    } else if (sim && sim.frames.length) {
      const fa = sim.fa || 0, f0 = sim.frames[sim.i0 || 0], f1 = sim.frames[sim.i1 || 0];
      P.nodes.forEach((n, i) => { const dx = f0.disp[i][0] + (f1.disp[i][0] - f0.disp[i][0]) * fa, dy = f0.disp[i][1] + (f1.disp[i][1] - f0.disp[i][1]) * fa; pos[n.id] = [n.x + dx * sim.scale, n.y + dy * sim.scale]; });
    } else for (const n of ids) pos[n.id] = [n.x, n.y];
    for (const n of ids) if (!pos[n.id]) pos[n.id] = [n.x, n.y];

    // order: road last? draw cables, then compression members, then road
    const order = { cable: 0, wood: 1, steel: 2, heavy: 3, road: 4 };
    const mems = design.members.slice().sort((a, b) => order[a.mat] - order[b.mat]);
    const utilOf = m => {
      if (sim && sim.frames.length && sim.phase === 'run') {
        const k = P.mem.findIndex(e => e.m === m);
        if (k < 0) return null;
        const f = sim.frames[sim.i0 || 0];
        return { u: Math.abs(f.util[k]), N: f.N[k] };
      }
      if (sim && sim.phase === 'collapse') return null;
      const st = memberStats.get(m); if (!st) return null;
      return { u: st.util, N: null, peak: true, e: st.e };
    };
    for (const m of mems) {
      const A = pos[m.a], B = pos[m.b]; if (!A || !B) continue;
      const k = P ? P.mem.findIndex(e => e.m === m) : -1;
      if (sim && sim.phase === 'collapse' && k >= 0 && sim.broken.has(k)) {
        // draw as two stubs
        drawMember(m, A, B, null, 0.5, true); continue;
      }
      drawMember(m, A, B, utilOf(m), 1, false);
    }
    // nodes
    for (const n of ids) {
      const [x, y] = toS(pos[n.id][0], pos[n.id][1]);
      ctx.beginPath(); ctx.arc(x, y, n.fixed ? T.s * 0.28 : Math.max(3, T.s * 0.2), 0, 7);
      ctx.fillStyle = n.fixed ? '#4b4f57' : '#e4e8ee'; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = '#1b2330'; ctx.stroke();
      if (!n.fixed) { ctx.beginPath(); ctx.arc(x, y, Math.max(1.2, T.s * 0.06), 0, 7); ctx.fillStyle = '#1b2330'; ctx.fill(); }
    }
    if (hover && hover.node && !sim) { const [x, y] = toS(hover.node.x, hover.node.y); ctx.beginPath(); ctx.arc(x, y, T.s * 0.42, 0, 7); ctx.strokeStyle = '#ffd45e'; ctx.lineWidth = 2; ctx.stroke(); }
    return pos;
  }
  function drawMember(m, A, B, us, alpha, stub) {
    const mm = S.MATS[m.mat];
    const [ax, ay] = toS(A[0], A[1]), [bx, by] = toS(B[0], B[1]);
    ctx.globalAlpha = alpha;
    let w = m.mat === 'road' ? T.s * 0.28 : m.mat === 'heavy' ? T.s * 0.3 : m.mat === 'cable' ? Math.max(1.5, T.s * 0.07) : m.mat === 'steel' ? T.s * 0.18 : T.s * 0.2;
    let col = mm.color;
    if (stressOn && us && m.mat !== 'road') {
      let tens;
      if (us.N !== null) tens = us.N >= 0; else tens = us.e.mat.tensionOnly ? true : true; // peak: unknown sign; use dominant sign below
      col = stressColor(us.u, us.N !== null ? tens : peakIsTension(m));
    } else if (stressOn && us && m.mat === 'road') {
      col = us.u > 0.95 ? '#fff' : '#3b3f46';
    }
    ctx.lineCap = 'butt';
    if (stub) {
      const mx = (ax + bx) / 2, my = (ay + by) / 2;
      ctx.lineWidth = w; ctx.strokeStyle = mm.color;
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(ax + (mx - ax) * 0.8, ay + (my - ay) * 0.8); ctx.moveTo(bx, by); ctx.lineTo(bx + (mx - bx) * 0.8, by + (my - by) * 0.8); ctx.stroke();
    } else {
      if (m.mat !== 'cable') { ctx.lineWidth = w + 3; ctx.strokeStyle = '#1b2330'; ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke(); }
      ctx.lineWidth = w; ctx.strokeStyle = col;
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
      if (m.mat === 'road') { ctx.lineWidth = Math.max(1, w * 0.12); ctx.strokeStyle = '#ffd45e'; ctx.setLineDash([T.s * .3, T.s * .3]); ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke(); ctx.setLineDash([]); }
      if (m.mat === 'heavy' || m.mat === 'steel') { ctx.lineWidth = Math.max(1, w * 0.18); ctx.strokeStyle = '#ffffff55'; ctx.beginPath(); ctx.moveTo(ax, ay - w * 0.25); ctx.lineTo(bx, by - w * 0.25); ctx.stroke(); }
    }
    ctx.globalAlpha = 1;
  }
  // sign of dominant peak force for stress colouring in preview
  function peakIsTension(m) {
    const st = memberStats.get(m);
    if (!st || !preview) return true;
    const k = preview.P.mem.findIndex(e => e.m === m);
    let sum = 0;
    for (const f of preview.frames) sum += f.N[k] * Math.abs(f.util[k]);
    // use the frame of maximum utilisation
    let mu = -1, sg = 1;
    for (const f of preview.frames) if (f.util[k] > mu) { mu = f.util[k]; sg = f.N[k] >= 0; }
    return sg;
  }

  function truckPoseDraw(pos) {
    if (!sim) return;
    const tr = level.truck;
    let axl;
    if (sim.phase === 'collapse') axl = sim.axle.map(a => [a.x, a.y]);
    else {
      const x = sim.truckX;
      axl = tr.axles.map(a => {
        const ax = x - a;
        return [ax, roadHeight(pos, ax)];
      });
    }
    // axles: [front (x), rear (x - a)]
    const f = axl[0], r = axl[axl.length - 1];
    const ang = Math.atan2(f[1] - r[1], f[0] - r[0]);
    const [fx, fy] = toS(f[0], f[1]), [rx, ry] = toS(r[0], r[1]);
    const cx = (fx + rx) / 2, cy = (fy + ry) / 2;
    ctx.save();
    ctx.translate(cx, cy); ctx.rotate(-ang);
    const sc = T.s, len = Math.hypot(fx - rx, fy - ry);
    const hw = len / 2;
    const lorry = tr.weight >= 8;
    // body
    const bodyH = sc * (lorry ? 1.8 : 1.4), wheelR = sc * 0.38;
    ctx.fillStyle = '#c24f2d'; // chassis
    ctx.fillRect(-hw - sc * 0.9, -wheelR * 1.2 - sc * 0.15, len + sc * 1.8, sc * 0.3);
    // load area
    ctx.fillStyle = level.id >= 4 ? '#6b6e73' : tr.weight >= 8 ? '#d9a02b' : '#e9edf2';
    rr(-hw - sc * 0.85, -wheelR * 1.2 - bodyH, len + sc * 0.6 - sc * 0.05, bodyH - sc * 0.1, 4); ctx.fill();
    ctx.strokeStyle = '#1b2330'; ctx.lineWidth = 2; ctx.stroke();
    if (level.id === 5) { // gravel pile
      ctx.fillStyle = '#9a8f7c'; ctx.beginPath(); ctx.moveTo(-hw - sc * 0.7, -wheelR * 1.2 - bodyH); for (let i = 0; i <= 8; i++) ctx.lineTo(-hw - sc * 0.7 + i * (len + sc * .3) / 8, -wheelR * 1.2 - bodyH - sc * (0.15 + 0.25 * Math.sin(i * 1.7))); ctx.lineTo(hw - sc * 0.4, -wheelR * 1.2 - bodyH); ctx.fill();
    }
    // cab
    ctx.fillStyle = '#2f6fb8';
    rr(hw - sc * 0.05, -wheelR * 1.2 - bodyH * 0.9, sc * 1.1, bodyH * 0.9 - sc * 0.1, 4); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#bfe3ff'; rr(hw + sc * 0.3, -wheelR * 1.2 - bodyH * 0.8, sc * 0.6, bodyH * 0.4, 3); ctx.fill();
    // wheels
    ctx.restore();
    for (const a of axl) {
      const [wx, wy] = toS(a[0], a[1]);
      ctx.save(); ctx.translate(wx, wy - wheelR); ctx.rotate((sim.truckX || 0) * 1.6 * (sim.phase === 'run' ? 1 : 0));
      ctx.fillStyle = '#1a1a1a'; ctx.beginPath(); ctx.arc(0, 0, wheelR, 0, 7); ctx.fill();
      ctx.fillStyle = '#9aa3ad'; ctx.beginPath(); ctx.arc(0, 0, wheelR * .5, 0, 7); ctx.fill();
      ctx.fillStyle = '#333'; ctx.fillRect(-wheelR * .5, -1.5, wheelR, 3);
      ctx.restore();
    }
  }
  function roadHeight(pos, x) {
    if (x <= level.roadX0 || x >= level.roadX1) return level.roadY;
    const P = sim.r.P;
    for (const rd of P.roads) {
      if (x >= rd.x0 && x <= rd.x1) {
        const a = pos[P.nodes[rd.left].id], b = pos[P.nodes[rd.right].id];
        const t = (x - rd.x0) / (rd.x1 - rd.x0);
        return a[1] + (b[1] - a[1]) * t;
      }
    }
    return level.roadY;
  }

  function drawOverlays() {
    // ghost line while dragging
    if (drag && !sim) {
      const [ax, ay] = toS(drag.x, drag.y), [bx, by] = toS(drag.ex, drag.ey);
      const mm = S.MATS[mat];
      ctx.globalAlpha = 0.75; ctx.lineWidth = mat === 'cable' ? 2 : T.s * 0.2; ctx.strokeStyle = mm.color; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke(); ctx.globalAlpha = 1; ctx.lineCap = 'butt';
      const L = Math.hypot(drag.ex - drag.x, drag.ey - drag.y);
      if (L > 0) {
        ctx.fillStyle = '#10161f'; const label = L.toFixed(1) + ' m · $' + Math.round(L * mm.price);
        ctx.font = '13px system-ui'; const tw = ctx.measureText(label).width;
        rr((ax + bx) / 2 - tw / 2 - 6, (ay + by) / 2 - 24, tw + 12, 20, 6); ctx.fill();
        ctx.fillStyle = '#fff'; ctx.fillText(label, (ax + bx) / 2 - tw / 2, (ay + by) / 2 - 9);
      }
      ctx.beginPath(); ctx.arc(bx, by, T.s * 0.3, 0, 7); ctx.strokeStyle = '#ffd45e'; ctx.lineWidth = 2; ctx.stroke();
    } else if (!sim && !drag && tool === 'build' && pointer && design) {
      const [sx, sy] = snapPt(pointer.wx, pointer.wy);
      if (inBounds(sx, sy) && !('ontouchstart' in window)) { const [x, y] = toS(sx, sy); ctx.beginPath(); ctx.arc(x, y, 4, 0, 7); ctx.fillStyle = '#ffd45e'; ctx.fill(); }
    }
    if (mechFlash) {
      const n = mechFlash.P.nodes[mechFlash.node];
      if (n) { const [x, y] = toS(n.x, n.y); ctx.beginPath(); ctx.arc(x, y, T.s * (0.5 + 0.25 * Math.sin(time * 10)), 0, 7); ctx.strokeStyle = '#ff4d3a'; ctx.lineWidth = 4; ctx.stroke(); }
    }
    if (!sim && preview && preview.reason === 'mech' && preview.P && preview.mechNode >= 0) {
      const n = preview.P.nodes[preview.mechNode];
      if (n) { const [x, y] = toS(n.x, n.y); ctx.beginPath(); ctx.arc(x, y, T.s * (0.45 + 0.15 * Math.sin(time * 6)), 0, 7); ctx.strokeStyle = '#ff4d3a'; ctx.lineWidth = 3; ctx.stroke(); }
    }
    if (gapFlash) {
      const [x, y] = toS(gapFlash.x, level.roadY);
      ctx.fillStyle = '#ff4d3a'; ctx.globalAlpha = 0.5 + 0.5 * Math.sin(time * 12);
      ctx.beginPath(); ctx.moveTo(x, y - T.s * .4); ctx.lineTo(x - T.s * .5, y - T.s * 1.4); ctx.lineTo(x + T.s * .5, y - T.s * 1.4); ctx.fill(); ctx.globalAlpha = 1;
    }
    // particles
    for (const p of particles) {
      const [x, y] = toS(p.x, p.y); ctx.globalAlpha = Math.max(0, Math.min(1, p.life)); ctx.fillStyle = p.c; ctx.fillRect(x, y, p.sz, p.sz); ctx.globalAlpha = 1;
    }
    // stress legend
    if (stressOn && !sim && W >= 640) {
      const x = W - 138, y = H - 40;
      const g = ctx.createLinearGradient(x, 0, x + 120, 0);
      g.addColorStop(0, '#96a0aa'); g.addColorStop(1, '#fff');
      ctx.fillStyle = '#18202ccc'; rr(x - 8, y - 20, 136, 40, 8); ctx.fill();
      ctx.font = '11px system-ui'; ctx.fillStyle = '#fff';
      ctx.fillText('peak load', x, y - 6);
      ctx.fillStyle = '#6db6ff'; ctx.fillRect(x, y + 2, 38, 8); ctx.fillStyle = '#ff7a66'; ctx.fillRect(x + 40, y + 2, 38, 8); ctx.fillStyle = '#fff'; ctx.fillRect(x + 80, y + 2, 38, 8);
      ctx.fillStyle = '#10161f'; ctx.font = '8px system-ui'; ctx.fillText('pull', x + 10, y + 9); ctx.fillText('push', x + 50, y + 9); ctx.fillText('100%', x + 92, y + 9);
    }
  }

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000); last = now; time += dt;
    if (design) {
      if (sim) simStep(dt);
      if (mechFlash) { mechFlash.t -= dt; if (mechFlash.t < 0) mechFlash = null; }
      if (gapFlash) { gapFlash.t -= dt; if (gapFlash.t < 0) gapFlash = null; }
      for (const p of particles) { p.x += p.vx * dt; p.y += p.vy * dt; p.vy -= 9 * dt; p.life -= dt; }
      particles = particles.filter(p => p.life > 0);
      shake = Math.max(0, shake - dt * 2);
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      ctx.save();
      if (shake > 0) ctx.translate((Math.random() - .5) * shake * 8, (Math.random() - .5) * shake * 8);
      drawScene();
      const pos = drawBridge();
      truckPoseDraw(pos);
      drawOverlays();
      ctx.restore();
    } else {
      // title backdrop: slow demo scene
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      if (!level) level = S.LEVELS[0];
      if (!T.s || T.s === 1) layout();
      design = demoDesign();
      drawScene(); drawBridge();
      design = null;
    }
    requestAnimationFrame(frame);
  }

  let demo = null;
  function demoDesign() {
    if (demo) return demo;
    const d = S.baseDesign(S.LEVELS[0]); let id = 50; const add = (x, y) => { d.nodes.push({ id: id, x, y }); return id++; };
    const n2 = add(2, 0), n4 = add(4, 0), n6 = add(6, 0), t3 = add(3, 3), t5 = add(5, 3);
    const s = [1, n2, n4, n6, 2]; for (let i = 0; i < 4; i++) d.members.push({ a: s[i], b: s[i + 1], mat: 'road' });
    for (const [a, b] of [[1, t3], [n2, t3], [n4, t3], [n4, t5], [n6, t5], [2, t5], [t3, t5]]) d.members.push({ a, b, mat: 'steel' });
    return demo = d;
  }
  // ---------- menus ----------
  function showLevels() {
    const grid = $('lvlgrid'); grid.innerHTML = '';
    S.LEVELS.forEach((L, i) => {
      const b = document.createElement('button'); b.className = 'lv';
      const unlocked = i === 0 || (save.stars[S.LEVELS[i - 1].id] || 0) > 0 || (save.stars[L.id] || 0) > 0 || location.search.includes('unlock');
      if (!unlocked) b.classList.add('locked');
      const st = save.stars[L.id] || 0;
      b.innerHTML = '<b>' + L.id + '</b>' + L.name + '<span>' + L.W + ' m span · ' + L.truck.weight + ' t · $' + L.budget.toLocaleString() + '</span><span class="st">' + '★'.repeat(st) + '☆'.repeat(3 - st) + '</span>';
      b.onclick = () => { $('levels').classList.add('hidden'); loadLevel(i); };
      grid.appendChild(b);
    });
    $('levels').classList.remove('hidden');
  }
  $('btnPlay').onclick = () => { audio(); $('title').classList.add('hidden'); showLevels(); };
  $('btnHow').onclick = () => $('how').classList.remove('hidden');
  $('howClose').onclick = () => $('how').classList.add('hidden');
  $('lvlClose').onclick = () => { $('levels').classList.add('hidden'); if (!design) $('title').classList.remove('hidden'); };

  layout();
  requestAnimationFrame(frame);

  // debug / test hook
  window.__truss = {
    S, toS, get design() { return design; }, set design(d) { design = d; }, loadLevel, startTest, get sim() { return sim; },
    get preview() { return preview; }, changed, snapshot, runPreview, simStep, setStress(v) { stressOn = v; },
  };
  const q = new URLSearchParams(location.search);
  if (q.get('level')) { $('title').classList.add('hidden'); loadLevel(+q.get('level') - 1); }
})();
