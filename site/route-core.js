/* Route planner core: builds a walking graph from OpenStreetMap (Overpass JSON) and finds
   round trips of a given length that follow the runner's preferences.
   Pure logic, no DOM: works in the browser (window.RouteCore) and in Node (module.exports). */
(function (root) {
  'use strict';

  const R_EARTH = 6371000;
  const rad = (d) => (d * Math.PI) / 180;

  function dist(aLat, aLon, bLat, bLon) {
    const p1 = rad(aLat), p2 = rad(bLat);
    const dp = p2 - p1, dl = rad(bLon - aLon);
    const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function bearing(aLat, aLon, bLat, bLon) {
    const y = Math.sin(rad(bLon - aLon)) * Math.cos(rad(bLat));
    const x = Math.cos(rad(aLat)) * Math.sin(rad(bLat)) - Math.sin(rad(aLat)) * Math.cos(rad(bLat)) * Math.cos(rad(bLon - aLon));
    return (Math.atan2(y, x) * 180) / Math.PI;
  }
  function offset(lat, lon, dx, dy) { // meters east, north
    return [lat + (dy / R_EARTH) * (180 / Math.PI), lon + (dx / (R_EARTH * Math.cos(rad(lat)))) * (180 / Math.PI)];
  }

  /* ---------------------------------------------------------------- preferences */
  const DEFAULT_PREFS = {
    nature: 0.3,       // -1 city … +1 nature
    surface: 0,        // -1 asphalt … +1 unpaved
    avoidWaiting: true, // avoid traffic lights and crossings without pedestrian priority
    avoidSteps: true,
    repeatKm: 1,       // allowed running twice over the same path, km (one way)
  };

  const PAVED = /^(asphalt|paved|concrete|concrete:plates|concrete:lanes|paving_stones|sett|cobblestone|unhewn_cobblestone|bricks|metal|wood|rubber|tartan)$/;
  const UNPAVED = /^(unpaved|gravel|fine_gravel|compacted|dirt|earth|ground|grass|grass_paver|sand|mud|woodchips|pebblestone|rock|shells)$/;
  const CAR_ROADS = /^(residential|living_street|service|unclassified|tertiary|tertiary_link|secondary|secondary_link|primary|primary_link|road)$/;
  const MAJOR_ROADS = /^(tertiary|tertiary_link|secondary|secondary_link|primary|primary_link|unclassified)$/;

  function baseFactor(t, prefs) {
    const hw = t.highway;
    const foot = t.foot || '';
    if (foot === 'no' || foot === 'use_sidepath') return null;
    if ((t.access === 'no' || t.access === 'private') && !/^(yes|designated|permissive)$/.test(foot)) return null;
    if (hw === 'steps') return prefs.avoidSteps ? null : 1.6;
    let f;
    switch (hw) {
      case 'footway': case 'pedestrian': case 'path': case 'track': case 'bridleway': f = 1.0; break;
      case 'cycleway': f = /^(yes|designated|permissive)$/.test(foot) ? 1.0 : 1.15; break;
      case 'living_street': f = 1.15; break;
      case 'residential': case 'road': f = 1.3; break;
      case 'service': f = t.service === 'driveway' ? 2.2 : t.service === 'parking_aisle' ? 1.7 : 1.35; break;
      case 'unclassified': f = 1.5; break;
      case 'tertiary': case 'tertiary_link': f = 2.2; break;
      case 'secondary': case 'secondary_link': f = 3.2; break;
      case 'primary': case 'primary_link': f = 4.5; break;
      default: return null;
    }
    const sidewalk = t.sidewalk || t['sidewalk:both'] || '';
    if (/^(both|left|right|yes)$/.test(sidewalk) && f > 1.4) f = 1.4;
    if (sidewalk === 'separate') f *= 1.6; // the sidewalk is its own way: prefer that one
    if (t.motor_vehicle === 'agricultural' || t.motor_vehicle === 'no' || t.motorcar === 'no') f = Math.min(f, 1.05);
    return f;
  }

  function pavedness(t) {
    const s = t.surface || '';
    if (PAVED.test(s)) return 1;
    if (UNPAVED.test(s)) return 0;
    if (t.tracktype === 'grade1') return 1;
    if (/^grade[2-5]$/.test(t.tracktype || '')) return 0.1;
    switch (t.highway) {
      case 'track': return 0.35;
      case 'path': case 'bridleway': return 0.4;
      case 'footway': return 0.85;
      default: return 1;
    }
  }

  /* ---------------------------------------------------------------- areas (green / urban) */
  function buildAreaIndex(elements) {
    const areas = [];
    for (const el of elements) {
      if (el.type !== 'way' && el.type !== 'relation') continue;
      const t = el.tags || {};
      const v = t.landuse || t.natural || t.leisure;
      if (!v || t.highway) continue;
      let cls;
      if (/^(residential|commercial|industrial|retail)$/.test(v)) cls = 'urban';
      else if (v === 'water') cls = 'water';
      else cls = 'green';
      const rings = [];
      if (el.type === 'way' && el.geometry) rings.push(el.geometry.map((g) => [g.lat, g.lon]));
      if (el.type === 'relation' && el.members) {
        for (const m of el.members) if (m.role !== 'inner' && m.geometry) rings.push(m.geometry.map((g) => [g.lat, g.lon]));
      }
      for (const ring of rings) {
        if (ring.length < 4) continue;
        let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity;
        for (const [la, lo] of ring) { a = Math.min(a, la); b = Math.max(b, la); c = Math.min(c, lo); d = Math.max(d, lo); }
        areas.push({ cls, ring, bbox: [a, b, c, d] });
      }
    }
    const cell = 0.01, grid = new Map();
    areas.forEach((ar, i) => {
      const [a, b, c, d] = ar.bbox;
      for (let x = Math.floor(a / cell); x <= Math.floor(b / cell); x++) {
        for (let y = Math.floor(c / cell); y <= Math.floor(d / cell); y++) {
          const k = x + ':' + y;
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push(i);
        }
      }
    });
    function inRing(lat, lon, ring) {
      let inside = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [yi, xi] = ring[i], [yj, xj] = ring[j];
        if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
      }
      return inside;
    }
    return function classify(lat, lon) {
      const ids = grid.get(Math.floor(lat / cell) + ':' + Math.floor(lon / cell)) || [];
      let green = false, urban = false;
      for (const i of ids) {
        const ar = areas[i];
        const [a, b, c, d] = ar.bbox;
        if (lat < a || lat > b || lon < c || lon > d) continue;
        if (ar.cls === 'water') continue;
        if (inRing(lat, lon, ar.ring)) { if (ar.cls === 'urban') urban = true; else green = true; }
      }
      return green ? 'green' : urban ? 'urban' : 'none';
    };
  }

  /* ---------------------------------------------------------------- graph */
  function crossingKind(t) {
    if (!t) return null;
    if (t.highway === 'traffic_signals' || t.crossing === 'traffic_signals' || t['crossing:signals'] === 'yes') return 'signals';
    if (t.crossing === 'zebra' || t.crossing_ref === 'zebra' || t['crossing:markings'] === 'zebra') return 'zebra';
    if (t.highway === 'crossing' || t.crossing) {
      if (t.crossing === 'no') return null;
      return 'nopriority';
    }
    return null;
  }

  function buildGraph(osm, prefsIn) {
    const prefs = Object.assign({}, DEFAULT_PREFS, prefsIn || {});
    const elements = osm.elements || [];
    const classify = buildAreaIndex(elements);
    const nodeById = new Map();
    for (const el of elements) if (el.type === 'node') nodeById.set(el.id, el);

    const idx = new Map(); // osm id -> graph index
    const lat = [], lon = [], ntags = [];
    const touchCar = [], touchMajor = [], touchFoot = [];
    function gi(id) {
      let i = idx.get(id);
      if (i === undefined) {
        const n = nodeById.get(id);
        if (!n) return -1;
        i = lat.length;
        idx.set(id, i);
        lat.push(n.lat); lon.push(n.lon); ntags.push(n.tags || null);
        touchCar.push(false); touchMajor.push(false); touchFoot.push(false);
      }
      return i;
    }

    const eA = [], eB = [], eLen = [], eCost = [], eWay = [], ePaved = [], eGreen = [], eHead = [];
    const ways = [];
    for (const el of elements) {
      if (el.type !== 'way' || !el.tags || !el.tags.highway || !el.nodes) continue;
      const t = el.tags;
      const isCar = CAR_ROADS.test(t.highway);
      const isMajor = MAJOR_ROADS.test(t.highway);
      const base = baseFactor(t, prefs);
      const ids = el.nodes.map(gi);
      for (const i of ids) if (i >= 0) { if (isCar) touchCar[i] = true; if (isMajor) touchMajor[i] = true; if (!isCar) touchFoot[i] = true; }
      if (base === null) continue;
      const wi = ways.length;
      ways.push({ name: t.name || '', highway: t.highway, sidewalk: t.footway === 'sidewalk' });
      const p = pavedness(t);
      for (let k = 0; k + 1 < ids.length; k++) {
        const a = ids[k], b = ids[k + 1];
        if (a < 0 || b < 0 || a === b) continue;
        const len = dist(lat[a], lon[a], lat[b], lon[b]);
        if (len <= 0) continue;
        const area = classify((lat[a] + lat[b]) / 2, (lon[a] + lon[b]) / 2);
        let g = area === 'green' ? 1 : area === 'urban' ? 0 : (t.highway === 'track' || t.highway === 'path' ? 0.7 : 0.35);
        if (t.footway === 'sidewalk' || isCar && t.highway !== 'unclassified') g = Math.min(g, area === 'green' ? 0.5 : 0);
        let f = base;
        f *= Math.max(0.3, 1 + 0.6 * prefs.surface * (1 - 2 * p));
        f *= Math.max(0.3, 1 + 0.6 * prefs.nature * (1 - 2 * g));
        eA.push(a); eB.push(b); eLen.push(len); eCost.push(len * f); eWay.push(wi); ePaved.push(p); eGreen.push(g);
        eHead.push(bearing(lat[a], lon[a], lat[b], lon[b]));
      }
    }

    // Node penalties (meters of "virtual distance") for crossings.
    const n = lat.length;
    const nKind = new Array(n).fill(null);
    const nPen = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let k = crossingKind(ntags[i]);
      let implicit = false;
      if (!k && touchMajor[i] && touchFoot[i]) { k = 'nopriority'; implicit = true; } // footpath meets a bigger road, no crossing mapped
      if (!k) continue;
      nKind[i] = implicit ? 'implicit' : k;
      if (prefs.avoidWaiting) nPen[i] = k === 'signals' ? 320 : k === 'nopriority' ? (implicit ? 90 : touchMajor[i] ? 160 : 40) : 8;
      else nPen[i] = 10;
    }

    // Adjacency (CSR)
    const m = eA.length;
    const deg = new Int32Array(n + 1);
    for (let e = 0; e < m; e++) { deg[eA[e] + 1]++; deg[eB[e] + 1]++; }
    for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
    const adjN = new Int32Array(2 * m), adjE = new Int32Array(2 * m);
    const fill = deg.slice(0, n);
    for (let e = 0; e < m; e++) {
      adjN[fill[eA[e]]] = eB[e]; adjE[fill[eA[e]]++] = e;
      adjN[fill[eB[e]]] = eA[e]; adjE[fill[eB[e]]++] = e;
    }

    // Largest connected component
    const comp = new Int32Array(n).fill(-1);
    let best = -1, bestSize = 0, c = 0;
    for (let s = 0; s < n; s++) {
      if (comp[s] !== -1 || deg[s + 1] === deg[s]) continue;
      const stack = [s]; comp[s] = c; let size = 0;
      while (stack.length) {
        const u = stack.pop(); size++;
        for (let j = deg[u]; j < deg[u + 1]; j++) { const v = adjN[j]; if (comp[v] === -1) { comp[v] = c; stack.push(v); } }
      }
      if (size > bestSize) { bestSize = size; best = c; }
      c++;
    }

    // Spatial index for snapping
    const cell = 0.002, grid = new Map();
    for (let i = 0; i < n; i++) {
      if (comp[i] !== best) continue;
      const k = Math.floor(lat[i] / cell) + ':' + Math.floor(lon[i] / cell);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push(i);
    }

    const gr = { prefs, lat, lon, ntags, nKind, nPen, touchCar, eA, eB, eLen, eCost, eWay, ePaved, eGreen, eHead, ways, deg, adjN, adjE, grid, cell, n, m };
    buildStrokes(gr);
    return gr;
  }

  // "Strokes": chains of edges that continue straight through nodes (deviation < 35°).
  // A long stroke = a long straight-ish line you can run without turning.
  function buildStrokes(g) {
    const parent = new Int32Array(g.m);
    for (let e = 0; e < g.m; e++) parent[e] = e;
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    for (let v = 0; v < g.n; v++) {
      const a = g.deg[v], b = g.deg[v + 1];
      if (b - a < 2) continue;
      const pairs = [];
      for (let i = a; i < b; i++) {
        for (let j = i + 1; j < b; j++) {
          const e1 = g.adjE[i], e2 = g.adjE[j];
          if (e1 === e2) continue;
          let d = Math.abs(headFrom(g, e1, v) - headFrom(g, e2, v)) % 360; if (d > 180) d = 360 - d;
          const dev = 180 - d;
          if (dev < 35) pairs.push([dev, e1, e2]);
        }
      }
      pairs.sort((x, y) => x[0] - y[0]);
      const taken = new Set();
      for (const [, e1, e2] of pairs) {
        if (taken.has(e1) || taken.has(e2)) continue;
        taken.add(e1); taken.add(e2);
        parent[find(e1)] = find(e2);
      }
    }
    const len = new Float64Array(g.m);
    for (let e = 0; e < g.m; e++) len[find(e)] += g.eLen[e];
    const sId = new Int32Array(g.m), sLen = new Float64Array(g.m);
    for (let e = 0; e < g.m; e++) { sId[e] = find(e); sLen[e] = len[sId[e]]; }
    g.sId = sId; g.sLen = sLen;
  }

  // Main street directions around a point (degrees, mod 90), strongest first.
  function gridAngles(g, la, lo, radius) {
    const bins = new Float64Array(30); // 3° bins over 0..90
    for (let e = 0; e < g.m; e++) {
      const a = g.eA[e];
      if (Math.abs(g.lat[a] - la) > radius / 111000 || dist(la, lo, g.lat[a], g.lon[a]) > radius) continue;
      if (g.sLen[e] < 150) continue;
      const h = ((g.eHead[e] % 90) + 90) % 90;
      bins[Math.floor(h / 3) % 30] += g.eLen[e] * Math.min(g.sLen[e], 1500);
    }
    const sm = bins.map((_, i) => bins[(i + 29) % 30] * 0.5 + bins[i] + bins[(i + 1) % 30] * 0.5);
    const order = [...sm.keys()].sort((x, y) => sm[y] - sm[x]);
    const out = [order[0] * 3 + 1.5];
    for (const i of order) {
      const ang = i * 3 + 1.5;
      let d = Math.abs(ang - out[0]) % 90; d = Math.min(d, 90 - d);
      if (d >= 15 && sm[i] > sm[order[0]] * 0.35) { out.push(ang); break; }
    }
    return out;
  }

  function nearestNode(g, la, lo, maxM = 600) {
    let best = -1, bd = Infinity;
    const cx = Math.floor(la / g.cell), cy = Math.floor(lo / g.cell);
    for (let r = 0; r <= 3 && best < 0; r++) {
      for (let x = cx - r; x <= cx + r; x++) {
        for (let y = cy - r; y <= cy + r; y++) {
          for (const i of g.grid.get(x + ':' + y) || []) {
            const d = dist(la, lo, g.lat[i], g.lon[i]);
            if (d < bd) { bd = d; best = i; }
          }
        }
      }
    }
    return bd <= maxM ? best : -1;
  }

  // Waypoints should sit on real through-paths, not inside a cul-de-sac or a parking lot.
  function goodWaypoint(g, la, lo, radius) {
    let best = -1, bs = Infinity;
    const cx = Math.floor(la / g.cell), cy = Math.floor(lo / g.cell);
    const r = Math.ceil(radius / 200) + 1;
    for (let x = cx - r; x <= cx + r; x++) {
      for (let y = cy - r; y <= cy + r; y++) {
        for (const i of g.grid.get(x + ':' + y) || []) {
          const d = dist(la, lo, g.lat[i], g.lon[i]);
          if (d > radius) continue;
          const deg = g.deg[i + 1] - g.deg[i];
          if (deg < 3) continue;
          let f = 0, through = 0;
          for (let j = g.deg[i]; j < g.deg[i + 1]; j++) {
            const e = g.adjE[j];
            f += g.eCost[e] / g.eLen[e];
            const v = g.adjN[j];
            if (g.deg[v + 1] - g.deg[v] >= 2) through++;
          }
          if (through < 3) continue;
          const sc = d + (f / deg - 1) * 250;
          if (sc < bs) { bs = sc; best = i; }
        }
      }
    }
    return best >= 0 ? best : nearestNode(g, la, lo, radius);
  }

  // Corner of a rectangle-ish loop: a junction where two long straight lines meet.
  function cornerWaypoint(g, la, lo, radius) {
    let best = -1, bs = Infinity;
    const cx = Math.floor(la / g.cell), cy = Math.floor(lo / g.cell);
    const r = Math.ceil(radius / 200) + 1;
    for (let x = cx - r; x <= cx + r; x++) {
      for (let y = cy - r; y <= cy + r; y++) {
        for (const i of g.grid.get(x + ':' + y) || []) {
          const d = dist(la, lo, g.lat[i], g.lon[i]);
          if (d > radius) continue;
          const deg = g.deg[i + 1] - g.deg[i];
          if (deg < 3) continue;
          let L1 = 0, L2 = 0, s1 = -1, f = 0;
          for (let j = g.deg[i]; j < g.deg[i + 1]; j++) {
            const e = g.adjE[j], L = g.sLen[e], sid = g.sId[e];
            f += g.eCost[e] / g.eLen[e];
            if (sid === s1) continue;
            if (L > L1) { L2 = L1; L1 = L; s1 = sid; } else if (L > L2) L2 = L;
          }
          const q = Math.min(1, L2 / 900);
          const sc = d + 450 * (1 - q) + (f / deg - 1) * 250;
          if (sc < bs) { bs = sc; best = i; }
        }
      }
    }
    return best >= 0 ? best : goodWaypoint(g, la, lo, radius);
  }

  /* ---------------------------------------------------------------- shortest path */
  class Heap {
    constructor() { this.k = []; this.v = []; }
    push(key, val) {
      const k = this.k, v = this.v; let i = k.length; k.push(key); v.push(val);
      while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= key) break; k[i] = k[p]; v[i] = v[p]; i = p; }
      k[i] = key; v[i] = val;
    }
    pop() {
      const k = this.k, v = this.v, top = v[0], lk = k.pop(), lv = v.pop();
      if (k.length) {
        let i = 0; const n = k.length;
        for (;;) {
          let l = 2 * i + 1; if (l >= n) break;
          if (l + 1 < n && k[l + 1] < k[l]) l++;
          if (k[l] >= lk) break;
          k[i] = k[l]; v[i] = v[l]; i = l;
        }
        k[i] = lk; v[i] = lv;
      }
      return top;
    }
    get size() { return this.k.length; }
  }

  // Heading of edge e when leaving node v.
  function headFrom(g, e, v) { const h = g.eHead[e]; return g.eA[e] === v ? h : (h + 180) % 360 - (h + 180 > 180 ? 360 : 0); }
  function turnCost(g, eIn, u, eOut) {
    // direction we arrived with = heading of eIn when leaving its other end towards u
    const from = g.eA[eIn] === u ? g.eB[eIn] : g.eA[eIn];
    const hin = headFrom(g, eIn, from), hout = headFrom(g, eOut, u);
    let d = Math.abs(hout - hin) % 360; if (d > 180) d = 360 - d;
    if (eIn === eOut) return 3000;         // turning around on the spot
    const junction = g.deg[u + 1] - g.deg[u] >= 3;
    if (!junction) return 0;               // a bend in the same path is free
    if (d < 30) return 0;
    const T = TUNE.turn;                   // cost of a turn in meters of running
    return d < 60 ? T * 0.4 : d < 120 ? T : T * 1.3;
  }
  const TUNE = { turn: 250, turnScore: 0.3, dirs: 4, rect: true, accept: 0.93 };

  // Edge-based Dijkstra (so turns can cost something). Returns { nodes, edges } or null.
  // used: Map edge -> times already used; those edges get more expensive (reuseMult × times).
  function shortest(g, s, t, used, reuseMult, firstEdgeIn) {
    const S = 2 * g.m; // state = directed edge: 2e (A->B) or 2e+1 (B->A)
    const dA = shortest.buf && shortest.buf.length === S ? shortest.buf : (shortest.buf = new Float64Array(S));
    const prev = shortest.pbuf && shortest.pbuf.length === S ? shortest.pbuf : (shortest.pbuf = new Int32Array(S));
    dA.fill(Infinity); prev.fill(-1);
    const h = new Heap();
    const tLat = g.lat[t], tLon = g.lon[t];
    const head = (st) => (st & 1 ? g.eA[st >> 1] : g.eB[st >> 1]);
    const edgeW = (e, v) => { let w = g.eCost[e]; const times = used.get(e); if (times) w *= reuseMult * times; return w + g.nPen[v]; };
    for (let j = g.deg[s]; j < g.deg[s + 1]; j++) {
      const v = g.adjN[j], e = g.adjE[j];
      const st = 2 * e + (g.eA[e] === s ? 0 : 1);
      let w = edgeW(e, v);
      if (firstEdgeIn >= 0) w += turnCost(g, firstEdgeIn, s, e);
      if (w < dA[st]) { dA[st] = w; h.push(w + 0.25 * dist(g.lat[v], g.lon[v], tLat, tLon), st); }
    }
    let goal = -1;
    while (h.size) {
      const st = h.pop();
      const u = head(st), eIn = st >> 1, du = dA[st];
      if (u === t) { goal = st; break; }
      for (let j = g.deg[u]; j < g.deg[u + 1]; j++) {
        const v = g.adjN[j], e = g.adjE[j];
        const ns = 2 * e + (g.eA[e] === u ? 0 : 1);
        const nd = du + edgeW(e, v) + turnCost(g, eIn, u, e);
        if (nd < dA[ns]) {
          dA[ns] = nd; prev[ns] = st;
          h.push(nd + 0.25 * dist(g.lat[v], g.lon[v], tLat, tLon), ns);
        }
      }
    }
    if (goal < 0) return null;
    const edges = [];
    for (let st = goal; st >= 0; st = prev[st]) edges.push(st >> 1);
    edges.reverse();
    const nodes = [s];
    let v = s;
    for (const e of edges) { v = g.eA[e] === v ? g.eB[e] : g.eA[e]; nodes.push(v); }
    return { nodes, edges };
  }

  /* ---------------------------------------------------------------- loops */
  function mulberry(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function evaluate(g, path, target) {
    const counts = new Map();
    let len = 0, cost = 0, pen = 0;
    for (const e of path.edges) { counts.set(e, (counts.get(e) || 0) + 1); len += g.eLen[e]; cost += g.eCost[e]; }
    for (const v of path.nodes) pen += g.nPen[v];
    let repeat = 0;
    for (const [e, c] of counts) if (c > 1) repeat += g.eLen[e] * (c - 1);
    let turns = 0;
    for (let i = 1; i < path.edges.length; i++) if (turnCost(g, path.edges[i - 1], path.nodes[i], path.edges[i]) > 0) turns++;
    return { len, cost, pen, repeat, counts, turns };
  }

  // shape(scale) -> [[lat, lon], ...] corner targets (start excluded); scale 1 ≈ the target length.
  function circleShape(g, start, target, theta) {
    return (k) => {
      const r = (target / (2 * Math.PI)) * 0.78 * k;
      const [cLat, cLon] = offset(g.lat[start], g.lon[start], r * Math.sin(theta), r * Math.cos(theta));
      const pts = [];
      for (let i = 1; i <= 3; i++) {
        const phi = theta + Math.PI + (i * Math.PI) / 2;
        pts.push(offset(cLat, cLon, r * Math.sin(phi), r * Math.cos(phi)));
      }
      return { pts, snap: Math.max(300, r * 0.35), corner: false };
    };
  }
  // Rectangle with the start in one corner, sides along the street grid.
  function rectShape(g, start, target, angle, aspect) {
    const u = rad(angle), v = rad(angle + 90);
    return (k) => {
      const P = (target / 1.12) * k;
      const w = P / (2 * (1 + aspect)), h = w * aspect;
      const la = g.lat[start], lo = g.lon[start];
      const pts = [
        offset(la, lo, w * Math.sin(u), w * Math.cos(u)),
        offset(la, lo, w * Math.sin(u) + h * Math.sin(v), w * Math.cos(u) + h * Math.cos(v)),
        offset(la, lo, h * Math.sin(v), h * Math.cos(v)),
      ];
      return { pts, snap: Math.max(250, Math.min(w, h) * 0.3), corner: true };
    };
  }

  function buildLoop(g, start, target, shape, theta) {
    let k = 1;
    let best = null;
    for (let iter = 0; iter < 5; iter++) {
      const sh = shape(k);
      const wps = [start];
      let ok = true;
      for (const [wLat, wLon] of sh.pts) {
        const w = sh.corner ? cornerWaypoint(g, wLat, wLon, sh.snap) : goodWaypoint(g, wLat, wLon, sh.snap);
        if (w < 0) { ok = false; break; }
        wps.push(w);
      }
      if (!ok) { k *= 0.8; continue; }
      wps.push(start);
      const used = new Map();
      const nodes = [start], edges = [];
      for (let i = 0; i + 1 < wps.length; i++) {
        if (wps[i] === wps[i + 1]) continue;
        const seg = shortest(g, wps[i], wps[i + 1], used, 4, edges.length ? edges[edges.length - 1] : -1);
        if (!seg) { ok = false; break; }
        for (const e of seg.edges) used.set(e, (used.get(e) || 0) + 1);
        nodes.push(...seg.nodes.slice(1)); edges.push(...seg.edges);
      }
      if (!ok) { k *= 0.85; continue; }
      const path = { nodes, edges };
      const ev = evaluate(g, path, target);
      const cand = { path, ev, theta };
      // a loop that is a bit short can be topped up with a spur; a long one can't be shortened
      const err = (len) => (len > target ? (len - target) * 3 : target - len);
      if (!best || err(ev.len) < err(best.ev.len)) best = cand;
      if (ev.len <= target + 80 && ev.len >= target * TUNE.accept) break;
      k *= Math.min(1.6, Math.max(0.6, (target * 0.97) / ev.len));
    }
    return best;
  }

  function scoreLoop(c, target, prefs) {
    const { len, cost, pen, repeat } = c.ev;
    const budget = prefs.repeatKm * 1000 * 2; // there and back
    return cost / len + pen / target
      + 30 * Math.max(0, len - target - 100) / target
      + 30 * Math.max(0, target - len - 100) / target
      + 4 * Math.max(0, repeat - budget) / target
      + 0.15 * repeat / target
      + TUNE.turnScore * c.ev.turns / (target / 1000);
  }

  // Add a short out-and-back to reach the target distance exactly.
  function addSpur(g, loop, target) {
    const deficit = target - loop.ev.len;
    if (deficit < 60) return loop;
    const half = deficit / 2;
    const onRoute = new Set(loop.path.edges);
    let best = null;
    // try every few nodes along the route
    const E0 = loop.path.edges;
    for (let i = 1; i < loop.path.nodes.length - 1; i++) {
      const s = loop.path.nodes[i];
      if (g.deg[s + 1] - g.deg[s] < 3) continue;
      const eIn = E0[i - 1], eOut = E0[i];
      // walk away from the route along unused edges, counting turns: a straight spur
      // (e.g. running on past a corner and back) is the best one
      const stack = [{ v: s, len: 0, cost: 0, turns: 0, nodes: [s], edges: [] }];
      let steps = 0;
      while (stack.length && steps++ < 300) {
        const cur = stack.pop();
        if (cur.len >= half - 25) {
          if (cur.len <= half + 40) {
            const first = cur.edges[0], last = cur.edges[cur.edges.length - 1];
            // turn off the route, the turns out (and the same back), turn back onto the route
            const tc = turnCost(g, eIn, s, first) + 2 * cur.turns + turnCost(g, first, s, eOut);
            const q = (2 * cur.cost + tc) / Math.max(1, cur.len) - turnCost(g, eIn, s, eOut) / Math.max(1, cur.len);
            if (!best || q < best.q) best = { q, i, nodes: cur.nodes, edges: cur.edges };
          }
          continue;
        }
        for (let j = g.deg[cur.v]; j < g.deg[cur.v + 1]; j++) {
          const e = g.adjE[j], v = g.adjN[j];
          if (onRoute.has(e) || cur.edges.includes(e)) continue;
          const tc = cur.edges.length ? turnCost(g, cur.edges[cur.edges.length - 1], cur.v, e) : 0;
          if (tc >= 3000) continue;
          stack.push({ v, len: cur.len + g.eLen[e], cost: cur.cost + g.eCost[e] + g.nPen[v], turns: cur.turns + tc, nodes: cur.nodes.concat(v), edges: cur.edges.concat(e) });
        }
      }
    }
    if (!best) return loop;
    const N = loop.path.nodes, E = loop.path.edges;
    const backNodes = best.nodes.slice(0, -1).reverse();
    const nodes = N.slice(0, best.i + 1).concat(best.nodes.slice(1), backNodes.slice(1), N.slice(best.i + 1));
    const edges = E.slice(0, best.i).concat(best.edges, best.edges.slice().reverse(), E.slice(best.i));
    // sanity: rebuild nodes from edges to be safe
    const path = { nodes: [N[0]], edges };
    let v = N[0];
    for (const e of edges) { v = g.eA[e] === v ? g.eB[e] : g.eA[e]; path.nodes.push(v); }
    if (path.nodes[path.nodes.length - 1] !== N[0]) return loop;
    return { path, ev: evaluate(g, path, target), theta: loop.theta, spur: true };
  }

  function planLoops(g, startLat, startLon, targetM, opts = {}) {
    const prefs = g.prefs;
    const start = nearestNode(g, startLat, startLon, 400);
    if (start < 0) return { error: 'start' };
    const rnd = mulberry(opts.seed || 1);
    const shapes = [];
    if (TUNE.rect) {
      const angles = gridAngles(g, g.lat[start], g.lon[start], Math.max(1500, targetM * 0.3));
      const aspects = [1, 1.6, 1 / 1.6];
      angles.forEach((a0, ai) => {
        for (let q = 0; q < 4; q++) {
          for (const asp of ai === 0 ? aspects : [1]) {
            // seed varies the rectangle slightly so "another variant" finds new ones
            const jit = (rnd() - 0.5) * 0.25;
            shapes.push([rectShape(g, start, targetM, a0 + q * 90, asp * (1 + jit)), rad(a0 + q * 90)]);
          }
        }
      });
    }
    const dirs = opts.directions || TUNE.dirs;
    const base = rnd() * Math.PI * 2;
    for (let k = 0; k < dirs; k++) {
      const theta = base + (2 * Math.PI * k) / dirs + (rnd() - 0.5) * 0.3;
      shapes.push([circleShape(g, start, targetM, theta), theta]);
    }
    const cands = [];
    for (const [shape, theta] of shapes) {
      const c = buildLoop(g, start, targetM, shape, theta);
      if (c) {
        const f = addSpur(g, c, targetM);
        f.score = scoreLoop(f, targetM, prefs);
        cands.push(f);
      }
    }
    cands.sort((a, b) => a.score - b.score);
    // de-duplicate near-identical loops
    const out = [];
    for (const c of cands) {
      const set = new Set(c.path.edges);
      const dup = out.some((o) => { let same = 0; for (const e of o.path.edges) if (set.has(e)) same++; return same / o.path.edges.length > 0.7; });
      if (!dup) out.push(c);
    }
    return { start, loops: out.map((c) => describe(g, c, targetM)) };
  }

  /* ---------------------------------------------------------------- description, turns, GPX */
  const TYPE_NAME = {
    // accusative: "налево на дорожку"
    footway: 'дорожку', path: 'тропинку', track: 'полевую дорогу', cycleway: 'велодорожку', pedestrian: 'пешеходную улицу',
    bridleway: 'тропу', steps: 'лестницу', residential: 'улицу', living_street: 'жилую улицу', service: 'проезд',
    unclassified: 'дорогу', tertiary: 'дорогу', secondary: 'дорогу', primary: 'дорогу', road: 'дорогу',
  };

  function describe(g, loop, target) {
    const { nodes, edges } = loop.path;
    const pts = nodes.map((v) => [g.lat[v], g.lon[v]]);
    const cum = [0];
    for (const e of edges) cum.push(cum[cum.length - 1] + g.eLen[e]);
    const total = cum[cum.length - 1];

    // stats
    let paved = 0, unpaved = 0, green = 0;
    for (const e of edges) {
      const p = g.ePaved[e];
      if (p >= 0.7) paved += g.eLen[e]; else if (p <= 0.4) unpaved += g.eLen[e];
      green += g.eLen[e] * g.eGreen[e];
    }
    const crossings = { zebra: 0, signals: 0, nopriority: 0 };
    const crossPts = [];
    for (let i = 1; i < nodes.length - 1; i++) {
      const v = nodes[i]; let k = g.nKind[v];
      if (!k) continue;
      const wayIn = g.ways[g.eWay[edges[i - 1]]].highway, wayOut = g.ways[g.eWay[edges[i]]].highway;
      const carIn = CAR_ROADS.test(wayIn), carOut = CAR_ROADS.test(wayOut);
      if (carIn && carOut) continue; // running along the road, not crossing it
      if (k === 'implicit') { if (carIn || carOut) continue; k = 'nopriority'; }
      crossings[k]++;
      crossPts.push({ lat: g.lat[v], lon: g.lon[v], kind: k, at: cum[i] });
    }

    // repeated stretches (second time over the same edge)
    const seen = new Map();
    const repeatSegs = [];
    edges.forEach((e, i) => {
      const c = (seen.get(e) || 0) + 1; seen.set(e, c);
      if (c > 1) repeatSegs.push([pts[i], pts[i + 1]]);
    });

    // turns
    const turns = [];
    const pointBack = (i, m) => { let j = i; while (j > 0 && cum[i] - cum[j] < m) j--; return j; };
    const pointAhead = (i, m) => { let j = i; while (j < pts.length - 1 && cum[j] - cum[i] < m) j++; return j; };
    for (let i = 1; i < nodes.length - 1; i++) {
      const v = nodes[i];
      const junction = g.deg[v + 1] - g.deg[v] >= 3;
      const a = pointBack(i, 18), b = pointAhead(i, 18);
      if (a === i || b === i) continue;
      const bin = bearing(pts[a][0], pts[a][1], pts[i][0], pts[i][1]);
      const bout = bearing(pts[i][0], pts[i][1], pts[b][0], pts[b][1]);
      let d = bout - bin; while (d > 180) d -= 360; while (d < -180) d += 360;
      const uturn = Math.abs(d) >= 150 && edges[i] === edges[i - 1];
      if (!uturn && (!junction || Math.abs(d) < 35)) continue;
      const last = turns[turns.length - 1];
      if (last && cum[i] - last.at < 35) continue;
      const way = g.ways[g.eWay[edges[i]]];
      turns.push({
        at: cum[i], lat: pts[i][0], lon: pts[i][1],
        dir: uturn ? 'back' : d < 0 ? 'left' : 'right',
        onto: way.name || TYPE_NAME[way.highway] || '',
        named: !!way.name,
      });
    }

    const repeat = loop.ev.repeat;
    return {
      points: pts, length: total, target,
      stats: { paved, unpaved, other: total - paved - unpaved, green, repeat, crossings },
      repeatSegs, turns, crossPts, spur: !!loop.spur,
    };
  }

  const DIR_TEXT = { left: 'налево', right: 'направо', back: 'разворот' };
  function turnText(t) {
    const km = (t.at / 1000).toFixed(1).replace('.', ',');
    return `${km} км — ${DIR_TEXT[t.dir]}${t.dir !== 'back' && t.onto ? ` на ${t.onto}` : ''}`;
  }

  // Short course-point name for the watch (Garmin cuts long names), full text in <desc>.
  function shortTurn(t) {
    const d = { left: 'Налево', right: 'Направо', back: 'Разворот' }[t.dir];
    return t.dir !== 'back' && t.named ? `${d} ${t.onto}`.slice(0, 15) : d;
  }

  function toGPX(route, name) {
    const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
    const wpts = route.turns.map((t) => `  <wpt lat="${t.lat.toFixed(6)}" lon="${t.lon.toFixed(6)}"><name>${esc(shortTurn(t))}</name><desc>${esc(turnText(t))}</desc><sym>${t.dir === 'back' ? 'U-Turn' : t.dir === 'left' ? 'Left' : 'Right'}</sym><type>${t.dir === 'back' ? 'U-Turn' : t.dir === 'left' ? 'Left' : 'Right'}</type></wpt>`).join('\n');
    const pts = route.points.map(([la, lo]) => [la, lo]);
    // Garmin Connect on iOS refuses a GPX whose first and last track points are identical:
    // nudge the closing point by ~1 m.
    const a = pts[0], z = pts[pts.length - 1];
    if (pts.length > 1 && dist(a[0], a[1], z[0], z[1]) < 1.5) pts[pts.length - 1] = [z[0] + 0.00001, z[1]];
    const trk = pts.map(([la, lo]) => `      <trkpt lat="${la.toFixed(6)}" lon="${lo.toFixed(6)}"/>`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Пробежки" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${esc(name)}</name></metadata>
${wpts}
  <trk>
    <name>${esc(name)}</name>
    <type>running</type>
    <trkseg>
${trk}
    </trkseg>
  </trk>
</gpx>
`;
  }

  function overpassQuery(lat, lon, radius) {
    const R = Math.round(radius), LA = lat.toFixed(6), LO = lon.toFixed(6);
    return `[out:json][timeout:120];
way(around:${R},${LA},${LO})[highway][highway!~"^(motorway|motorway_link|trunk|trunk_link|construction|proposed|raceway|bus_guideway|platform|corridor|elevator|abandoned|razed)$"]->.w;
.w out body;
node(w.w);
out body;
(
  way(around:${R},${LA},${LO})[~"^(landuse|natural|leisure)$"~"^(forest|wood|park|nature_reserve|meadow|grass|grassland|heath|scrub|farmland|orchard|village_green|recreation_ground|residential|commercial|industrial|retail|water)$"];
  relation(around:${R},${LA},${LO})[type=multipolygon][~"^(landuse|natural|leisure)$"~"^(forest|wood|park|nature_reserve|meadow|grass|grassland|heath|scrub|farmland|residential|commercial|industrial|retail|water)$"];
);
out geom;`;
  }

  // Radius of map data needed for a loop of this length.
  const dataRadius = (targetM) => Math.min(9000, Math.max(1800, targetM * 0.32 + 700));

  const api = { TUNE, DEFAULT_PREFS, buildGraph, planLoops, toGPX, turnText, overpassQuery, dataRadius, dist };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RouteCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
