// Automatic signal timing: Webster cycle/greens from measured flows, and green-wave offsets along a street.
// Pure functions over the runtime network — no DOM, runs under Node.
import { Vec, dot } from './geom';
import type { NodeRT, SignalProgram, DirRoad, Move } from './network';

/** Saturation flow per lane serving a movement [veh/h]. */
export const SAT_PER_LANE = 1800;
/** Shortest green any phase gets from the helpers [s]. */
export const MIN_PHASE_GREEN = 7;
/** Traffic that must have been observed before timings are derived from it [s]. */
export const MIN_OBSERVED = 120;
export const CYCLE_MIN = 40;
export const CYCLE_MAX = 120;
/** Green-wave search limits. */
export const WAVE_MAX_DIST = 2000;
export const WAVE_MAX_SIGNALS = 10;
/** Share of the speed limit a platoon is assumed to travel at. */
export const WAVE_SPEED_FACTOR = 0.9;

/** What the timing helpers need from the simulation (`Sim` satisfies it). */
export interface FlowSource {
  time: number;
  countStart: number;
  moveRate(nodeId: number, move: string): number;
}

/**
 * Split `total` seconds over items in proportion to `weights`, each item at least its floor, in whole seconds
 * summing to round(total) (largest remainder). If the floors alone exceed the total, the floors are returned.
 */
export function distribute(total: number, weights: number[], floors: number[]): number[] {
  const n = weights.length;
  const T = Math.round(total);
  const fl = floors.map((f) => Math.ceil(f));
  const fixed = new Array<boolean>(n).fill(false);
  let g: number[] = fl.slice();
  for (let iter = 0; iter <= n; iter++) {
    let rest = T, wsum = 0, nfree = 0;
    for (let i = 0; i < n; i++) {
      if (fixed[i]) rest -= fl[i];
      else { wsum += Math.max(0, weights[i]); nfree++; }
    }
    if (!nfree) break;
    g = weights.map((w, i) => (fixed[i] ? fl[i] : wsum > 0 ? (rest * Math.max(0, w)) / wsum : rest / nfree));
    let changed = false;
    for (let i = 0; i < n; i++) if (!fixed[i] && g[i] < fl[i]) { fixed[i] = true; changed = true; }
    if (!changed) break;
  }
  const out = g.map((x, i) => Math.max(fl[i], Math.floor(x)));
  let left = T - out.reduce((s, x) => s + x, 0);
  if (left <= 0) return out;
  const order = g.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r);
  for (let k = 0; left > 0; k = (k + 1) % n, left--) out[order[k].i]++;
  return out;
}

// ---------------------------------------------------------------- Webster

export interface WebsterPlan {
  /** Critical flow ratio of each phase. */
  ys: number[];
  /** Σ y_i. */
  Y: number;
  /** Lost time per cycle: phases × (yellow + all-red) [s]. */
  L: number;
  /** Webster's optimum cycle after clamping, before rounding [s]. */
  C: number;
  /** Whole-second greens per phase. */
  greens: number[];
  /** Resulting cycle length Σ greens + L [s]. */
  cycle: number;
}

export type WebsterFail = 'noData' | 'noFlow';

/** Critical flow ratio y of one phase. Movements of the phase that share an approach lane form one lane group
 * (summed flow over the group's distinct lanes), so a shared lane's capacity is not counted twice. */
export function phaseRatio(node: NodeRT, moves: string[], rate: (move: string) => number): number {
  const mvs = moves.map((k) => node.moves.get(k)).filter((m): m is Move => !!m);
  const groups: { lanes: Set<string>; flow: number }[] = [];
  for (const m of mvs) {
    const lanes = new Set(m.conns.map((c) => c.from.key));
    let g = { lanes, flow: rate(m.key) };
    for (let i = groups.length - 1; i >= 0; i--) {
      const o = groups[i];
      if ([...o.lanes].some((l) => g.lanes.has(l))) {
        for (const l of o.lanes) g.lanes.add(l);
        g.flow += o.flow;
        groups.splice(i, 1);
      }
    }
    groups.push(g);
  }
  let y = 0;
  for (const g of groups) if (g.lanes.size) y = Math.max(y, g.flow / (SAT_PER_LANE * g.lanes.size));
  return y;
}

/** Webster timing for a signalised node from measured movement flows; a reason string if there is not enough data. */
export function websterPlan(node: NodeRT, flows: FlowSource): WebsterPlan | WebsterFail {
  const p = node.d.program;
  if (!p || !p.phases.length) return 'noFlow';
  if (flows.time - flows.countStart < MIN_OBSERVED) return 'noData';
  const rate = (mv: string) => flows.moveRate(node.d.id, mv);
  const ys = p.phases.map((ph) => phaseRatio(node, ph.moves, rate));
  const Y = ys.reduce((s, y) => s + y, 0);
  if (Y <= 0) return 'noFlow';
  const L = p.phases.length * (p.yellow + p.allRed);
  const C = Y >= 0.9 ? CYCLE_MAX : Math.min(CYCLE_MAX, Math.max(CYCLE_MIN, (1.5 * L + 5) / (1 - Y)));
  const floors = p.phases.map((ph) => Math.max(MIN_PHASE_GREEN, ph.minGreen));
  const greens = distribute(C - L, ys, floors);
  return { ys, Y, L, C, greens, cycle: greens.reduce((s, g) => s + g, 0) + L };
}

/** Write a Webster plan into a program: only times change, never phases or their movements. */
export function applyWebster(p: SignalProgram, plan: WebsterPlan) {
  p.phases.forEach((ph, i) => {
    ph.green = plan.greens[i];
    if (p.mode === 'actuated') ph.maxGreen = Math.max(ph.minGreen, Math.round(1.5 * plan.greens[i]));
  });
  p.offset = ((p.offset % plan.cycle) + plan.cycle) % plan.cycle;
}

