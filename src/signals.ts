// Traffic signal controllers: fixed-time (with offsets for green waves) and vehicle-actuated.
import type { NodeRT, SignalProgram, Phase, Move } from './network';

export type Sig = 'G' | 'Y' | 'R';
export type ProgramKind = '2' | 'split' | 'prot';

export function programSig(roadIds: number[]): string {
  return [...roadIds].sort((a, b) => a - b).join(',');
}

export class SignalCtl {
  node!: NodeRT;
  phase = 0;
  stage: 0 | 1 | 2 = 0; // green, yellow, all-red
  t = 0;
  next = 0;
  lastDetect = 0;
  sets: Set<string>[] = [];
  roadsIn: Set<number>[] = [];

  attach(node: NodeRT) {
    this.node = node;
    this.refresh();
  }

  get prog(): SignalProgram { return this.node.d.program!; }

  /** Call after the program was edited. */
  refresh() {
    const p = this.prog;
    this.sets = p.phases.map((ph) => new Set(ph.moves));
    this.roadsIn = p.phases.map((ph) => new Set(ph.moves.map((m) => Number(m.split('>')[0]))));
    if (this.phase >= p.phases.length) { this.phase = 0; this.stage = 0; this.t = 0; }
    if (this.next >= p.phases.length) this.next = 0;
  }

  stateOf(move: string): Sig {
    const n = this.sets.length;
    if (!n) return 'R';
    const inCur = this.sets[this.phase].has(move);
    if (n === 1 || this.stage === 0) return inCur ? 'G' : 'R';
    const inNext = this.sets[this.next].has(move);
    if (this.stage === 1) return inCur ? (inNext ? 'G' : 'Y') : 'R';
    return inCur && inNext ? 'G' : 'R';
  }

  cycleLength(): number {
    const p = this.prog;
    return p.phases.reduce((s, ph) => s + ph.green + p.yellow + p.allRed, 0);
  }

  step(dt: number, demand: (i: number) => boolean, detect: (i: number) => boolean) {
    const p = this.prog;
    const n = p.phases.length;
    if (n < 2) return;
    this.t += dt;
    if (this.stage === 0) {
      const ph = p.phases[this.phase];
      if (p.mode === 'fixed') {
        if (this.t >= ph.green) this.toYellow((this.phase + 1) % n);
      } else {
        if (detect(this.phase)) this.lastDetect = this.t;
        if (this.t >= ph.minGreen) {
          const nx = this.findNextDemand(demand);
          if (nx >= 0 && (this.t - this.lastDetect > 3 || this.t >= ph.maxGreen)) this.toYellow(nx);
        }
      }
    } else if (this.stage === 1) {
      if (this.t >= p.yellow) { this.stage = 2; this.t = 0; }
    } else if (this.t >= p.allRed) {
      this.phase = this.next;
      this.stage = 0;
      this.t = 0;
      this.lastDetect = 0;
    }
  }

  private toYellow(nx: number) {
    this.next = nx;
    this.stage = 1;
    this.t = 0;
  }

  private findNextDemand(demand: (i: number) => boolean): number {
    const n = this.sets.length;
    for (let k = 1; k < n; k++) {
      const i = (this.phase + k) % n;
      if (demand(i)) return i;
    }
    return -1;
  }

  /** Put a fixed-time controller in the state it should have at simulation time t (offset coordination). */
  sync(simTime: number) {
    const p = this.prog;
    const n = p.phases.length;
    const cycle = this.cycleLength();
    if (n < 1 || cycle <= 0) return;
    let tt = (((simTime - p.offset) % cycle) + cycle) % cycle;
    for (let i = 0; i < n; i++) {
      const g = p.phases[i].green;
      const nx = (i + 1) % n;
      if (tt < g) { this.phase = i; this.stage = 0; this.t = tt; this.next = nx; return; }
      tt -= g;
      if (tt < p.yellow) { this.phase = i; this.stage = 1; this.t = tt; this.next = nx; return; }
      tt -= p.yellow;
      if (tt < p.allRed) { this.phase = i; this.stage = 2; this.t = tt; this.next = nx; return; }
      tt -= p.allRed;
    }
  }

