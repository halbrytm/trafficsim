# Cloud task — street name labels and a cached static road layer

Read `.ai/cloud/_common.md` first. Branch: `cloud/labels-render`.

## Goal

Imported maps are big and anonymous. (1) Show street names along the roads so the player recognises the place.
(2) Keep the game smooth on large imports: today `Renderer.draw` redraws every road, kerb, marking and crosswalk
every frame; cache that static part.

## Files

- `src/labels.ts` — replace the stub; keep the class `Labels` (`enabled`, `draw(ctx, cam, net)`), already called
  in screen space after vehicles.
- `src/render.ts` — only for the static-layer cache (part 2). Do not change what anything looks like, and do not
  touch `drawEditor`'s node-handle rules or the underlay/labels calls' order.
- Nothing else.

## Part 1 — labels

- **N1** Names from `RoadD.name` (set on OSM imports; built-in scenarios have none → nothing drawn). Consecutive
  roads with the same name are one street for labelling.
- **N2** Text runs along the road, never upside down, 11–12 px, light text with a dark halo (or the reverse —
  match the map), placed on the straightest long-enough stretch; long streets repeat every ~400 px.
- **N3** No overlaps: labels that would collide with an already placed label are skipped (greedy, longest streets
  first). Shown only when the zoom makes them readable (choose the range, e.g. `cam.z` 0.9–10) and at most ~60.
- **N4** Cheap: label placement is recomputed only when the camera or `net.version` changes, not every frame.

## Part 2 — static layer cache

- **R1** Sidewalks/kerbs, asphalt, roundabout islands, lane markings, painted arrows, crosswalk stripes, stop lines
  and road signs are drawn into an offscreen canvas and blitted each frame. Dynamic things stay per-frame: underlay
  (under the cache), heatmap, signal heads, mid-block crosswalk signal states, pedestrians, vehicles, selection,
  editor overlays, labels. The cache has a transparent background so the underlay shows through.
- **R2** The cache is invalidated when `net.version` changes (any edit, incl. live node dragging) and when the view
  leaves the cached area or the zoom changes; cache a margin around the viewport so small pans need no redraw.
  Respect `cam.dpr`.
- **R3** Pixel-for-pixel the same picture as before at rest (screenshots before/after at three zooms on
  "Gdynia — Śródmieście (OSM)" and "Rondo z zebrami"); heatmap still readable (it may now sit above markings —
  say what you chose).
- **R4** Measured: average `Renderer.draw` time over 300 frames before and after, on the Gdynia scenario and on a
  large synthetic network (e.g. a 20×20 street grid built in a throwaway script or the console). Paste numbers.

## Check

The common checks, R3 screenshots (or, without a browser, say so and explain how you verified R3), R4 numbers.
