# Cloud task — congestion advisor ("Doradca")

Read `.ai/cloud/_common.md` first. Branch: `cloud/advisor`.

## Goal

The game exposes many settings; a player looking at an imported city centre with 40 junctions does not know
where to start. The advisor watches the traffic, finds the junctions where vehicles lose the most time, says
**why** in plain Polish, and suggests **what to try**. Clicking a hotspot takes the player there.

## Files

- `src/advisor.ts` — replace the stub. Keep `sampleAdvisor(app)` (already called once per simulated second via
  `Sim.onSecond`) and `renderAdvisor(app, el)` (already called by the UI ~4×/s with the `#advisor` panel section).
  Logic that does not need the DOM goes in pure functions in the same file (or `src/advisorCore.ts`, no DOM).
- `src/advisor.css` — new, imported from `advisor.ts`, classes prefixed `adv-`.
- Nothing else.

## Read

`src/sim.ts`: `Vehicle.why` — why a vehicle is braking or standing (set in `computeAcc`): `lead` (queue),
`sib`, `ped`, `cwqueue`, `noconn` (wrong lane), `red`, `yield`, `gate2`, and `gate:fN` from `canGo`: `f1` red, `f2`
STOP sign, `f3` no room behind the junction, `f4`/`f5`/`f7` conflicting vehicle, `f6` giving way, `f8` STOP order.
The `WHY` table in `src/ui.ts` has Polish wording. `Vehicle.track` (a `Lane` with `dr.to` = the node ahead, or a
`Conn` with `node`), `Vehicle.nextConn` (`turn`, `move`), `Lane.conns`, `NodeRT` (`d.control`, `signal`, `ends`,
`incoming`), `RoadD.name` (street names on imported maps), `App.select`, `App.cam`, `App.sim`.

## Acceptance criteria

- **A1** Every simulated second, each vehicle standing (v < 0.5 m/s) adds one waiting second to a junction and a
  cause. Junction: the node at the end of its lane when within 100 m of it (degree ≥ 3 nodes only), or the node of
  the connection it is on. Cause categories: *czerwone światło*, *ustępowanie pierwszeństwa*, *brak miejsca za
  skrzyżowaniem*, *piesi*, *zły pas*, *STOP*. A vehicle queued behind others (`lead`, `sib`) takes the cause of
  the first standing vehicle at the head of its lane, so a queue is blamed on what holds its front.
- **A2** Totals decay exponentially with a 5-minute half-life (simulated time), so the advisor follows changes the
  player makes. A traffic reset (`Sim.reset`, detectable as `sim.time` going backwards) clears them. The network
  being rebuilt (edits) must not break it: keys are node ids; drop ids that no longer exist.
- **A3** The panel (`#advisor`, heading "Doradca") lists the up to 5 junctions with the most waiting time,
  each with: a name (street names of its roads, e.g. "Władysława IV / 10 Lutego"; fallback "Skrzyżowanie #12"),
  how bad it is (e.g. "≈ 14 pojazdów czeka" from the decayed rate — pick a clear measure and say which), the
  dominant cause, and one concrete suggestion (A4). Nothing to show → a short Polish line ("Ruch płynie — brak
  wyraźnych korków" or, during the first minute, "Zbieram dane…").
- **A4** Suggestions follow rules, written so a non-engineer understands them. At least:
  red light dominating at a signal → longer green for the worst approach (name it by compass, as the signal
  panel does) or actuated mode; giving way dominating at an unsignalised junction → signals or a roundabout,
  and if most waiting vehicles turn left from a shared lane → a dedicated left-turn lane / protected lefts;
  no room behind the junction → the real cause is downstream: name the next junction the queue comes from;
  pedestrians → a push-button signal instead of a zebra, or fewer crossings; wrong lane → lanes too short
  before the junction / lane arrangement. Keep each rule small and readable in code.
- **A5** Clicking a hotspot selects that junction (`app.select({ kind: 'node', id })`) and centres the camera on it.
- **A6** No measurable cost: sampling is O(vehicles); rendering rebuilds the DOM only when the list or its numbers
  change.

## Check

The common checks. A headless demonstration (throwaway script, not committed): run the "Siatka ulic" and
"Gdynia — Śródmieście (OSM)" scenarios for 10 minutes calling your sampling function each second and print the
top 5 with causes and suggestions — paste the output and say whether it matches what you see in the game.