  /** Approximate seconds until some movement from the given road gets green (0 if it has green/yellow now). */
  redTimeForRoad(roadId: number): number {
    const p = this.prog;
    const n = this.sets.length;
    if (!n) return 999;
    if (this.stage !== 2 && this.roadsIn[this.phase].has(roadId)) return 0;
    const greenOf = (i: number) => (p.mode === 'fixed' ? p.phases[i].green : p.phases[i].minGreen);
    let acc: number, nxt: number;
    if (this.stage === 0) { acc = Math.max(0, greenOf(this.phase) - this.t) + p.yellow + p.allRed; nxt = (this.phase + 1) % n; }
    else if (this.stage === 1) { acc = p.yellow - this.t + p.allRed; nxt = this.next; }
    else { acc = p.allRed - this.t; nxt = this.next; }
    for (let k = 0; k < n; k++) {
      if (this.roadsIn[nxt].has(roadId)) return acc;
      acc += greenOf(nxt) + p.yellow + p.allRed;
      nxt = (nxt + 1) % n;
    }
    return 999;
  }

  /** Share of the cycle a movement is green. */
  greenShare(move: string): number {
    const p = this.prog;
    const c = this.cycleLength();
    if (c <= 0) return 0;
    let g = 0;
    p.phases.forEach((ph, i) => { if (this.sets[i]?.has(move)) g += ph.green + p.yellow; });
    return Math.min(1, g / c);
  }
}

interface Approach { id: number; lanes: number; u: { x: number; y: number } }

/** `axis` (optional): phases serving approaches parallel to it come first — keeps the phase order of
 *  neighbouring nodes of one junction (dual carriageways) consistent. */
export function genProgram(node: NodeRT, kind: ProgramKind, axis?: { x: number; y: number }): SignalProgram {
  const appr: Approach[] = node.incoming.map((dr) => ({ id: dr.road.d.id, lanes: dr.lanes.length, u: { x: -dr.heading.x, y: -dr.heading.y } }));
  appr.sort((a, b) => b.lanes - a.lanes);
  const used = new Set<number>();
  const groups: Approach[][] = [];
  for (const a of appr) {
    if (used.has(a.id)) continue;
    used.add(a.id);
    let best: Approach | null = null, bd = -0.75;
    for (const b of appr) {
      if (used.has(b.id)) continue;
      const d = a.u.x * b.u.x + a.u.y * b.u.y;
      if (d < bd) { bd = d; best = b; }
    }
    if (best) used.add(best.id);
    groups.push(best ? [a, best] : [a]);
  }
  if (axis) {
    const along = (g: Approach[]) => Math.abs(g[0].u.x * axis.x + g[0].u.y * axis.y);
    groups.sort((a, b) => along(b) - along(a));
  }
  const movesOf = (a: Approach): Move[] => [...node.moves.values()].filter((m) => m.inRoad === a.id);
  let phases: Phase[] = [];
  if (kind === '2') {
    phases = groups.map((g, gi) => ({
      moves: g.flatMap(movesOf).map((m) => m.key),
      green: gi === 0 ? 30 : 20, minGreen: 8, maxGreen: gi === 0 ? 50 : 35,
    }));
  } else if (kind === 'split') {
    phases = appr.map((a) => ({ moves: movesOf(a).map((m) => m.key), green: 15, minGreen: 6, maxGreen: 30 }));
  } else {
    for (const g of groups) {
      const all = g.flatMap(movesOf);
      const sr = all.filter((m) => m.turn !== 'L');
      const l = all.filter((m) => m.turn === 'L');
      if (sr.length) phases.push({ moves: sr.map((m) => m.key), green: 25, minGreen: 8, maxGreen: 45 });
      if (l.length) phases.push({ moves: l.map((m) => m.key), green: 10, minGreen: 5, maxGreen: 20 });
    }
  }
  phases = phases.filter((p) => p.moves.length);
  return { phases, yellow: 3, allRed: 2, offset: 0, mode: 'fixed', sig: programSig(node.ends.map((e) => e.road.d.id)) };
}
