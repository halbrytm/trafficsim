# Ruch Miejski (TrafficSim)

A browser game/simulator: the player builds streets, junction control, signals, roundabouts and crosswalks,
and realistic traffic shows where congestion appears. Goal of play: maximise flow, minimise delay. Polish UI.
Since 2026-10-26 it can import real street layouts from OpenStreetMap (prototype: central Gdynia).

## Commands

- `npm run dev` — the game on http://localhost:5173 (Vite).
- `npm run typecheck` — `tsc --noEmit` over `src/` and `scripts/`.
- `npm run build` — typecheck + production build.
- `npm run sim:check [-- seconds]` — headless smoke test: every built-in scenario plus the OSM fixture
  import, simulated for N seconds (default 900). Fails if traffic gridlocks (>2% of vehicles removed as
  stuck) or no trip completes. Prints flow %, delay, throughput per scenario — compare before/after.

**Done means:** `npm run typecheck`, `npm run build` and `npm run sim:check` green, and for anything visible,
looked at in the running game.

## Layout

- `src/geom.ts` — vector math, arc-length polylines.
- `src/network.ts` — the network: `NetData` (serialisable, what the player edits and what is saved/undone)
  plus derived runtime geometry rebuilt by `Network.rebuild()` (lanes, junction connections, conflict zones,
  crosswalk zones, signal controllers).
- `src/sim.ts` — vehicles (IDM car-following, MOBIL lane changes), junction gap acceptance, pedestrians, stats.
- `src/signals.ts` — signal controllers (fixed-time with offsets, actuated) and program templates.
- `src/router.ts` — dynamic route choice (reverse Dijkstra over directed roads, live travel times).
- `src/render.ts` — Canvas 2D top-down renderer. `src/underlay.ts` — OSM tile underlay.
- `src/main.ts` — `App`: editor tools, input, undo, persistence, main loop. `src/ui.ts` — DOM panels.
- `src/osm/` — OpenStreetMap import: `geo.ts` (projection, shared with the underlay), `import.ts` (Overpass
  fetch), `convert.ts` (OSM → `NetData`), `types.ts` (the contract the import dialog uses).
- `src/importDialog.ts` — the "Import z mapy" dialog (Leaflet map picker).
- `src/scenarios.ts` — built-in layouts. `fixtures/` — recorded OSM data for offline tests and the Gdynia scenario.
- `scripts/` — Node scripts run with `tsx`.
- `.ai/cloud/` — briefs for Claude Code cloud tasks (see below).

## Conventions

- Code, comments, commits, docs: English. Everything the player reads: Polish.
- **The simulation core has no DOM access**: `geom`, `network`, `sim`, `signals`, `router`, `vehicle`, `osm/*`
  (except network fetches in `osm/import.ts`) must run under Node — `sim:check` depends on it.
- Units: meters, seconds, m/s (speed limits in `RoadD` are km/h). World y points down. Right-hand traffic;
  lane index 0 is the leftmost lane of a direction.
- Anything the player edits lives in `NetData` (so save, export, undo work); never only in runtime objects.
- After a structural edit call `App.edit()` (rebuild + re-link vehicles); data-only edits (signal timings)
  use `App.editData()`.
- Map data and tiles: show "© OpenStreetMap contributors" wherever OSM data or tiles are displayed. Overpass,
  Nominatim and the OSM tile server are used only on a user's action, never in bulk or in a loop
  (Nominatim: at most one request per second, no autocomplete-per-keystroke).
- Dependencies are pinned exactly in `package.json`. Do not add one without asking.
- Git: stage by path, never `git add -A` while another agent works in the tree; commit an agent's work only
  in its own commit, after reading its diff.

## Cloud tasks

Briefs live in `.ai/cloud/<task>.md`; every brief starts with `.ai/cloud/_common.md`. A cloud session works
on its own branch `cloud/<task>`, pushes it, and reports. The local session reviews the diff, runs the checks
and merges into `main` — the cloud never touches `main`.
