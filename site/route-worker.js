/* Route planner worker: downloads OSM data from Overpass, builds the graph and plans loops,
   so the page stays responsive. Messages in: {id, type: 'plan', lat, lon, target, prefs, seed}.
   Messages out: {id, type: 'progress', text} and {id, type: 'result', ...} / {id, type: 'error', ...}. */
importScripts('route-core.js?v=1');

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

let area = null;      // {lat, lon, radius, osm}
let graph = null;     // graph for area + prefsKey
let graphKey = '';

async function fetchOverpass(query, report) {
  let lastErr = null;
  for (let i = 0; i < ENDPOINTS.length; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 75000);
    try {
      const res = await fetch(ENDPOINTS[i], {
        method: 'POST',
        body: 'data=' + encodeURIComponent(query),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      if (!json.elements || !json.elements.length) throw new Error('empty');
      return json;
    } catch (e) {
      lastErr = e;
      if (i < ENDPOINTS.length - 1) report('Сервер карт не ответил, пробую другой…');
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('overpass');
}

async function ensureArea(lat, lon, target, report) {
  const need = RouteCore.dataRadius(target);
  if (area && RouteCore.dist(lat, lon, area.lat, area.lon) + need * 0.92 <= area.radius) return;
  report('Загружаю дорожки вокруг…');
  const radius = need;
  const osm = await fetchOverpass(RouteCore.overpassQuery(lat, lon, radius), report);
  area = { lat, lon, radius, osm };
  graph = null; graphKey = '';
}

function ensureGraph(prefs) {
  const key = JSON.stringify(prefs);
  if (graph && graphKey === key) return;
  graph = RouteCore.buildGraph(area.osm, prefs);
  graphKey = key;
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  const report = (text) => self.postMessage({ id: msg.id, type: 'progress', text });
  try {
    if (msg.type !== 'plan') return;
    await ensureArea(msg.lat, msg.lon, msg.target, report);
    report('Строю маршрут…');
    ensureGraph(msg.prefs);
    const res = RouteCore.planLoops(graph, msg.lat, msg.lon, msg.target, { seed: msg.seed, directions: 10 });
    if (res.error || !res.loops.length) {
      self.postMessage({ id: msg.id, type: 'error', reason: res.error === 'start' ? 'start' : 'none' });
      return;
    }
    const gpx = res.loops.map((r, i) => RouteCore.toGPX(r, `Круг ${(msg.target / 1000).toFixed(1).replace('.', ',').replace(',0', '')} км`));
    const turnTexts = res.loops.map((r) => r.turns.map(RouteCore.turnText));
    self.postMessage({ id: msg.id, type: 'result', loops: res.loops, gpx, turnTexts });
  } catch (e) {
    self.postMessage({ id: msg.id, type: 'error', reason: 'net', detail: String(e && e.message || e) });
  }
};
