// OpenStreetMap import entry point: fetch an area from Overpass and convert it into a network.
import { ImportParams, ImportProgress, ImportResult, OsmData, ImportError, ROAD_CLASSES } from './types';
import { convertOsm } from './convert';

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

export { ROAD_CLASSES };

export function overpassQuery(p: ImportParams): string {
  const cls = ROAD_CLASSES[p.detail].join('|');
  const r = Math.round(p.radius + 80);
  return `[out:json][timeout:60];way(around:${r},${p.lat.toFixed(6)},${p.lon.toFixed(6)})[highway~"^(${cls})(_link)?$"][area!=yes]->.w;(.w;node(w.w););out body qt;`;
}

/** Public Overpass servers are often overloaded: try them in turn, a few rounds, with growing pauses. */
const ATTEMPT_TIMEOUT = 60000; // ms per request
const ROUNDS = 2;
const ROUND_PAUSE = [0, 5000]; // ms before each round
const TOTAL_LIMIT = 200000; // ms for the whole fetch

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
});

export async function fetchOsm(p: ImportParams, onProgress?: ImportProgress, signal?: AbortSignal): Promise<OsmData> {
  const body = new URLSearchParams({ data: overpassQuery(p) });
  // browsers send their own User-Agent; Node's default one is refused by Overpass
  const headers: Record<string, string> = typeof window === 'undefined' ? { 'User-Agent': 'RuchMiejski/0.1 (traffic simulation game)' } : {};
  const t0 = Date.now();
  let label = 'Pobieranie danych OpenStreetMap';
  const tick = () => onProgress?.('fetch', `${label}… ${Math.round((Date.now() - t0) / 1000)} s`);
  const ticker = setInterval(tick, 1000);
  let lastErr: ImportError | null = null;
  try {
    for (let round = 0; round < ROUNDS; round++) {
      for (let i = 0; i < ENDPOINTS.length; i++) {
        if (signal?.aborted) throw new ImportError('Import przerwany.', 'network');
        if (Date.now() - t0 > TOTAL_LIMIT) break;
        if (i === 0 && ROUND_PAUSE[round]) {
          label = 'Serwery map są przeciążone — ponawiam za chwilę';
          tick();
          await sleep(ROUND_PAUSE[round], signal);
        }
        const n = round * ENDPOINTS.length + i;
        label = n === 0 ? 'Pobieranie danych OpenStreetMap' : `Serwer zajęty — próba ${n + 1}/${ROUNDS * ENDPOINTS.length}`;
        tick();
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), ATTEMPT_TIMEOUT);
        const onAbort = () => ctl.abort();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          const res = await fetch(ENDPOINTS[i], { method: 'POST', body, headers, signal: ctl.signal });
          if (res.status === 429 || res.status >= 500) {
            lastErr = new ImportError('Serwery danych mapy są teraz przeciążone. Spróbuj ponownie za kilka minut.', 'busy');
            continue;
          }
          if (!res.ok) { lastErr = new ImportError(`Serwer danych mapy odpowiedział błędem ${res.status}.`, 'network'); continue; }
          label = 'Odbieranie danych';
          const json = (await res.json()) as OsmData;
          if (!json.elements?.some((e) => e.type === 'way')) throw new ImportError('W tym obszarze nie ma dróg do zaimportowania.', 'empty');
          return json;
        } catch (e) {
          if (e instanceof ImportError && e.kind === 'empty') throw e;
          lastErr ??= new ImportError('Nie udało się połączyć z serwerem danych mapy.', 'network');
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        }
      }
    }
  } finally {
    clearInterval(ticker);
  }
  throw lastErr ?? new ImportError('Nie udało się pobrać danych.', 'network');
}

/** Fetch and convert an area. The result's `data.geo` is the area's center, for the map underlay. */
export async function importArea(p: ImportParams, onProgress?: ImportProgress, signal?: AbortSignal): Promise<ImportResult> {
  const osm = await fetchOsm(p, onProgress, signal);
  onProgress?.('convert', 'Budowanie układu ulic…');
  const result = convertOsm(osm, p);
  onProgress?.('done', 'Gotowe');
  return result;
}
