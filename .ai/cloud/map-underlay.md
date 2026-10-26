# Cloud task — OSM map underlay under the simulation

Read `.ai/cloud/_common.md` first. Branch: `cloud/map-underlay`.

## Goal

For a network imported from OpenStreetMap (`net.geo` is set), draw the real map's raster tiles under the
roads, so the player can see that the imported layout matches reality. The top bar toggle "Podkład mapy"
(`#chk-underlay`, already wired to `renderer.underlay.enabled`, visible only when `net.geo` exists) turns it off.

## Files

- `src/underlay.ts` — replace the stub body. Keep the class `Underlay` and its public members
  (`enabled`, `active(net)`, `drawWorld(ctx, cam, net)`, `drawScreen(ctx, cam, net)`).
- Nothing else. `Renderer.draw` (`src/render.ts`) already calls `drawWorld` right after clearing the ground
  (with the world transform set: 1 unit = 1 meter, scaled by `cam.z * cam.dpr`) instead of the grid, and
  `drawScreen` at the end (screen transform, CSS pixels).

## Read

`src/osm/geo.ts` — the projection. World coordinates are Web Mercator scaled by cos(lat0), so a tile is an
axis-aligned square in world space: use `Projection.tileCorner`, `tileSize` and `worldToTile`; do not write a
second projection. `Camera` in `src/render.ts` (`toWorld`, `w`, `h`, `z`, `dpr`).

## Acceptance criteria

- **U1** With `net.geo` set and the toggle on, tiles `https://tile.openstreetmap.org/{z}/{x}/{y}.png` cover the
  visible area, aligned with the roads: a junction of the imported network lies on the same junction of the
  map (within ~3 m) at every zoom.
- **U2** Tile zoom follows the camera: one tile pixel ≈ one screen pixel (allowing for `dpr` up to 1.5),
  clamped to 0–19. Zooming or panning never shows a blank screen while new tiles load: draw the nearest
  already-loaded ancestor tile (up to 4 levels up), cropped to the right quarter.
- **U3** Requests only for visible tiles, at most 8 in flight; loaded images cached (LRU, ~300 tiles); a failed
  tile is not retried for 60 s. Never throws when images fail or the network is blocked — the game still
  renders (roads on plain ground).
- **U4** The map reads as a background: muted (lower opacity and/or desaturation via `ctx.filter` when
  supported), roads, vehicles and markings drawn on top stay clearly dominant. Choose values that look right
  and say which in the report.
- **U5** `drawScreen` draws "© OpenStreetMap contributors" in the bottom-right corner of the canvas (small,
  readable on a semi-transparent dark pill) whenever the underlay is active.
- **U6** With the toggle off, or for a network without `net.geo` (every non-imported scenario), nothing is
  requested and the grid shows as before.
- **U7** No measurable slowdown: drawing ~20–40 tiles per frame with `drawImage` only, no per-frame allocations
  beyond what is needed.

## Check

The common checks. Then in the browser (if available): load the scenario "Gdynia — Śródmieście (OSM)" and
screenshot at three zoom levels (whole area, a junction, close-up) with the underlay on and one with it off.
If tile requests are blocked in the sandbox, say so and show the fallback (U3) instead — and explain how you
checked alignment (U1), e.g. by computing for one fixture node the tile pixel it falls on.
