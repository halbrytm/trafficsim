# Cloud task — "Import z mapy" dialog with a map area picker

Read `.ai/cloud/_common.md` first. Branch: `cloud/import-dialog`.

## Goal

The top bar button **"Import z mapy"** (`#btn-import-map`, already wired to `openImportDialog(app)`) opens a
dialog where the player finds a place on a real map, marks a circle, and imports its streets into the game.

## Files

- `src/importDialog.ts` — replace the stub. Keep the export `openImportDialog(app: App): void`.
- `src/importDialog.css` — new, imported from `importDialog.ts`. Prefix every class with `imp-`.
- Nothing else. The import itself is not yours: call `importArea(params, onProgress)` from
  `src/osm/import.ts` (contract in `src/osm/types.ts`) and hand the result to `app.loadImported(result)`.
  The conversion behind `importArea` is being improved in parallel — treat it as a black box.

## Read

`src/osm/types.ts` (ImportParams, ImportProgress, ImportResult, ImportError), `src/osm/import.ts`
(`importArea`), `App.loadImported` and `App.toast` in `src/main.ts`, the existing modal styles (`.modal`,
`.card`) and colour tokens in `src/style.css`, `index.html`.

## Acceptance criteria

- **D1** Clicking "Import z mapy" opens a modal over the game: a Leaflet map (most of the dialog) and a side
  or bottom panel with the controls below. The simulation keeps running behind it.
- **D2** The map uses OSM raster tiles `https://tile.openstreetmap.org/{z}/{x}/{y}.png`, max zoom 19, with the
  attribution "© OpenStreetMap contributors" linking to https://www.openstreetmap.org/copyright.
- **D3** Opening the dialog shows the last used area (persisted in `localStorage` key `ruch-miejski.import`;
  every read/write in try/catch); the first time: Gdynia Śródmieście, lat 54.5165, lon 18.5403, radius 500 m,
  detail `all`, zoom fitting the circle.
- **D4** A circle shows the area. Its centre is a draggable marker built with `L.divIcon` (no image assets —
  Leaflet's default marker images break under Vite). Clicking the map moves the centre there.
- **D5** Radius slider 300–1000 m, step 50, label shows the value live; the circle follows. Above 700 m a short
  Polish note says a large area means many junctions and a slower game.
- **D6** Detail switch: "Tylko ulice główne" (`main`) / "Z ulicami osiedlowymi" (`all`).
- **D7** Search: a text field and a "Szukaj" button (and Enter). Queries Nominatim
  `https://nominatim.openstreetmap.org/search?format=json&limit=5&accept-language=pl&q=…` only on submit —
  never per keystroke. Up to 5 results listed by `display_name`; choosing one moves the centre there and flies
  the map to it. No results / network error → a Polish message in the panel.
- **D8** "Importuj" disables the controls, shows progress text from `onProgress`, awaits `importArea`. On
  success: `app.loadImported(result)`, store the params (D3), close the dialog. On `ImportError` (or any error):
  show its message in the dialog, re-enable the controls, stay open.
- **D9** "Anuluj", a close (×) button and Esc close the dialog. Closing during an import discards that import's
  result (the game must not change after the dialog is gone).
- **D10** Keys typed in the dialog do not reach the game's shortcuts (Space = pause, 1–7 = tools, H, F, Delete…):
  stop propagation of `keydown` at the dialog root. Esc still closes.
- **D11** The Leaflet map is created on open (`invalidateSize()` after the modal is visible) and removed on close
  (`map.remove()`), so opening it repeatedly does not leak maps or listeners.
- **D12** All dialog text is Polish; the look matches the app's dark panels (use the CSS variables from
  `style.css`). Width ~min(1100px, 94vw), height ~min(720px, 88vh).

## Check

The common checks. Plus, if a browser is available: screenshots of the open dialog, the search results list,
the in-progress state and an error state (tiles/Nominatim may be blocked in the sandbox — say so; the layout and
states must still be visible). The happy path can be checked with the network blocked by temporarily pointing a
throwaway local copy at the fixture — do not commit that.
