/* Fußballplätze Brandenburg – Daten: © OpenStreetMap-Mitwirkende (ODbL) */
'use strict';

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'
];
const CACHE_KEY = 'fussball-bb-v2';
const CACHE_MAX_AGE = 7 * 24 * 3600 * 1000;
const CLUB_RADIUS_M = 250;

const DISTRICTS_QUERY = `[out:json][timeout:60];
area["ISO3166-2"="DE-BB"]->.bb;
rel(area.bb)["boundary"="administrative"]["admin_level"="6"];
out tags;`;

function chunkQuery(areaId) {
  return `[out:json][timeout:120];
area(${3600000000 + areaId})->.a;
(
  nwr["leisure"~"^(pitch|stadium|sports_centre)$"]["sport"~"(^|;)(soccer|football)(;|$)"](area.a);
  nwr["club"="sport"]["sport"~"(^|;)(soccer|football)(;|$)"](area.a);
  nwr["amenity"="clubhouse"]["sport"~"(^|;)(soccer|football)(;|$)"](area.a);
);
out center tags bb;`;
}

/* ---------- Datenverarbeitung (rein, testbar) ---------- */

function haversine(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function pointOf(el) {
  if (el.type === 'node') return [el.lat, el.lon];
  if (el.center) return [el.center.lat, el.center.lon];
  return null;
}

function inBounds(p, bb) {
  return bb && p[0] >= bb.minlat && p[0] <= bb.maxlat && p[1] >= bb.minlon && p[1] <= bb.maxlon;
}

function surfaceClass(s) {
  if (!s) return 'other';
  s = s.toLowerCase();
  if (/grass|turf/.test(s)) return 'grass';
  if (/artificial|rubber|plastic|synthetic/.test(s)) return 'artificial';
  if (/ash|clay|gravel|sand|dirt|compacted|unpaved|asphalt|concrete|paved|tartan|fine_gravel|cinder/.test(s)) return 'hard';
  return 'other';
}
const SURFACE_LABEL = { grass: 'Rasen', artificial: 'Kunstrasen', hard: 'Asche / Hartplatz', other: 'unbekannt / sonstige' };

function clubNameOf(t) {
  return t.operator || t.club_name || t['club:name'] || (t.club === 'sport' ? t.name : null) || null;
}

/** Wandelt Overpass-Elemente in Plätze mit (soweit möglich) zugeordnetem Verein um. */
function processElements(elements) {
  const pitches = [], clubs = [], areas = [];
  for (const el of elements) {
    const t = el.tags || {}, p = pointOf(el);
    if (!p) continue;
    const isClub = t.club === 'sport' || t.amenity === 'clubhouse';
    const leis = t.leisure;
    if (isClub) clubs.push({ name: t.name || t.operator, p, el });
    if (leis === 'stadium' || leis === 'sports_centre') areas.push({ el, p, t, bb: el.bounds });
    if (leis === 'pitch' || leis === 'stadium' || leis === 'sports_centre') pitches.push({ el, p, t });
  }
  const namedClubs = clubs.filter(c => c.name);

  const out = [];
  for (const { el, p, t } of pitches) {
    // Sportanlagen/Stadien, die ein Platz enthält, nur dann als eigener Eintrag, wenn kein Platz darin liegt
    let club = clubNameOf(t), src = club ? 'OSM-Tag (operator/club)' : null;

    if (!club) { // 1) umschließende Sportanlage mit Verein/Betreiber
      for (const a of areas) {
        if (a.el === el) continue;
        if (inBounds(p, a.bb)) {
          const c = clubNameOf(a.t) || null;
          if (c) { club = c; src = 'umschließende Sportanlage'; break; }
        }
      }
    }
    if (!club) { // 2) nächstgelegener Verein im Umkreis (Näherung!)
      let best = null, bd = CLUB_RADIUS_M;
      for (const c of namedClubs) {
        const d = haversine(p, c.p);
        if (d < bd) { bd = d; best = c; }
      }
      if (best) { club = best.name; src = `Näherung (Verein ~${Math.round(bd)} m entfernt)`; }
    }
    out.push({
      id: el.type + '/' + el.id,
      osm: `https://www.openstreetmap.org/${el.type}/${el.id}`,
      kind: t.leisure,
      name: t.name || null,
      club: club || null,
      clubSource: src,
      guess: !!src && src.startsWith('Näherung'),
      surface: t.surface || null,
      sc: surfaceClass(t.surface),
      lit: t.lit || null,
      access: t.access || null,
      city: t['addr:city'] || null,
      street: t['addr:street'] ? t['addr:street'] + (t['addr:housenumber'] ? ' ' + t['addr:housenumber'] : '') : null,
      website: t.website || t['contact:website'] || null,
      lat: p[0], lon: p[1]
    });
  }
  // Duplikate vermeiden: Sportanlage/Stadium, in der bereits einzelne Plätze liegen, ausblenden
  const real = out.filter(o => o.kind === 'pitch');
  return out.filter(o => {
    if (o.kind === 'pitch') return true;
    const a = areas.find(x => x.el.type + '/' + x.el.id === o.id);
    return !real.some(r => inBounds([r.lat, r.lon], a && a.bb));
  });
}

/* ---------- Laden ---------- */

async function overpass(query, label) {
  let lastErr;
  for (let round = 0; round < 2; round++) {
    for (const url of ENDPOINTS) {
      try {
        setStatus(`${label} (${new URL(url).host})`);
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'data=' + encodeURIComponent(query)
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        if (!j.elements) throw new Error('Unerwartete Antwort');
        // Overpass liefert bei Timeout/Speichermangel HTTP 200 mit "remark" und evtl. unvollständigen Daten
        if (j.remark && /error|timed out|out of memory/i.test(j.remark)) throw new Error(j.remark);
        return j;
      } catch (e) { lastErr = e; }
    }
    await new Promise(res => setTimeout(res, 3000));
  }
  throw lastErr || new Error('Overpass nicht erreichbar');
}

/** Lädt Brandenburg landkreisweise; liefert alle Elemente (ohne Duplikate). */
async function fetchAll(onProgress) {
  const d = await overpass(DISTRICTS_QUERY, 'Ermittle Landkreise …');
  const ds = d.elements.filter(e => e.type === 'relation')
    .map(e => ({ id: e.id, name: e.tags && e.tags.name || String(e.id) }));
  if (ds.length < 10) throw new Error('Landkreise nicht vollständig geladen (' + ds.length + ')');
  const seen = new Map();
  for (let i = 0; i < ds.length; i++) {
    const j = await overpass(chunkQuery(ds[i].id), `Lade ${ds[i].name} (${i + 1}/${ds.length}) …`);
    for (const el of j.elements) seen.set(el.type + '/' + el.id, el);
    if (onProgress) onProgress(i + 1, ds.length, seen.size);
  }
  return Array.from(seen.values());
}

function readCache() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY));
    if (c && Date.now() - c.t < CACHE_MAX_AGE) return c;
  } catch (e) {}
  return null;
}
function writeCache(places) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify({ t: Date.now(), places })); } catch (e) {}
}

