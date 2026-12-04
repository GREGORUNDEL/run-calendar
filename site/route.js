/* Route planner tab: loop routes on OSM data, planned in a worker (route-worker.js + route-core.js).
   Relies on loadLeaflet() and haptic() from app.js. No start point is stored anywhere. */
(() => {
  const V = 1;
  const $ = (id) => document.getElementById(id);
  const LS_KEY = 'runCalendar.route';
  const DEF = { km: 10, prefs: { nature: 0.3, surface: 0, avoidWaiting: true, avoidSteps: true, repeatKm: 1 } };

  const saved = (() => { try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch { return {}; } })();
  const cfg = { km: saved.km || DEF.km, prefs: { ...DEF.prefs, ...(saved.prefs || {}) } };
  const save = () => { try { localStorage.setItem(LS_KEY, JSON.stringify(cfg)); } catch { /* private mode */ } };

  const st = {
    L: null, map: null, layer: null, startMarker: null, meMarker: null,
    me: null, start: null, customStart: false,
    worker: null, reqId: 0, busy: false,
    result: null, idx: 0, seed: 1, turnMarkers: [],
  };

  const fmtKm = (m, d = 1) => (m / 1000).toFixed(d).replace('.', ',');
  const kmLabel = (km) => `${String(km).replace('.', ',')} км`;
  const plural = (n, one, few, many) => {
    const a = n % 10, b = n % 100;
    return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
  };
  const tap = () => { try { haptic(); } catch { /* app.js not ready */ } };

  /* ------------------------------------------------------------ tabs */
  function setTab(name) {
    const route = name === 'route';
    document.querySelectorAll('.tab').forEach((b) => {
      const on = b.dataset.tab === name;
      b.classList.toggle('on', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    $('routeView').hidden = !route;
    document.body.classList.toggle('route-on', route);
    if (route) openRoute();
  }
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
    if (b.classList.contains('on')) return;
    tap();
    setTab(b.dataset.tab);
  }));

  // Hide the tab bar while the run sheet is up.
  const runSheet = $('runSheet');
  new MutationObserver(() => document.body.classList.toggle('sheet-up', !runSheet.hidden))
    .observe(runSheet, { attributes: true, attributeFilter: ['hidden'] });

  /* ------------------------------------------------------------ map */
  async function openRoute() {
    if (st.map) { st.map.invalidateSize(); return; }
    status('Загружаю карту…', true);
    try {
      st.L = await loadLeaflet();
    } catch {
      status('Не удалось загрузить карту. Проверь интернет.', false, true);
      return;
    }
    status('');
    const L = st.L;
    st.map = L.map('routeMap', { zoomControl: false, attributionControl: false, zoomSnap: 0.25 }).setView([52.2, 5.3], 8);
    L.control.attribution({ position: 'topright', prefix: false }).addTo(st.map);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(st.map);
    st.layer = L.layerGroup().addTo(st.map);
    const zoomClass = () => $('routeMap').classList.toggle('zoom-far', st.map.getZoom() < 15);
    st.map.on('zoomend', zoomClass);
    zoomClass();
    st.map.on('click', (e) => {
      if (st.result || st.busy) return;
      tap();
      setStart(e.latlng.lat, e.latlng.lng, true);
    });
    locate(true);
  }

  function locate(initial) {
    if (!navigator.geolocation) {
      startText();
      return;
    }
    if (initial) $('rpStart').textContent = 'Старт: ищу твоё место…';
    navigator.geolocation.getCurrentPosition((pos) => {
      st.me = [pos.coords.latitude, pos.coords.longitude];
      const L = st.L;
      if (!st.meMarker) {
        st.meMarker = L.marker(st.me, { icon: L.divIcon({ className: '', html: '<div class="rt-me"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }), interactive: false, keyboard: false }).addTo(st.map);
      } else st.meMarker.setLatLng(st.me);
      if (st.result) { st.map.panTo(st.me); return; }
      if (!st.customStart || !initial) setStart(st.me[0], st.me[1], false);
      st.map.setView(st.start, 15);
    }, () => {
      startText(true);
    }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  }

  function setStart(lat, lon, custom) {
    st.start = [lat, lon];
    st.customStart = custom;
    const L = st.L;
    if (!st.startMarker) {
      st.startMarker = L.marker(st.start, {
        icon: L.divIcon({ className: '', html: '<div class="rt-start"></div>', iconSize: [22, 22], iconAnchor: [11, 11] }),
        draggable: true, zIndexOffset: 1000, keyboard: false,
      }).addTo(st.map);
      st.startMarker.on('dragend', () => {
        const p = st.startMarker.getLatLng();
        tap();
        clearRoute();
        st.start = [p.lat, p.lng];
        st.customStart = true;
        startText();
      });
    } else st.startMarker.setLatLng(st.start);
    startText();
  }

  function startText(geoFailed) {
    const el = $('rpStart');
    if (!st.start) {
      el.textContent = geoFailed ? 'Не вижу твоё место — нажми на карту, где старт' : 'Нажми на карту, где старт';
      $('rpBuild').disabled = true;
      return;
    }
    $('rpBuild').disabled = false;
    if (st.customStart) {
      el.innerHTML = 'Старт: точка на карте' + (st.me ? ' · <button type="button" id="rpBackMe">от моего места</button>' : '');
      const b = $('rpBackMe');
      if (b) b.addEventListener('click', () => { tap(); setStart(st.me[0], st.me[1], false); st.map.panTo(st.me); });
    } else el.textContent = 'Старт: моё место';
  }

  $('rtLocate').addEventListener('click', () => { tap(); if (st.map) locate(false); });

  /* ------------------------------------------------------------ distance + settings */
  function setKm(v) {
    cfg.km = Math.min(30, Math.max(2, Math.round(v * 2) / 2));
    $('rpKm').textContent = kmLabel(cfg.km);
    $('rpRange').value = cfg.km;
    $('rpMinus').disabled = cfg.km <= 2;
    $('rpPlus').disabled = cfg.km >= 30;
    save();
  }
  $('rpRange').addEventListener('input', (e) => setKm(+e.target.value));
  $('rpRange').addEventListener('change', tap);
  $('rpMinus').addEventListener('click', () => { tap(); setKm(cfg.km - 0.5); });
  $('rpPlus').addEventListener('click', () => { tap(); setKm(cfg.km + 0.5); });
  setKm(cfg.km);

  let prefsAtOpen = '';
  function openSettings() {
    $('rsNature').value = cfg.prefs.nature;
    $('rsSurface').value = cfg.prefs.surface;
    $('rsWaiting').checked = cfg.prefs.avoidWaiting;
    $('rsSteps').checked = cfg.prefs.avoidSteps;
    repText();
    prefsAtOpen = JSON.stringify(cfg.prefs);
    $('rtSettings').hidden = false;
  }
  function closeSettings() {
    $('rtSettings').hidden = true;
    save();
    if (st.result && JSON.stringify(cfg.prefs) !== prefsAtOpen) plan(false);
  }
  function repText() {
    $('rsRep').textContent = cfg.prefs.repeatKm === 0 ? 'нет' : kmLabel(cfg.prefs.repeatKm);
    $('rsRepMinus').disabled = cfg.prefs.repeatKm <= 0;
    $('rsRepPlus').disabled = cfg.prefs.repeatKm >= 3;
  }
  $('rtSettingsBtn').addEventListener('click', () => { tap(); openSettings(); });
  document.querySelectorAll('[data-close-rts]').forEach((b) => b.addEventListener('click', closeSettings));
  $('rsNature').addEventListener('input', (e) => { cfg.prefs.nature = +e.target.value; });
  $('rsSurface').addEventListener('input', (e) => { cfg.prefs.surface = +e.target.value; });
  $('rsNature').addEventListener('change', tap);
  $('rsSurface').addEventListener('change', tap);
  $('rsWaiting').addEventListener('change', (e) => { tap(); cfg.prefs.avoidWaiting = e.target.checked; });
  $('rsSteps').addEventListener('change', (e) => { tap(); cfg.prefs.avoidSteps = e.target.checked; });
  $('rsRepMinus').addEventListener('click', () => { tap(); cfg.prefs.repeatKm = Math.max(0, cfg.prefs.repeatKm - 0.5); repText(); });
  $('rsRepPlus').addEventListener('click', () => { tap(); cfg.prefs.repeatKm = Math.min(3, cfg.prefs.repeatKm + 0.5); repText(); });

  /* ------------------------------------------------------------ planning */
  function status(text, spinning, err) {
    const el = $('rpStatus');
    el.hidden = !text;
    el.classList.toggle('err', !!err);
    el.innerHTML = text ? (spinning ? '<span class="spin"></span>' : '') + text : '';
  }

  function getWorker() {
    if (!st.worker) {
      st.worker = new Worker(`route-worker.js?v=${V}`);
      st.worker.onmessage = onWorker;
      st.worker.onerror = () => { st.worker = null; done(); status('Что-то сломалось при расчёте. Попробуй ещё раз.', false, true); };
    }
    return st.worker;
  }

  function plan(newSeed) {
    if (!st.start || st.busy) return;
    if (newSeed) st.seed += 1;
    st.busy = true;
    $('rpBuild').disabled = true;
    $('rpOther').disabled = true;
    status('Строю маршрут…', true);
    const id = ++st.reqId;
    getWorker().postMessage({
      id, type: 'plan', lat: st.start[0], lon: st.start[1],
      target: cfg.km * 1000, prefs: { ...cfg.prefs }, seed: st.seed,
    });
  }

  function done() {
    st.busy = false;
    $('rpBuild').disabled = !st.start;
    $('rpOther').disabled = false;
  }

  const ERR = {
    start: 'Рядом со стартом нет подходящих дорожек — поставь точку ближе к дороге или тропе.',
    none: 'Не получилось собрать круг такой длины отсюда. Попробуй другую длину или старт.',
    net: 'Не удалось загрузить дорожки вокруг. Проверь интернет и попробуй ещё раз.',
  };

  function onWorker(ev) {
    const msg = ev.data;
    if (msg.id !== st.reqId) return;
    if (msg.type === 'progress') { status(msg.text, true); return; }
    done();
    if (msg.type === 'error') { status(ERR[msg.reason] || ERR.none, false, true); return; }
    status('');
    st.result = msg;
    st.idx = 0;
    show();
  }

  $('rpBuild').addEventListener('click', () => { tap(); plan(false); });
  $('rpOther').addEventListener('click', () => {
    tap();
    if (!st.result) return;
    if (st.idx + 1 < st.result.loops.length) { st.idx += 1; show(); } else plan(true);
  });
  $('rpClose').addEventListener('click', () => { tap(); clearRoute(); });

  function clearRoute() {
    st.result = null;
    st.layer && st.layer.clearLayers();
    st.turnMarkers = [];
    $('rpPlan').hidden = false;
    $('rpResult').hidden = true;
    status('');
  }

  /* ------------------------------------------------------------ drawing */
  const ARROW = {
    left: '<svg viewBox="0 0 24 24"><path d="M16 20v-7a4 4 0 0 0-4-4H6m3.5-3.5L6 9l3.5 3.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    right: '<svg viewBox="0 0 24 24"><path d="M8 20v-7a4 4 0 0 1 4-4h6m-3.5-3.5L18 9l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    back: '<svg viewBox="0 0 24 24"><path d="M7 20V10a5 5 0 0 1 10 0v7m-3.5-3.5L17 17l3.5-3.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  function show() {
    const L = st.L, r = st.result.loops[st.idx], map = st.map;
    st.layer.clearLayers();
    const pts = r.points;
    L.polyline(pts, { color: '#fff', weight: 9, opacity: 0.95, interactive: false, lineJoin: 'round' }).addTo(st.layer);
    L.polyline(pts, { color: '#ff9f0a', weight: 5, interactive: false, lineJoin: 'round' }).addTo(st.layer);

    // stretches run twice: dark dots over the orange line
    const runs = [];
    for (const [a, b] of r.repeatSegs) {
      const last = runs[runs.length - 1];
      if (last && last[last.length - 1][0] === a[0] && last[last.length - 1][1] === a[1]) last.push(b);
      else runs.push([a, b]);
    }
    for (const line of runs) L.polyline(line, { color: '#1c1c1e', weight: 3, dashArray: '0.1 8', lineCap: 'round', interactive: false }).addTo(st.layer);

    // km marks, which also show the direction of travel
    let acc = 0, next = 1000;
    for (let i = 1; i < pts.length; i++) {
      const d = map.distance(pts[i - 1], pts[i]);
      while (acc + d >= next && next < r.length - 150) {
        const f = (next - acc) / d;
        const p = [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f];
        L.marker(p, { icon: L.divIcon({ className: '', html: `<div class="rt-km">${next / 1000}</div>`, iconSize: [0, 0] }), interactive: false, keyboard: false }).addTo(st.layer);
        next += 1000;
      }
      acc += d;
    }

    for (const c of r.crossPts) {
      L.marker([c.lat, c.lon], { icon: L.divIcon({ className: '', html: `<div class="rt-cross ${c.kind}"></div>`, iconSize: [0, 0] }), interactive: false, keyboard: false }).addTo(st.layer);
    }

    const texts = st.result.turnTexts[st.idx];
    st.turnMarkers = r.turns.map((t, i) => {
      const m = L.marker([t.lat, t.lon], {
        icon: L.divIcon({ className: '', html: `<div class="rt-turn ${t.dir}">${ARROW[t.dir]}<span>${fmtKm(t.at)}</span></div>`, iconSize: [0, 0] }),
        keyboard: false, riseOnHover: true,
      }).addTo(st.layer);
      m.bindPopup(texts[i], { closeButton: false, offset: [0, -8], autoPanPaddingTopLeft: [16, 110] });
      m.on('click', tap);
      return m;
    });

    $('rpPlan').hidden = true;
    $('rpResult').hidden = false;
    fillStats(r);
    fit(pts);
  }

  function fit(pts) {
    const topH = document.querySelector('.route-top').getBoundingClientRect().bottom;
    const panelTop = $('routePanel').getBoundingClientRect().top;
    st.map.fitBounds(st.L.latLngBounds(pts), {
      paddingTopLeft: [24, topH + 24],
      paddingBottomRight: [24, window.innerHeight - panelTop + 24],
      maxZoom: 16,
    });
  }

  function fillStats(r) {
    const s = r.stats, len = r.length;
    const pct = (v) => Math.round((v / len) * 100);
    $('rpLen').textContent = `${fmtKm(len, 2)} км`;
    const n = st.result.loops.length;
    $('rpSub').textContent = `Вариант ${st.idx + 1} из ${n}${r.spur ? ' · с разворотом' : ''}`;
    $('rpBar').innerHTML =
      `<i style="width:${pct(s.paved)}%;background:#d1d1d6"></i>` +
      `<i style="width:${pct(s.unpaved)}%;background:#c69c6d"></i>`;
    const c = s.crossings;
    const parts = [];
    if (c.zebra) parts.push(`${c.zebra} ${plural(c.zebra, 'зебра', 'зебры', 'зебр')}`);
    if (c.signals) parts.push(`${c.signals} ${plural(c.signals, 'светофор', 'светофора', 'светофоров')}`);
    if (c.nopriority) parts.push(`${c.nopriority} без приоритета`);
    $('rpStats').innerHTML = `
      <div><dt><i style="background:#d1d1d6"></i>Асфальт</dt><dd>${pct(s.paved)} %</dd></div>
      <div><dt><i style="background:#c69c6d"></i>Грунт</dt><dd>${pct(s.unpaved)} %</dd></div>
      <div><dt>Зелень</dt><dd>${pct(s.green)} %</dd></div>
      <div><dt>Повторы</dt><dd>${s.repeat >= 50 ? fmtKm(s.repeat) + ' км' : 'нет'}</dd></div>
      <div class="wide-stat"><dt>Переходы</dt><dd>${parts.length ? parts.join(', ') : 'нет'}</dd></div>`;
  }

  /* ------------------------------------------------------------ turns list */
  $('rpTurns').addEventListener('click', () => {
    tap();
    const r = st.result.loops[st.idx], texts = st.result.turnTexts[st.idx];
    $('turnList').innerHTML = r.turns.length
      ? r.turns.map((t, i) => `<li><button data-i="${i}"><span class="tk">${fmtKm(t.at)}</span><span class="ta">${ARROW[t.dir]}</span><span>${texts[i].replace(/^[\d,]+ км — /, '')}</span></button></li>`).join('')
      : '<li><p class="note">Поворотов нет.</p></li>';
    $('rtTurns').hidden = false;
  });
  $('turnList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-i]');
    if (!b) return;
    tap();
    $('rtTurns').hidden = true;
    const m = st.turnMarkers[+b.dataset.i];
    st.map.setView(m.getLatLng(), 17);
    m.openPopup();
  });
  document.querySelectorAll('[data-close-rtt]').forEach((b) => b.addEventListener('click', () => { $('rtTurns').hidden = true; }));

  /* ------------------------------------------------------------ GPX */
  $('rpGpx').addEventListener('click', async () => {
    tap();
    const r = st.result.loops[st.idx];
    const gpx = st.result.gpx[st.idx];
    const name = `krug-${fmtKm(r.length).replace(',', '-')}km.gpx`;
    const file = new File([gpx], name, { type: 'application/gpx+xml' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); } catch { /* cancelled */ }
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  });

  window.addEventListener('resize', () => { if (st.map && !$('routeView').hidden) st.map.invalidateSize(); });
})();
