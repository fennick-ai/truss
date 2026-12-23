// Truss — direct stiffness analysis of pin-jointed 2D bridges.
// Pure maths, runs in browser and node.
(function (root) {
  const G = 9.81;
  const LOADK = 10; // design factor: impact, overload, safety margin
  // area m2, E Pa, yield Pa, density kg/m3, price per metre, shape factor for I = k*A^2
  const MATS = {
    wood:  { name: 'Timber',     A: 0.012, E: 11e9,  fy: 28e6,  rho: 600,  price: 90,  k: 1 / 12, color: '#b98a4e', tensionOnly: false },
    steel: { name: 'Steel tube', A: 0.0045, E: 200e9, fy: 250e6, rho: 7850, price: 280, k: 1 / 3,  color: '#8fa3b5', tensionOnly: false },
    heavy: { name: 'Heavy girder', A: 0.010, E: 200e9, fy: 250e6, rho: 7850, price: 640, k: 1 / 3, color: '#5f7f9e', tensionOnly: false },
    cable: { name: 'Steel cable', A: 0.0012, E: 150e9, fy: 700e6, rho: 7850, price: 150, k: 0,      color: '#d9d2c0', tensionOnly: true },
    road:  { name: 'Roadway',    A: 0.020, E: 25e9,  fy: 40e6,  rho: 2400, price: 130, k: 1 / 12, color: '#3b3f46', tensionOnly: false, road: true },
  };
  for (const k in MATS) {
    const m = MATS[k];
    m.I = m.k * m.A * m.A;
  }

  function capacity(mat, L) {
    const m = MATS[mat];
    const T = m.fy * m.A;
    if (m.tensionOnly) return { T, C: 0 };
    const Pcr = Math.PI * Math.PI * m.E * m.I / (L * L);
    return { T, C: Math.min(T, Pcr), buckles: Pcr < T };
  }

  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

  function cost(design) {
    let c = 0;
    const byId = nodeMap(design);
    for (const m of design.members) {
      const a = byId[m.a], b = byId[m.b];
      if (!a || !b) continue;
      c += dist(a, b) * MATS[m.mat].price;
    }
    return Math.round(c);
  }
  function nodeMap(d) { const o = {}; for (const n of d.nodes) o[n.id] = n; return o; }

  // Solve dense symmetric system K u = f by Gaussian elimination (partial pivot).
  // Returns {u, bad:index|-1}
  function solveDense(K, f, n) {
    const A = K, b = f;
    let scale = 0;
    for (let i = 0; i < n; i++) scale = Math.max(scale, Math.abs(A[i * n + i]));
    const tol = scale * 1e-10;
    for (let c = 0; c < n; c++) {
      let p = c, best = Math.abs(A[c * n + c]);
      for (let r = c + 1; r < n; r++) { const v = Math.abs(A[r * n + c]); if (v > best) { best = v; p = r; } }
      if (best < tol) return { bad: c };
      if (p !== c) {
        for (let k = c; k < n; k++) { const t = A[c * n + k]; A[c * n + k] = A[p * n + k]; A[p * n + k] = t; }
        const t = b[c]; b[c] = b[p]; b[p] = t;
      }
      const d = A[c * n + c];
      for (let r = c + 1; r < n; r++) {
        const fct = A[r * n + c] / d;
        if (fct === 0) continue;
        for (let k = c; k < n; k++) A[r * n + k] -= fct * A[c * n + k];
        b[r] -= fct * b[c];
      }
    }
    const u = new Float64Array(n);
    for (let r = n - 1; r >= 0; r--) {
      let s = b[r];
      for (let k = r + 1; k < n; k++) s -= A[r * n + k] * u[k];
      u[r] = s / A[r * n + r];
    }
    return { u, bad: -1 };
  }

  // Prepare static structure info (connectivity, dof numbering)
  function prepare(level, design) {
    const nodes = design.nodes;
    const idx = {};
    nodes.forEach((n, i) => idx[n.id] = i);
    const mem = [];
    for (const m of design.members) {
      const ia = idx[m.a], ib = idx[m.b];
      if (ia === undefined || ib === undefined || ia === ib) continue;
      const a = nodes[ia], b = nodes[ib];
      const L = dist(a, b);
      if (L < 1e-6) continue;
      mem.push({ m, ia, ib, L, c: (b.x - a.x) / L, s: (b.y - a.y) / L, mat: MATS[m.mat], cap: capacity(m.mat, L) });
    }
    // reachability from fixed nodes
    const adj = nodes.map(() => []);
    for (const e of mem) { adj[e.ia].push(e.ib); adj[e.ib].push(e.ia); }
    const reach = new Array(nodes.length).fill(false);
    const q = [];
    nodes.forEach((n, i) => { if (n.fixed) { reach[i] = true; q.push(i); } });
    while (q.length) { const i = q.pop(); for (const j of adj[i]) if (!reach[j]) { reach[j] = true; q.push(j); } }
    const dof = new Array(nodes.length).fill(-1);
    let nd = 0;
    nodes.forEach((n, i) => { if (!n.fixed && reach[i] && adj[i].length) { dof[i] = nd; nd += 2; } });
    // self weight loads
    const w = new Float64Array(nd);
    for (const e of mem) {
      const wt = e.mat.rho * e.mat.A * e.L * G / 2;
      for (const i of [e.ia, e.ib]) if (dof[i] >= 0) w[dof[i] + 1] -= wt;
    }
    // road members sorted
    const roads = mem.filter(e => e.mat.road && Math.abs(nodes[e.ia].y - level.roadY) < 1e-6 && Math.abs(nodes[e.ib].y - level.roadY) < 1e-6)
      .map(e => ({ e, x0: Math.min(nodes[e.ia].x, nodes[e.ib].x), x1: Math.max(nodes[e.ia].x, nodes[e.ib].x), left: nodes[e.ia].x < nodes[e.ib].x ? e.ia : e.ib, right: nodes[e.ia].x < nodes[e.ib].x ? e.ib : e.ia }))
      .sort((a, b) => a.x0 - b.x0);
    return { nodes, mem, reach, dof, nd, w, roads, adj };
  }

  // Wheel load at x -> list of {node,fy}; returns null if axle over a gap
  function wheelLoads(level, P, x) {
    if (x <= level.roadX0 || x >= level.roadX1) {
      return { ground: true, loads: [] };
    }
    for (const r of P.roads) {
      if (x >= r.x0 - 1e-9 && x <= r.x1 + 1e-9) {
        const t = (x - r.x0) / (r.x1 - r.x0);
        return { loads: [{ node: r.left, fy: -(1 - t) }, { node: r.right, fy: -t }] };
      }
    }
    return null;
  }

  // Solve one load case. loadVec: Float64Array(nd) extra loads (self weight added by caller).
  // Handles tension-only cables by iteration.
  function solveCase(P, f0) {
    const { nodes, mem, dof, nd } = P;
    const active = mem.map(() => true);
    let u = null, res = null;
    for (let iter = 0; iter < 25; iter++) {
      const K = new Float64Array(nd * nd);
      const f = Float64Array.from(f0);
      for (let k = 0; k < mem.length; k++) {
        const e = mem[k];
        if (!active[k]) continue;
        const kk = e.mat.E * e.mat.A / e.L;
        const c = e.c, s = e.s;
        const d = [dof[e.ia], dof[e.ia] + 1, dof[e.ib], dof[e.ib] + 1];
        const g = [-c, -s, c, s];
        for (let i = 0; i < 4; i++) {
          if (d[i] < 0 || (i < 2 && dof[e.ia] < 0) || (i >= 2 && dof[e.ib] < 0)) continue;
          for (let j = 0; j < 4; j++) {
            if (d[j] < 0 || (j < 2 && dof[e.ia] < 0) || (j >= 2 && dof[e.ib] < 0)) continue;
            K[d[i] * nd + d[j]] += kk * g[i] * g[j];
          }
        }
      }
      if (nd === 0) return { u: new Float64Array(0), N: mem.map(() => 0), active };
      const sol = solveDense(K, f, nd);
      if (sol.bad >= 0) {
        // find which node is the culprit: pivot column index -> dof-> node
        let node = -1;
        for (let i = 0; i < nodes.length; i++) if (dof[i] >= 0 && (dof[i] === sol.bad || dof[i] + 1 === sol.bad)) node = i;
        return { mech: true, node };
      }
      u = sol.u;
      const N = mem.map((e, k) => {
        const ua = dof[e.ia] >= 0 ? [u[dof[e.ia]], u[dof[e.ia] + 1]] : [0, 0];
        const ub = dof[e.ib] >= 0 ? [u[dof[e.ib]], u[dof[e.ib] + 1]] : [0, 0];
        const el = (ub[0] - ua[0]) * e.c + (ub[1] - ua[1]) * e.s;
        return e.mat.E * e.mat.A / e.L * el;
      });
      let changed = false;
      for (let k = 0; k < mem.length; k++) {
        if (!mem[k].mat.tensionOnly) continue;
        if (active[k] && N[k] < -1e-6) { active[k] = false; changed = true; }
        else if (!active[k]) {
          // would it be in tension if reinstated? elongation positive
          const e = mem[k];
          const ua = dof[e.ia] >= 0 ? [u[dof[e.ia]], u[dof[e.ia] + 1]] : [0, 0];
          const ub = dof[e.ib] >= 0 ? [u[dof[e.ib]], u[dof[e.ib] + 1]] : [0, 0];
          const el = (ub[0] - ua[0]) * e.c + (ub[1] - ua[1]) * e.s;
          if (el > 1e-9) { active[k] = true; changed = true; }
        }
      }
      res = { u, N: N.map((v, k) => active[k] ? v : 0), active };
      if (!changed) return res;
    }
    return res;
  }

  function utilization(e, N) {
    if (N >= 0) return N / e.cap.T;
    if (e.mat.tensionOnly) return 0;
    return -N / e.cap.C;
  }

  // Run the load test. opts.step = metres between positions.
  // Returns { ok, reason, frames:[{x, u (per node dx,dy), N[]}], maxUtil[], worst, cost, failMember, mechNode }
  function loadTest(level, design, opts) {
    opts = opts || {};
    const step = opts.step || 0.5;
    const P = prepare(level, design);
    const out = { ok: false, frames: [], maxUtil: P.mem.map(() => 0), P, cost: cost(design) };
    // quick sanity: road continuity
    if (!P.roads.length) { out.reason = 'gap'; out.gapAt = (level.roadX0 + level.roadX1) / 2; return out; }
    // check continuous coverage of road
    let cur = level.roadX0;
    for (const r of P.roads) {
      if (r.x0 > cur + 1e-6) { out.reason = 'gap'; out.gapAt = (cur + r.x0) / 2; return out; }
      cur = Math.max(cur, r.x1);
    }
    if (cur < level.roadX1 - 1e-6) { out.reason = 'gap'; out.gapAt = (cur + level.roadX1) / 2; return out; }
    // Is road attached (reachable)?
    for (const r of P.roads) {
      if (!P.reach[r.left] || !P.reach[r.right]) { out.reason = 'floating'; out.gapAt = (r.x0 + r.x1) / 2; return out; }
    }
    const tr = level.truck;
    const x0 = level.roadX0 - tr.length - 1, x1 = level.roadX1 + 1;
    const nsteps = Math.ceil((x1 - x0) / step);
    // Always compute an unloaded frame too
    const frames = [];
    for (let s = 0; s <= nsteps; s++) {
      const x = x0 + s * step;
      const f = Float64Array.from(P.w);
      let bad = false;
      const axles = tr.axles.map(a => x - a);
      for (const ax of axles) {
        const wl = wheelLoads(level, P, ax);
        if (wl === null) { bad = true; out.gapAt = ax; break; }
        for (const l of wl.loads) {
          const d = P.dof[l.node];
          if (d >= 0) f[d + 1] += l.fy * tr.weight * G * 1000 * LOADK / tr.axles.length;
        }
      }
      if (bad) { out.reason = 'gap'; return out; }
      const r = solveCase(P, f);
      if (r.mech) { out.reason = 'mech'; out.mechNode = r.node; out.truckX = x; return out; }
      const util = r.N.map((N, k) => utilization(P.mem[k], N));
      for (let k = 0; k < util.length; k++) if (util[k] > out.maxUtil[k]) out.maxUtil[k] = util[k];
      // displacement per node
      const disp = P.nodes.map((n, i) => P.dof[i] >= 0 ? [r.u[P.dof[i]], r.u[P.dof[i] + 1]] : [0, 0]);
      frames.push({ x, disp, N: r.N, util, axles, active: r.active });
      let mx = 0, mk = -1;
      for (let k = 0; k < util.length; k++) if (util[k] > mx) { mx = util[k]; mk = k; }
      if (mx > 1 && !out.failMember) {
        out.failMember = P.mem[mk].m; out.failK = mk; out.failX = x; out.failUtil = mx;
        out.failKind = r.N[mk] < 0 ? (P.mem[mk].cap.buckles ? 'buckle' : 'crush') : 'snap';
        out.failFrame = frames.length - 1;
        if (!opts.full) { out.frames = frames; out.reason = 'break'; return out; }
      }
    }
    out.frames = frames;
    let worst = 0, mid = 0;
    for (const v of out.maxUtil) worst = Math.max(worst, v);
    out.worst = worst;
    // max deflection
    let defl = 0;
    for (const fr of frames) for (const d of fr.disp) defl = Math.max(defl, Math.abs(d[1]));
    out.maxDefl = defl;
    out.ok = !out.failMember;
    if (!out.ok) out.reason = 'break';
    return out;
  }

  // ---------- levels ----------
  const LEVELS = [
    {
      id: 1, name: 'Trickle Brook', blurb: 'A footbridge-sized gap and a small van. Get across and keep the bill low.',
      W: 8, roadY: 0, roadX0: 0, roadX1: 8,
      view: { x0: -4, x1: 12, y0: -7, y1: 5 },
      truck: { weight: 4, length: 3, axles: [0, 2.4], name: 'Delivery van' },
      budget: 5200, par: [3900, 3300],
      anchors: [[0, 0], [8, 0], [0, -2], [8, -2], [0, -4], [8, -4]],
      mats: ['wood', 'steel', 'road'], water: -7,
      deckLimit: 0, // build above/below within bounds
      bounds: { x0: -1, x1: 9, y0: -6, y1: 5 },
    },
    {
      id: 2, name: 'Millrace Crossing', blurb: 'Twelve metres and a heavier lorry. Triangles are your friends.',
      W: 12, roadY: 0, roadX0: 0, roadX1: 12,
      view: { x0: -6, x1: 18, y0: -10, y1: 7 },
      truck: { weight: 8, length: 4, axles: [0, 3.5], name: 'Lorry' },
      budget: 10500, par: [8200, 7000],
      anchors: [[0, 0], [12, 0], [0, -3], [12, -3], [0, -6], [12, -6]],
      mats: ['wood', 'steel', 'cable', 'road'], water: -8,
      bounds: { x0: -1, x1: 13, y0: -7, y1: 7 },
    },
    {
      id: 3, name: 'Gorge Road', blurb: 'Twenty metres of nothing. Cables become interesting.',
      W: 20, roadY: 0, roadX0: 0, roadX1: 20,
      view: { x0: -6, x1: 26, y0: -14, y1: 11 },
      truck: { weight: 12, length: 5, axles: [0, 4.2], name: 'Tipper truck' },
      budget: 31000, par: [24500, 20500],
      anchors: [[0, 0], [20, 0], [0, -4], [20, -4], [0, -8], [20, -8], [0, -12], [20, -12]],
      mats: ['wood', 'steel', 'heavy', 'cable', 'road'], water: -13,
      bounds: { x0: -1, x1: 21, y0: -12, y1: 10 },
    },
    {
      id: 4, name: 'The Long Pier', blurb: 'Twenty-four metres, but the old mill pier stands in the middle of the river. Build on it.',
      W: 24, roadY: 0, roadX0: 0, roadX1: 24,
      view: { x0: -6, x1: 30, y0: -14, y1: 11 },
      truck: { weight: 12, length: 5.5, axles: [0, 4.6], name: 'Heavy goods' },
      budget: 36000, par: [29000, 24500],
      anchors: [[0, 0], [24, 0], [0, -4], [24, -4], [0, -8], [24, -8], [12, -9], [12, -6], [12, -3]],
      mats: ['wood', 'steel', 'heavy', 'cable', 'road'], water: -12,
      bounds: { x0: -1, x1: 25, y0: -12, y1: 10 },
    },
    {
      id: 5, name: 'Skyline Span', blurb: 'Thirty-two metres, no pier, and a fully laden gravel truck. Everything you know.',
      W: 32, roadY: 0, roadX0: 0, roadX1: 32,
      view: { x0: -6, x1: 38, y0: -18, y1: 14 },
      truck: { weight: 14, length: 6, axles: [0, 5], name: 'Gravel truck' },
      budget: 110000, par: [90000, 76000],
      anchors: [[0, 0], [32, 0], [0, -5], [32, -5], [0, -10], [32, -10], [0, -15], [32, -15], [0, 8], [32, 8]],
      mats: ['wood', 'steel', 'heavy', 'cable', 'road'], water: -16,
      bounds: { x0: -1, x1: 33, y0: -16, y1: 12 },
    },
  ];

  function baseDesign(level) {
    const nodes = [];
    let id = 1;
    for (const a of level.anchors) nodes.push({ id: id++, x: a[0], y: a[1], fixed: true });
    return { nodes, members: [], nextId: id };
  }

  const api = { MATS, LEVELS, capacity, cost, prepare, solveCase, loadTest, baseDesign, dist, nodeMap, G };
  if (typeof module !== 'undefined') module.exports = api; else root.TrussSim = api;
})(typeof self !== 'undefined' ? self : this);
