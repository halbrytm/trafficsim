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

export async function fetchOsm(p: ImportParams, onProgress?: ImportProgress): Promise<OsmData> {
  const body = new URLSearchParams({ data: overpassQuery(p) });
  let lastErr: ImportError | null = null;
  for (let i = 0; i < ENDPOINTS.length; i++) {
    const url = ENDPOINTS[i];
    onProgress?.('fetch', i === 0 ? 'Pobieranie danych OpenStreetMap…' : `Serwer zajęty — próbuję zapasowego (${i + 1}/${ENDPOINTS.length})…`);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 75000);
    try {
      // browsers send their own User-Agent; Node's default one is refused by Overpass
      const headers: Record<string, string> = typeof window === 'undefined' ? { 'User-Agent': 'RuchMiejski/0.1 (traffic simulation game)' } : {};
      const res = await fetch(url, { method: 'POST', body, headers, signal: ctl.signal });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new ImportError('Serwery danych mapy są przeciążone. Spróbuj za chwilę.', 'busy');
        continue;
      }
      if (!res.ok) { lastErr = new ImportError(`Serwer danych mapy odpowiedział błędem ${res.status}.`, 'network'); continue; }
      const json = (await res.json()) as OsmData;
      if (!json.elements?.some((e) => e.type === 'way')) throw new ImportError('W tym obszarze nie ma dróg do zaimportowania.', 'empty');
      return json;
    } catch (e) {
      if (e instanceof ImportError && e.kind === 'empty') throw e;
      lastErr = new ImportError('Nie udało się połączyć z serwerem danych mapy.', 'network');
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr ?? new ImportError('Nie udało się pobrać danych.', 'network');
}

/** Fetch and convert an area. The result's `data.geo` is the area's center, for the map underlay. */
export async function importArea(p: ImportParams, onProgress?: ImportProgress): Promise<ImportResult> {
  const osm = await fetchOsm(p, onProgress);
  onProgress?.('convert', 'Budowanie układu ulic…');
  const result = convertOsm(osm, p);
  onProgress?.('done', 'Gotowe');
  return result;
}
