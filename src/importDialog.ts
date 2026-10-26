// "Import z mapy" dialog: pick an area on a map and import its streets from OpenStreetMap.
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import './importDialog.css';
import type { App } from './main';
import { importArea } from './osm/import';
import { ImportError, ImportParams, Detail } from './osm/types';

const STORE_KEY = 'ruch-miejski.import';
const DEFAULT: ImportParams = { lat: 54.5165, lon: 18.5403, radius: 500, detail: 'all' };
const R_MIN = 300, R_MAX = 1000, R_STEP = 50, R_WARN = 700;
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap contributors</a>';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search?format=json&limit=5&accept-language=pl&q=';

/** Nominatim allows at most one request per second; shared across dialog openings. */
let lastSearchAt = 0;
/** Only one dialog at a time. */
let openDialog: { close(): void } | null = null;

interface NominatimHit { display_name: string; lat: string; lon: string }

function loadParams(): ImportParams {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return { ...DEFAULT };
    const p = JSON.parse(raw) as Partial<ImportParams>;
    const ok = (v: unknown, lo: number, hi: number) => typeof v === 'number' && isFinite(v) && v >= lo && v <= hi;
    if (!ok(p.lat, -85, 85) || !ok(p.lon, -180, 180)) return { ...DEFAULT };
    const radius = ok(p.radius, R_MIN, R_MAX) ? Math.round(p.radius! / R_STEP) * R_STEP : DEFAULT.radius;
    const detail: Detail = p.detail === 'main' || p.detail === 'all' ? p.detail : DEFAULT.detail;
    return { lat: p.lat!, lon: p.lon!, radius, detail };
  } catch {
    return { ...DEFAULT };
  }
}

