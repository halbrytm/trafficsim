# Cloud task — automatic signal timing (Webster) and green wave

Read `.ai/cloud/_common.md` first. Branch: `cloud/signal-timing`.

## Goal

Imported maps bring a dozen or more signalised junctions; tuning each by hand is tedious. Give the player two
one-click helpers in the signal panel: **"Dobierz czasy"** (cycle and greens from measured traffic, Webster's
method) and **"Zielona fala"** (coordinated offsets along a street).

## Files

- `src/signalTiming.ts` — new. Pure functions, no DOM (it must run under Node).
- `src/ui.ts` — only inside `signalHtml()` (the buttons and their short Polish explanations) and new
  `case`s in `act()`. Nothing else in `ui.ts` changes.
- Nothing else. Programs are edited through `app.editData(() => …)` so undo and saving work, followed by the
  same refresh `act()` already does for program edits (`reprog`).

## Read

`src/signals.ts` (SignalProgram, Phase, SignalCtl: `cycleLength`, `sets`, `sync`), `src/network.ts` (NodeRT:
`moves`, `incoming`, `ends`; Move: `din`, `turn`, `conns`; DirRoad: `lanes`, `length`, `speed`, `to`, `succ`),
`Sim.moveRate(nodeId, move)` in `src/sim.ts` (measured veh/h per movement since the last traffic reset; 0 for
the first minute), and the existing signal panel in `src/ui.ts`.

## Acceptance criteria — "Dobierz czasy" (selected signalised node)

- **T1** Uses measured flows `sim.moveRate`. If under 2 minutes of traffic has been observed since the last
  reset, or no movement has flow, nothing changes and a Polish toast says to let traffic run first.
- **T2** Webster: saturation flow 1800 veh/h per lane serving a movement (count distinct `from` lanes of the
  movement's `conns`; a lane shared by several movements of the same phase is shared). Phase critical ratio
  `y_i` = max over its movements of flow/saturation. Lost time `L` = phases × (yellow + all-red). Cycle
  `C = (1.5 L + 5) / (1 − Y)` with `Y = Σ y_i`, clamped to 40–120 s (if `Y ≥ 0.9`, use 120). Effective green
  `C − L` split in proportion to `y_i`, each phase at least 7 s (and its `minGreen` respected); rounded to whole
  seconds; resulting cycle within ±2 s of `C`.
- **T3** Works for fixed and actuated programs (for actuated, set `green` as above and `maxGreen` to
  1.5 × green, keep `minGreen`). Phases and their movements are not changed — only times.
- **T4** A toast reports the result in Polish, e.g. "Cykl 74 s · F1 38 s · F2 26 s".

## Acceptance criteria — "Zielona fala" (selected signalised node, fixed-time)

- **G1** The panel offers one button per direction of each through street at the node (a pair of approaches
  whose incoming roads are nearly opposite), labelled with the compass direction the wave travels, e.g.
  "Zielona fala → Wsch.".
- **G2** From the selected node, follow that direction downstream: through degree-2 nodes, and across
  junctions by the straight-ahead movement (`turn === 'S'`; if several, the one whose outgoing heading is
  closest to the incoming one), until the path leaves the map, or 2 km, or 10 signalised nodes — whichever
  comes first. Collect the signalised nodes on it, with the driven distance to each.
- **G3** All collected nodes (and the selected one) get the selected node's cycle length: greens of each node
  are scaled proportionally so its cycle matches (± 1 s), each phase still ≥ 7 s.
- **G4** Offsets: travel time to node k is `distance_k / (0.9 × speed limit)` summed over the driven roads.
  Each node's offset is chosen so that the green of the phase serving that through movement starts when a
  vehicle leaving the selected node at the start of its own through green arrives — modulo the cycle. The
  offset is the time of phase 0's start in the program (see `SignalCtl.sync`), so compute it from the position
  of the through phase within the cycle.
- **G5** Actuated nodes on the path are left unchanged and named in the toast ("pominięto 2 akomodacyjne").
- **G6** After applying, the signals run in sync immediately (`sim.syncSignals()` via the existing refresh),
  and a vehicle driving the street at ~0.9 × limit meets green at consecutive signals — show this in the report
  with a headless check on the "Arteria — zielona fala" scenario: count stops of vehicles that traverse the
  whole artery eastbound before and after applying the wave from the westmost junction (a throwaway script
  under your scratch directory, not committed; paste its numbers).

## Check

The common checks, the G6 before/after numbers, and the T2 numbers for one junction worked by hand (flows in,
cycle and greens out) next to what the code produced.