// ---------------------------------------------------------------- green wave

export interface WaveDir {
  /** Through movement at the selected node the wave starts with. */
  move: string;
  /** Unit vector of travel (world coordinates, y down). */
  dir: Vec;
}

/** Directions of the through streets at a node: straight movements between nearly opposite approaches. */
export function waveDirections(node: NodeRT): WaveDir[] {
  const out: WaveDir[] = [];
  for (const m of node.moves.values()) {
    if (m.turn !== 'S' || m.inRoad === m.outRoad) continue;
    const ei = node.endOf(m.inRoad), eo = node.endOf(m.outRoad);
    if (!ei || !eo || dot(ei.u, eo.u) > -0.8) continue;
    out.push({ move: m.key, dir: eo.u });
  }
  return out.sort((a, b) => Math.atan2(a.dir.y, a.dir.x) - Math.atan2(b.dir.y, b.dir.x));
}

export interface WaveStop {
  node: NodeRT;
  /** The through movement driven across this node. */
  move: string;
  /** Driven distance from the selected node [m]. */
  dist: number;
  /** Travel time at WAVE_SPEED_FACTOR × limit [s]. */
  time: number;
}

/** Straight-ahead continuation of a directed road across its downstream node. */
function straightOn(dr: DirRoad): Move | undefined {
  let best: Move | undefined, bd = -Infinity;
  for (const m of dr.to.moves.values()) {
    if (m.din !== dr || m.turn !== 'S' || m.outRoad === m.inRoad) continue;
    const d = dot(dr.heading, m.dout.heading);
    if (d > bd) { bd = d; best = m; }
  }
  return best;
}

/** Signalised nodes downstream of `node` along the through movement `move`, with distance and travel time. */
export function wavePath(node: NodeRT, move: string): WaveStop[] {
  const start = node.moves.get(move);
  if (!start) return [];
  const stops: WaveStop[] = [];
  const seen = new Set<NodeRT>([node]);
  let dr: DirRoad = start.dout, dist = 0, time = 0;
  for (;;) {
    dist += dr.road.len;
    time += dr.road.len / (WAVE_SPEED_FACTOR * dr.speed);
    const n = dr.to;
    if (dist > WAVE_MAX_DIST || n.gateway || seen.has(n)) break;
    seen.add(n);
    const m = straightOn(dr);
    if (!m) break;
    if (n.signal && n.d.program) {
      stops.push({ node: n, move: m.key, dist, time });
      if (stops.length >= WAVE_MAX_SIGNALS) break;
    }
    dr = m.dout;
  }
  return stops;
}

/** Start of a movement's green within the cycle, measured from the start of phase 0 (`null` if it never gets green). */
export function greenStart(p: SignalProgram, move: string): number | null {
  const n = p.phases.length;
  let best = -1;
  for (let i = 0; i < n; i++) if (p.phases[i].moves.includes(move) && (best < 0 || p.phases[i].green > p.phases[best].green)) best = i;
  if (best < 0) return null;
  // consecutive phases sharing the movement keep it green through the intergreen: start at the first of the run
  for (let k = 0; k < n - 1 && p.phases[(best - 1 + n) % n].moves.includes(move); k++) best = (best - 1 + n) % n;
  let t = 0;
  for (let i = 0; i < best; i++) t += p.phases[i].green + p.yellow + p.allRed;
  return t;
}

/** Scale a fixed program's greens so its cycle becomes `cycle` (±1 s), each phase ≥ MIN_PHASE_GREEN. */
export function scaleToCycle(p: SignalProgram, cycle: number) {
  const L = p.phases.length * (p.yellow + p.allRed);
  const greens = distribute(cycle - L, p.phases.map((ph) => ph.green), p.phases.map(() => MIN_PHASE_GREEN));
  p.phases.forEach((ph, i) => { ph.green = greens[i]; });
}

export interface WaveResult {
  cycle: number;
  /** Nodes whose program was changed (excluding the selected one). */
  applied: NodeRT[];
  skippedActuated: NodeRT[];
  /** Fixed nodes where no phase serves the through movement. */
  skippedNoGreen: NodeRT[];
}

const cycleOf = (p: SignalProgram) => p.phases.reduce((s, ph) => s + ph.green + p.yellow + p.allRed, 0);
const mod = (a: number, m: number) => ((a % m) + m) % m;

/**
 * Coordinate the fixed-time signals downstream of `node` along `move` into a green wave: common cycle (the
 * selected node's), and offsets so that each through green starts when a vehicle that left the selected node at
 * the start of its through green arrives. Mutates the programs — call inside `App.editData`.
 */
export function applyGreenWave(node: NodeRT, move: string, stops = wavePath(node, move)): WaveResult | null {
  const p0 = node.d.program;
  if (!p0 || p0.mode !== 'fixed') return null;
  const s0 = greenStart(p0, move);
  if (s0 === null) return null;
  const cycle = cycleOf(p0);
  const res: WaveResult = { cycle, applied: [], skippedActuated: [], skippedNoGreen: [] };
  const depart = p0.offset + s0; // a through green of the selected node starts at depart + k·cycle
  for (const st of stops) {
    const p = st.node.d.program!;
    if (p.mode !== 'fixed') { res.skippedActuated.push(st.node); continue; }
    if (greenStart(p, st.move) === null) { res.skippedNoGreen.push(st.node); continue; }
    scaleToCycle(p, cycle);
    const c = cycleOf(p);
    p.offset = Math.round(mod(depart + st.time - greenStart(p, st.move)!, c)) % Math.max(1, Math.round(c));
    res.applied.push(st.node);
  }
  return res;
}