function saveParams(p: ImportParams) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(p)); } catch { /* storage unavailable */ }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function openImportDialog(app: App): void {
  if (openDialog) return;
  const p = loadParams();
  let closed = false;
  let busy = false;
  let importSeq = 0;
  let searchCtl: AbortController | null = null;
  let importCtl: AbortController | null = null;

  // ---------- DOM
  const root = el('div', 'modal imp-modal');
  root.tabIndex = -1;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', 'Import z mapy');
  const dlg = el('div', 'imp-dialog');
  const mapEl = el('div', 'imp-map');
  const side = el('div', 'imp-side');
  dlg.append(mapEl, side);
  root.append(dlg);

  const head = el('div', 'imp-head');
  const title = el('h2', undefined, 'Import z mapy');
  const btnX = el('button', 'icon ghost imp-x', '×');
  btnX.title = 'Zamknij (Esc)';
  head.append(title, btnX);
  const intro = el('p', 'imp-sub', 'Znajdź miejsce i zaznacz obszar — jego ulice zostaną wczytane do gry z OpenStreetMap.');

  // search
  const searchForm = el('form', 'imp-search');
  const searchIn = el('input', 'imp-input');
  searchIn.type = 'search';
  searchIn.placeholder = 'Miejscowość, ulica, plac…';
  searchIn.setAttribute('aria-label', 'Szukaj miejsca');
  const btnSearch = el('button', undefined, 'Szukaj');
  btnSearch.type = 'submit';
  searchForm.append(searchIn, btnSearch);
  const searchMsg = el('div', 'imp-msg');
  const results = el('ul', 'imp-results');

  // centre
  const centreRow = el('div', 'imp-field');
  const centreLbl = el('div', 'imp-lbl', 'Środek obszaru');
  const centreVal = el('div', 'imp-coords');
  const centreHint = el('div', 'imp-hint', 'Kliknij mapę albo przeciągnij znacznik, aby przesunąć obszar.');
  centreRow.append(centreLbl, centreVal, centreHint);

  // radius
  const radiusRow = el('div', 'imp-field');
  const radiusHead = el('div', 'imp-lbl-row');
  const radiusVal = el('b', 'imp-val');
  radiusHead.append(el('span', 'imp-lbl', 'Promień'), radiusVal);
  const radiusIn = el('input', 'imp-range');
  radiusIn.type = 'range';
  radiusIn.min = String(R_MIN);
  radiusIn.max = String(R_MAX);
  radiusIn.step = String(R_STEP);
  radiusIn.setAttribute('aria-label', 'Promień obszaru');
  const radiusNote = el('div', 'imp-note', 'Duży obszar to wiele skrzyżowań — import potrwa dłużej, a gra może zwolnić.');
  radiusRow.append(radiusHead, radiusIn, radiusNote);

  // detail
  const detailRow = el('div', 'imp-field');
  const seg = el('div', 'imp-seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', 'Szczegółowość');
  const detailBtns: Record<Detail, HTMLButtonElement> = {
    main: el('button', undefined, 'Tylko ulice główne'),
    all: el('button', undefined, 'Z ulicami osiedlowymi'),
  };
  for (const d of ['main', 'all'] as Detail[]) {
    detailBtns[d].type = 'button';
    detailBtns[d].setAttribute('role', 'radio');
    detailBtns[d].onclick = () => setDetail(d);
    seg.append(detailBtns[d]);
  }
  detailRow.append(el('div', 'imp-lbl', 'Szczegółowość'), seg);

  // status + actions
  const status = el('div', 'imp-status');
  status.setAttribute('aria-live', 'polite');
  const actions = el('div', 'imp-actions');
  const btnCancel = el('button', 'ghost', 'Anuluj');
  const btnImport = el('button', 'primary', 'Importuj');
  actions.append(btnCancel, btnImport);
  const credit = el('div', 'imp-credit');
  credit.innerHTML = `Dane: ${ATTRIBUTION}`;

  const body = el('div', 'imp-body');
  body.append(searchForm, searchMsg, results, centreRow, radiusRow, detailRow);
  side.append(head, intro, body, status, actions, credit);

  document.body.append(root);

  // ---------- map
  const center = (): L.LatLng => L.latLng(p.lat, p.lon);
  const map = L.map(mapEl, { zoomControl: true, attributionControl: true }).setView(center(), 15);
  L.tileLayer(TILES, { maxZoom: 19, attribution: ATTRIBUTION }).addTo(map);
  const circle = L.circle(center(), {
    radius: p.radius, color: '#f5b301', weight: 2, fillColor: '#f5b301', fillOpacity: 0.12, interactive: false,
  }).addTo(map);
  const marker = L.marker(center(), {
    draggable: true,
    keyboard: false,
    title: 'Środek obszaru — przeciągnij',
    icon: L.divIcon({ className: 'imp-pin', html: '<span></span>', iconSize: [22, 22], iconAnchor: [11, 11] }),
  }).addTo(map);
  map.fitBounds(circle.getBounds(), { padding: [24, 24] });
  requestAnimationFrame(() => {
    if (closed) return;
    map.invalidateSize();
    map.fitBounds(circle.getBounds(), { padding: [24, 24] });
  });

  function setCentre(ll: L.LatLng, moveMarker = true) {
    p.lat = ll.lat;
    p.lon = ll.lng < -180 || ll.lng > 180 ? L.Util.wrapNum(ll.lng, [-180, 180], true) : ll.lng;
    circle.setLatLng(ll);
    if (moveMarker) marker.setLatLng(ll);
    centreVal.textContent = `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;
  }
  marker.on('drag', () => setCentre(marker.getLatLng(), false));
  map.on('click', (e: L.LeafletMouseEvent) => { if (!busy) setCentre(e.latlng); });

  function setRadius(r: number) {
    p.radius = r;
    radiusIn.value = String(r);
    radiusVal.textContent = `${r} m`;
    circle.setRadius(r);
    radiusNote.hidden = r <= R_WARN;
  }
  radiusIn.oninput = () => setRadius(Number(radiusIn.value));
  radiusIn.onchange = () => {
    // Keep the whole circle in view after the slider is released.
    if (!map.getBounds().contains(circle.getBounds())) map.fitBounds(circle.getBounds(), { padding: [24, 24] });
  };

  function setDetail(d: Detail) {
    p.detail = d;
    for (const k of ['main', 'all'] as Detail[]) {
      detailBtns[k].classList.toggle('imp-on', k === d);
      detailBtns[k].setAttribute('aria-checked', String(k === d));
    }
  }

  setCentre(center());
  setRadius(p.radius);
  setDetail(p.detail);

  // ---------- search (Nominatim, only on submit)
  function setMsg(text: string, error = false) {
    searchMsg.textContent = text;
    searchMsg.classList.toggle('imp-error', error);
  }

  async function search() {
    const q = searchIn.value.trim();
    if (!q || busy || searchCtl) return;
    results.replaceChildren();
    setMsg('Szukam…');
    btnSearch.disabled = true;
    const ctl = new AbortController();
    searchCtl = ctl;
    const timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const wait = lastSearchAt + 1000 - Date.now();
      if (wait > 0) await new Promise((res) => setTimeout(res, wait));
      if (closed) return;
      lastSearchAt = Date.now();
      const res = await fetch(NOMINATIM + encodeURIComponent(q), { signal: ctl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const hits = (await res.json()) as NominatimHit[];
      if (closed) return;
      showResults(hits.slice(0, 5));
    } catch (e) {
      if (closed) return;
      console.warn('Nominatim search failed', e);
      setMsg('Nie udało się połączyć z wyszukiwarką. Sprawdź połączenie i spróbuj ponownie.', true);
    } finally {
      clearTimeout(timer);
      if (searchCtl === ctl) searchCtl = null;
      if (!closed) btnSearch.disabled = busy;
    }
  }

  function showResults(hits: NominatimHit[]) {
    results.replaceChildren();
    const valid = hits.filter((h) => isFinite(parseFloat(h.lat)) && isFinite(parseFloat(h.lon)));
    if (!valid.length) { setMsg('Nic nie znaleziono. Spróbuj innej nazwy.', true); return; }
    setMsg(valid.length === 1 ? 'Znaleziono 1 miejsce:' : `Znaleziono miejsc: ${valid.length}. Wybierz jedno:`);
    for (const h of valid) {
      const li = el('li');
      const b = el('button', 'imp-hit', h.display_name);
      b.type = 'button';
      b.title = h.display_name;
      b.onclick = () => {
        if (busy) return;
        for (const other of results.querySelectorAll('.imp-hit')) other.classList.remove('imp-on');
        b.classList.add('imp-on');
        setCentre(L.latLng(parseFloat(h.lat), parseFloat(h.lon)));
        // keep only the chosen place so the radius and detail controls stay in view
        for (const other of [...results.children]) if (other !== li) other.remove();
        setMsg('Wybrane miejsce:');
        map.flyToBounds(circle.getBounds(), { padding: [24, 24], duration: 0.8 });
      };
      li.append(b);
      results.append(li);
    }
  }

  searchForm.onsubmit = (e) => { e.preventDefault(); void search(); };

  // ---------- import
  function setBusy(b: boolean) {
    busy = b;
    for (const c of [searchIn, btnSearch, radiusIn, btnImport, detailBtns.main, detailBtns.all]) c.disabled = b;
    if (!b) btnSearch.disabled = !!searchCtl;
    for (const h of results.querySelectorAll<HTMLButtonElement>('.imp-hit')) h.disabled = b;
    if (b) marker.dragging?.disable(); else marker.dragging?.enable();
    dlg.classList.toggle('imp-busy', b);
  }

  function setStatus(text: string, kind: '' | 'progress' | 'error' = '') {
    status.textContent = text;
    status.className = 'imp-status' + (kind ? ` imp-${kind}` : '');
  }

  async function runImport() {
    if (busy) return;
    const seq = ++importSeq;
    const params: ImportParams = { lat: p.lat, lon: p.lon, radius: p.radius, detail: p.detail };
    setBusy(true);
    setStatus('Przygotowanie…', 'progress');
    try {
      importCtl = new AbortController();
      const result = await importArea(params, (_stage, message) => {
        if (!closed && seq === importSeq) setStatus(message, 'progress');
      }, importCtl.signal);
      if (closed || seq !== importSeq) return; // dialog closed meanwhile: discard
      app.loadImported(result);
      saveParams(params);
      close();
    } catch (e) {
      if (closed || seq !== importSeq) return;
      console.warn('OSM import failed', e);
      const msg = e instanceof ImportError ? e.message : 'Nie udało się zbudować układu ulic z tego obszaru. Spróbuj innego miejsca lub mniejszego promienia.';
      setStatus(msg, 'error');
      setBusy(false);
      btnImport.focus();
    }
  }
  btnImport.onclick = () => void runImport();

  // ---------- closing and keyboard
  function close() {
    if (closed) return;
    closed = true;
    importSeq++;
    searchCtl?.abort();
    importCtl?.abort();
    window.removeEventListener('keydown', guardKeys, true);
    map.remove();
    root.remove();
    openDialog = null;
  }
  btnCancel.onclick = close;
  btnX.onclick = close;

  // Keys typed in the dialog never reach the game's shortcuts (window keydown listener in App).
  root.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  // Focus may fall outside the dialog (e.g. on <body> when a focused button gets disabled): the dialog is
  // modal, so swallow those keys too.
  function guardKeys(e: KeyboardEvent) {
    if (root.contains(e.target as Node)) return;
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.code === 'Space') e.preventDefault();
    root.focus();
  }
  window.addEventListener('keydown', guardKeys, true);

  openDialog = { close };
  searchIn.focus();
}