/* ---------- UI ---------- */

if (typeof document !== 'undefined' && document.getElementById('map')) {
  const $ = id => document.getElementById(id);
  let places = [], markers = new Map(), shown = [];

  const map = L.map('map', { preferCanvas: true }).setView([52.4, 13.2], 8);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>-Mitwirkende'
  }).addTo(map);
  const cluster = L.markerClusterGroup({ chunkedLoading: true, maxClusterRadius: 45 });
  map.addLayer(cluster);

  const legend = L.control({ position: 'bottomright' });
  legend.onAdd = () => {
    const d = L.DomUtil.create('div', 'legend');
    d.innerHTML = '<i style="background:#1f7a3a"></i>mit Verein<br><i style="background:#e08a00"></i>ohne Verein (in OSM)';
    return d;
  };
  legend.addTo(map);

  window.setStatus = (msg, err) => { $('status').textContent = msg; $('status').className = err ? 'err' : ''; };
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const title = p => p.name || (p.club ? `Platz (${p.club})` : 'Fußballplatz (ohne Namen)');

  function popup(p) {
    const rows = [];
    rows.push(['Verein', p.club ? esc(p.club) + (p.guess ? ' <em>(vermutet)</em>' : '') : '<em>in OSM nicht erfasst</em>']);
    if (p.clubSource) rows.push(['Quelle', esc(p.clubSource)]);
    rows.push(['Belag', SURFACE_LABEL[p.sc] + (p.surface ? ` (${esc(p.surface)})` : '')]);
    if (p.lit) rows.push(['Flutlicht', p.lit === 'yes' ? 'ja' : esc(p.lit)]);
    if (p.street || p.city) rows.push(['Adresse', esc([p.street, p.city].filter(Boolean).join(', '))]);
    if (p.website && /^https?:\/\//.test(p.website)) rows.push(['Web', `<a href="${esc(p.website)}" target="_blank" rel="noopener">${esc(p.website)}</a>`]);
    return `<div class="popup"><h3>${esc(title(p))}</h3><table>${rows.map(r => `<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join('')}</table>
      <p><a href="${p.osm}" target="_blank" rel="noopener">In OpenStreetMap ansehen / ergänzen</a></p></div>`;
  }

  function buildMarkers() {
    cluster.clearLayers(); markers.clear();
    for (const p of places) {
      const m = L.marker([p.lat, p.lon], {
        icon: L.divIcon({ className: '', html: `<div class="pin ${p.club ? 'club' : 'noclub'}"></div>`, iconSize: [14, 14] })
      }).bindPopup(() => popup(p));
      markers.set(p.id, m);
    }
  }

  function filtered() {
    const q = $('search').value.trim().toLowerCase();
    const only = $('onlyClub').checked, sf = $('surface').value, view = $('inView').checked;
    const b = map.getBounds();
    return places.filter(p => {
      if (only && !p.club) return false;
      if (sf && p.sc !== sf) return false;
      if (view && !b.contains([p.lat, p.lon])) return false;
      if (q && !`${p.name || ''} ${p.club || ''} ${p.city || ''} ${p.street || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function refresh() {
    shown = filtered();
    cluster.clearLayers();
    cluster.addLayers(shown.map(p => markers.get(p.id)));
    const withClub = shown.filter(p => p.club).length;
    $('count').textContent = `${shown.length} Plätze · ${withClub} mit Verein`;
    const ul = $('list'); ul.innerHTML = '';
    const frag = document.createDocumentFragment();
    shown.slice(0, 300).forEach(p => {
      const li = document.createElement('li');
      li.innerHTML = `<div class="n">${esc(title(p))}</div>` +
        (p.club ? `<div class="c ${p.guess ? 'guess' : ''}">${esc(p.club)}${p.guess ? ' (vermutet)' : ''}</div>` : '') +
        `<div class="m">${esc([p.city, SURFACE_LABEL[p.sc]].filter(Boolean).join(' · '))}</div>`;
      li.onclick = () => {
        const m = markers.get(p.id);
        cluster.zoomToShowLayer(m, () => m.openPopup());
      };
      frag.appendChild(li);
    });
    ul.appendChild(frag);
    if (shown.length > 300) { const li = document.createElement('li'); li.textContent = `… und ${shown.length - 300} weitere (Filter nutzen oder Karte zoomen)`; li.style.cursor = 'default'; ul.appendChild(li); }
  }

  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  $('btnCsv').onclick = () => {
    const cols = ['id', 'name', 'club', 'clubSource', 'surface', 'lit', 'city', 'street', 'website', 'lat', 'lon', 'osm'];
    const cell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    download('fussballplaetze-brandenburg.csv', '﻿' + [cols.join(';')].concat(shown.map(p => cols.map(c => cell(p[c])).join(';'))).join('\n'), 'text/csv;charset=utf-8');
  };
  $('btnGeo').onclick = () => download('fussballplaetze-brandenburg.geojson', JSON.stringify({
    type: 'FeatureCollection',
    features: shown.map(p => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: p }))
  }), 'application/geo+json');

  async function load(force) {
    const c = !force && readCache();
    if (c) {
      places = c.places;
      setStatus(`Aus Cache geladen (Stand ${new Date(c.t).toLocaleDateString('de-DE')}).`);
    } else {
      try {
        const els = await fetchAll((i, n, total) => {
          setStatus(`Landkreis ${i}/${n} geladen · ${total} Objekte bisher …`);
        });
        places = processElements(els);
        if (places.length < 500) throw new Error('Nur ' + places.length + ' Plätze gefunden – Ergebnis wirkt unvollständig, nicht gespeichert');
        writeCache(places);
        setStatus(`Frisch geladen: ${new Date().toLocaleString('de-DE')} · © OpenStreetMap-Mitwirkende`);
      } catch (e) {
        setStatus('Fehler beim Laden der OSM-Daten: ' + e.message + ' – bitte später erneut versuchen.', true);
        return;
      }
    }
    buildMarkers(); refresh();
    if (places.length) map.fitBounds(L.latLngBounds(places.map(p => [p.lat, p.lon])).pad(0.05));
  }

  let t; $('search').addEventListener('input', () => { clearTimeout(t); t = setTimeout(refresh, 150); });
  ['onlyClub', 'surface', 'inView'].forEach(id => $(id).addEventListener('change', refresh));
  map.on('moveend', () => { if ($('inView').checked) refresh(); });
  $('btnReload').onclick = () => load(true);
  window.__app = { load, get places() { return places; }, processElements };
  load(false);
}

if (typeof module !== 'undefined') module.exports = { processElements, surfaceClass, haversine };
