// Road network: serialisable data (what the player edits) + derived runtime geometry
// (lanes, intersection connections, conflict zones, crosswalks) rebuilt after every edit.
import {
  Vec, Polyline, add, sub, mul, dot, neg, norm, perpR, dist, turnAngle, bezier, rayIntersect, segIntersect, projSeg, clamp,
} from './geom';
import type { Vehicle } from './vehicle';
import { SignalCtl, genProgram, programSig } from './signals';

export const LANE_W = 3.3;
export const SIDEWALK = 2.6;

export type Control = 'none' | 'priority' | 'allstop' | 'lights';
export type Turn = 'L' | 'S' | 'R';
/** Lane use on an approach: auto (shared outer lanes), dedicated left, dedicated right, both dedicated. */
export type TurnMode = 'auto' | 'L' | 'R' | 'LR';

export interface Phase { moves: string[]; green: number; minGreen: number; maxGreen: number }
export interface SignalProgram {
  phases: Phase[];
  yellow: number;
  allRed: number;
  offset: number;
  mode: 'fixed' | 'actuated';
  sig: string;
}
export interface NodeD {
  id: number; x: number; y: number;
  control: Control;
  main: number[];
  program?: SignalProgram;
  rate: number; // vehicles/h for gateways (degree-1 nodes)
  cw: number[]; // road ids with a crosswalk on this node's approach
  pedRate: number; // pedestrians/h per approach crosswalk
  turnLanes?: Record<string, TurnMode>; // by incoming road id
}
export interface RoadD { id: number; a: number; b: number; lanesAB: number; lanesBA: number; speed: number; name?: string }
export interface CrosswalkD { id: number; road: number; pos: number; kind: 'zebra' | 'signal'; pedRate: number; minGreen: number }
export interface Island { x: number; y: number; r: number; hw: number }
/** Geographic origin of world coordinates (set for networks imported from OSM), see `osm/geo.ts`. */
export interface GeoRef { lat: number; lon: number }
export interface NetData { nodes: NodeD[]; roads: RoadD[]; crosswalks: CrosswalkD[]; nextId: number; islands?: Island[]; geo?: GeoRef }

export interface Snap { node?: number; road?: number; p: Vec }

// ---------------------------------------------------------------- runtime classes

export class Track {
  vehicles: Vehicle[] = [];
  path: Polyline;
  length: number;
  constructor(public key: string, pts: Vec[], public speed: number, public isLane: boolean) {
    this.path = new Polyline(pts);
    this.length = Math.max(0.5, this.path.length);
  }
}

export interface CwZone { cw: CrosswalkRT; lane: Lane; s0: number; s1: number; off: number }

export class Lane extends Track {
  conns: Conn[] = [];
  connByOut = new Map<DirRoad, Conn>();
  inConns: Conn[] = [];
  cwZones: CwZone[] = [];
  stopS: number;
  constructor(key: string, public dr: DirRoad, public index: number, public offset: number,
    public start: Vec, public end: Vec, public heading: Vec, public normal: Vec) {
    super(key, [start, end], dr.speed, true);
    this.stopS = this.length - 0.3;
  }
}

export interface Conflict { other: Conn; s0: number; s1: number; os0: number; os1: number; prio: number; merge: boolean }

export class Conn extends Track {
  conflicts: Conflict[] = [];
  siblings: Conn[] = [];
  constructor(key: string, pts: Vec[], speed: number, public from: Lane, public to: Lane,
    public node: NodeRT, public turn: Turn, public move: string) {
    super(key, pts, speed, false);
  }
}

export class DirRoad {
  lanes: Lane[] = [];
  succ: DirRoad[] = [];
  pred: DirRoad[] = [];
  lanesTo = new Map<DirRoad, number[]>();
  length = 0;
  ema: number;
  constructor(public idx: number, public road: RoadRT, public dir: 0 | 1, public from: NodeRT, public to: NodeRT,
    public heading: Vec, public speed: number) {
    this.ema = speed;
  }
  get key() { return `${this.road.d.id}:${this.dir}`; }
}

export class RoadRT {
  len: number; dir: Vec; nrm: Vec;
  trimA = 0; trimB = 0;
  hwR: number; hwL: number; oneWay: boolean;
  drs: (DirRoad | null)[] = [null, null];
  constructor(public d: RoadD, public A: NodeRT, public B: NodeRT) {
    const v = sub(B.pos, A.pos);
    this.len = Math.max(0.1, Math.hypot(v.x, v.y));
    this.dir = norm(v);
    this.nrm = perpR(this.dir);
    this.oneWay = d.lanesAB === 0 || d.lanesBA === 0;
    if (this.oneWay) {
      const n = d.lanesAB || d.lanesBA;
      this.hwR = this.hwL = (n * LANE_W) / 2;
    } else {
      this.hwR = d.lanesAB * LANE_W;
      this.hwL = d.lanesBA * LANE_W;
    }
  }
  get hw() { return Math.max(this.hwR, this.hwL); }
  posAt(s: number): Vec { return add(this.A.pos, mul(this.dir, s)); }
}

export interface RoadEnd { road: RoadRT; u: Vec; ang: number; trim: number; isA: boolean }
export interface Move { key: string; inRoad: number; outRoad: number; din: DirRoad; dout: DirRoad; turn: Turn; conns: Conn[] }

export class NodeRT {
  pos: Vec;
  ends: RoadEnd[] = [];
  degree = 0;
  gateway = false;
  gated = false;
  conns: Conn[] = [];
  poly: Vec[] = [];
  incoming: DirRoad[] = [];
  outgoing: DirRoad[] = [];
  signal: SignalCtl | null = null;
  moves = new Map<string, Move>();
  pending: { dest: NodeRT; t: number }[] = [];
  constructor(public d: NodeD) { this.pos = { x: d.x, y: d.y }; }
  endOf(roadId: number) { return this.ends.find((e) => e.road.d.id === roadId); }
}

export interface Ped { u: number; dir: number; spd: number; state: 0 | 1; along: number; t0: number; delay: number }

export type CwSig = 'G' | 'Y' | 'AR' | 'W' | 'FL';

export class CrosswalkRT {
  d?: CrosswalkD;
  node?: NodeRT;
  road!: RoadRT;
  pos = 0;
  kind: 'zebra' | 'signal' | 'node' = 'zebra';
  center: Vec = { x: 0, y: 0 };
  along: Vec = { x: 1, y: 0 };
  across: Vec = { x: 0, y: 1 };
  uMin = 0; uMax = 0;
  zones: CwZone[] = [];
  peds: Ped[] = [];
  pedRate = 0;
  minGreen = 25;
  sig: CwSig = 'G';
  sigT = 0;
  constructor(public key: string) {}
  get crossLen() { return this.uMax - this.uMin; }
  carSignal(): 'G' | 'Y' | 'R' {
    if (this.kind !== 'signal') return 'G';
    return this.sig === 'G' ? 'G' : this.sig === 'Y' ? 'Y' : 'R';
  }
  worldPos(u: number, along: number): Vec {
    return { x: this.center.x + this.across.x * u + this.along.x * along, y: this.center.y + this.across.y * u + this.along.y * along };
  }
}

// ---------------------------------------------------------------- network

export class Network {
  nodes = new Map<number, NodeD>();
  roads = new Map<number, RoadD>();
  cws = new Map<number, CrosswalkD>();
  islands: Island[] = [];
  geo?: GeoRef;
  nextId = 1;
  version = 0;

  nn = new Map<number, NodeRT>();
  rn = new Map<number, RoadRT>();
  drs: DirRoad[] = [];
  lanes: Lane[] = [];
  conns: Conn[] = [];
  tracks = new Map<string, Track>();
  crosswalks: CrosswalkRT[] = [];
  gateways: NodeRT[] = [];
  private cwCache = new Map<string, CrosswalkRT>();
  private sigCache = new Map<number, SignalCtl>();
  private emaCache = new Map<string, number>();

  // ------------------------------------------------------------ serialisation
  toData(): NetData {
    return {
      nodes: [...this.nodes.values()].map((n) => JSON.parse(JSON.stringify(n))),
      roads: [...this.roads.values()].map((r) => ({ ...r })),
      crosswalks: [...this.cws.values()].map((c) => ({ ...c })),
      nextId: this.nextId,
      islands: this.islands.map((i) => ({ ...i })),
      geo: this.geo ? { ...this.geo } : undefined,
    };
  }

  load(d: NetData) {
    this.nodes.clear(); this.roads.clear(); this.cws.clear();
    this.cwCache.clear(); this.sigCache.clear(); this.emaCache.clear();
    for (const n of d.nodes) this.nodes.set(n.id, { pedRate: 120, cw: [], main: [], rate: 300, control: 'none', ...JSON.parse(JSON.stringify(n)) });
    for (const r of d.roads) this.roads.set(r.id, { ...r });
    for (const c of d.crosswalks || []) this.cws.set(c.id, { ...c });
    this.nextId = d.nextId;
    this.islands = (d.islands ?? []).map((i) => ({ ...i }));
    this.geo = d.geo ? { ...d.geo } : undefined;
    this.rebuild();
  }

  clear() { this.load({ nodes: [], roads: [], crosswalks: [], nextId: 1 }); }

  // ------------------------------------------------------------ editing primitives
  addNode(x: number, y: number): NodeD {
    const n: NodeD = { id: this.nextId++, x, y, control: 'none', main: [], rate: 300, cw: [], pedRate: 120 };
    this.nodes.set(n.id, n);
    return n;
  }

  addRoad(a: number, b: number, lanesAB = 1, lanesBA = 1, speed = 50): RoadD {
    const r: RoadD = { id: this.nextId++, a, b, lanesAB, lanesBA, speed };
    this.roads.set(r.id, r);
    return r;
  }

  addCrosswalk(road: number, pos: number, kind: 'zebra' | 'signal' = 'zebra'): CrosswalkD {
    const c: CrosswalkD = { id: this.nextId++, road, pos, kind, pedRate: 200, minGreen: 25 };
    this.cws.set(c.id, c);
    return c;
  }

  roadsOf(nodeId: number): RoadD[] {
    const out: RoadD[] = [];
    for (const r of this.roads.values()) if (r.a === nodeId || r.b === nodeId) out.push(r);
    return out;
  }

  roadBetween(a: number, b: number): RoadD | undefined {
    for (const r of this.roads.values()) if ((r.a === a && r.b === b) || (r.a === b && r.b === a)) return r;
    return undefined;
  }

  private replaceRoadRef(nodeId: number, oldId: number, newId: number) {
    const n = this.nodes.get(nodeId);
    if (!n) return;
    n.cw = n.cw.map((x) => (x === oldId ? newId : x));
    n.main = n.main.map((x) => (x === oldId ? newId : x));
    if (n.turnLanes?.[oldId]) { n.turnLanes[newId] = n.turnLanes[oldId]; delete n.turnLanes[oldId]; }
    if (n.program) {
      for (const ph of n.program.phases) {
        ph.moves = ph.moves.map((m) => {
          const [i, o] = m.split('>').map(Number);
          return `${i === oldId ? newId : i}>${o === oldId ? newId : o}`;
        });
      }
      const ids = this.roadsOf(nodeId).map((r) => r.id);
      n.program.sig = programSig(ids);
    }
  }

  splitRoad(roadId: number, p: Vec): number {
    const r = this.roads.get(roadId)!;
    const A = this.nodes.get(r.a)!, B = this.nodes.get(r.b)!;
    const pr = projSeg(p, A, B);
    const total = dist(A, B);
    const sd = pr.t * total;
    const n = this.addNode(pr.x, pr.y);
    const r2: RoadD = { id: this.nextId++, a: n.id, b: r.b, lanesAB: r.lanesAB, lanesBA: r.lanesBA, speed: r.speed };
    this.roads.set(r2.id, r2);
    const oldB = r.b;
    r.b = n.id;
    this.replaceRoadRef(oldB, r.id, r2.id);
    for (const c of this.cws.values()) {
      if (c.road === r.id && c.pos > sd) { c.road = r2.id; c.pos -= sd; }
    }
    return n.id;
  }

  removeRoad(id: number) {
    const r = this.roads.get(id);
    if (!r) return;
    this.roads.delete(id);
    for (const c of [...this.cws.values()]) if (c.road === id) this.cws.delete(c.id);
    for (const nid of [r.a, r.b]) {
      const n = this.nodes.get(nid);
      if (!n) continue;
      n.cw = n.cw.filter((x) => x !== id);
      n.main = n.main.filter((x) => x !== id);
      if (this.roadsOf(nid).length === 0) this.nodes.delete(nid);
    }
  }

  removeNode(id: number) {
    for (const r of this.roadsOf(id)) this.removeRoad(r.id);
    this.nodes.delete(id);
  }

  /** Draw a road between two snapped points, creating intersections where it crosses existing roads. */
  drawRoad(s0: Snap, s1: Snap, lanesAB: number, lanesBA: number, speed: number): boolean {
    const P0 = s0.node ? this.nodes.get(s0.node)! : s0.p;
    const P1 = s1.node ? this.nodes.get(s1.node)! : s1.p;
    if (dist(P0, P1) < 6) return false;
    const excl = new Set<number>();
    if (s0.road) excl.add(s0.road);
    if (s1.road) excl.add(s1.road);
    const crossings: { t: number; road: number; x: number; y: number }[] = [];
    for (const r of this.roads.values()) {
      if (excl.has(r.id)) continue;
      if (r.a === s0.node || r.b === s0.node || r.a === s1.node || r.b === s1.node) continue;
      const A = this.nodes.get(r.a)!, B = this.nodes.get(r.b)!;
      const hit = segIntersect(P0, P1, A, B);
      if (hit && hit.t > 0.001 && hit.t < 0.999) crossings.push({ t: hit.t, road: r.id, x: hit.x, y: hit.y });
    }
    crossings.sort((a, b) => a.t - b.t);
    const resolve = (s: Snap): number => {
      if (s.node) return s.node;
      if (s.road && this.roads.has(s.road)) return this.splitRoad(s.road, s.p);
      return this.addNode(s.p.x, s.p.y).id;
    };
    const a = resolve(s0);
    const b = resolve(s1);
    const chain = [a];
    for (const c of crossings) {
      const r = this.roads.get(c.road);
      if (!r) continue;
      const A = this.nodes.get(r.a)!, B = this.nodes.get(r.b)!;
      let nid: number;
      if (dist(A, c) < 7) nid = A.id;
      else if (dist(B, c) < 7) nid = B.id;
      else nid = this.splitRoad(r.id, c);
      chain.push(nid);
    }
    chain.push(b);
    for (let i = 1; i < chain.length; i++) {
      const u = chain[i - 1], w = chain[i];
      if (u === w) continue;
      const nu = this.nodes.get(u)!, nw = this.nodes.get(w)!;
      if (dist(nu, nw) < 3) continue;
      const ex = this.roadBetween(u, w);
      if (ex) {
        const same = ex.a === u;
        ex.lanesAB = same ? lanesAB : lanesBA;
        ex.lanesBA = same ? lanesBA : lanesAB;
        ex.speed = speed;
      } else this.addRoad(u, w, lanesAB, lanesBA, speed);
    }
    return true;
  }

  toggleNodeCrosswalk(nodeId: number, roadId: number) {
    const n = this.nodes.get(nodeId)!;
    if (n.cw.includes(roadId)) n.cw = n.cw.filter((x) => x !== roadId);
    else n.cw.push(roadId);
  }

  /** Replace an intersection with a one-way ring (counter-clockwise on screen, right-hand traffic). */
  makeRoundabout(nodeId: number): string | null {
    const n = this.nodes.get(nodeId);
    if (!n) return 'Brak węzła';
    const roads = this.roadsOf(nodeId);
    if (roads.length < 3) return 'Rondo wymaga skrzyżowania z co najmniej 3 wlotami';
    const maxLanes = Math.max(...roads.map((r) => Math.max(r.lanesAB, r.lanesBA)));
    const ringLanes = maxLanes >= 2 ? 2 : 1;
    const radius = ringLanes === 2 ? 27 : 21;
    const arms: { road: RoadD; ang: number; node: NodeD }[] = [];
    for (const r of roads) {
      const other = this.nodes.get(r.a === nodeId ? r.b : r.a)!;
      if (dist(n, other) < radius + 14) return 'Wloty są za krótkie na rondo — wydłuż drogi';
      const u = norm(sub(other, n));
      arms.push({ road: r, ang: Math.atan2(u.y, u.x), node: n });
    }
    arms.sort((a, b) => a.ang - b.ang);
    for (let i = 0; i < arms.length; i++) {
      const gap = ((i + 1 < arms.length ? arms[i + 1].ang : arms[0].ang + 2 * Math.PI) - arms[i].ang);
      if (gap < 0.45) return 'Wloty są zbyt blisko siebie kątowo';
    }
    const ring: { id: number; ang: number; arm: boolean }[] = [];
    for (let i = 0; i < arms.length; i++) {
      const a = arms[i];
      const rn = this.addNode(n.x + Math.cos(a.ang) * radius, n.y + Math.sin(a.ang) * radius);
      if (a.road.a === nodeId) a.road.a = rn.id; else a.road.b = rn.id;
      ring.push({ id: rn.id, ang: a.ang, arm: true });
      const next = i + 1 < arms.length ? arms[i + 1].ang : arms[0].ang + 2 * Math.PI;
      const gap = next - a.ang;
      const m = Math.floor(gap / 0.62);
      for (let j = 1; j <= m; j++) {
        const ang = a.ang + (gap * j) / (m + 1);
        const mid = this.addNode(n.x + Math.cos(ang) * radius, n.y + Math.sin(ang) * radius);
        ring.push({ id: mid.id, ang, arm: false });
      }
    }
    // ring order is by increasing angle; circulation goes towards decreasing angle
    const ringRoads: number[] = [];
    for (let i = 0; i < ring.length; i++) {
      const from = ring[(i + 1) % ring.length], to = ring[i];
      ringRoads.push(this.addRoad(from.id, to.id, ringLanes, 0, 30).id);
    }
    for (let i = 0; i < ring.length; i++) {
      if (!ring[i].arm) continue;
      const nd = this.nodes.get(ring[i].id)!;
      nd.control = 'priority';
      const inRoad = ringRoads[i]; // from i+1 -> i
      const outRoad = ringRoads[(i - 1 + ring.length) % ring.length]; // from i -> i-1
      nd.main = [inRoad, outRoad];
    }
    this.nodes.delete(nodeId);
    this.islands.push({ x: n.x, y: n.y, r: radius, hw: (ringLanes * LANE_W) / 2 });
    return null;
  }

  // ------------------------------------------------------------ hit testing
  nodeAt(p: Vec, r: number): NodeD | undefined {
    let best: NodeD | undefined, bd = r;
    for (const n of this.nodes.values()) {
      const d = dist(n, p);
      if (d < bd) { bd = d; best = n; }
    }
    return best;
  }

  roadAt(p: Vec, extra = 0): { road: RoadD; t: number; s: number; d: number } | undefined {
    let best: { road: RoadD; t: number; s: number; d: number } | undefined;
    for (const r of this.roads.values()) {
      const rt = this.rn.get(r.id);
      const A = this.nodes.get(r.a)!, B = this.nodes.get(r.b)!;
      const pr = projSeg(p, A, B);
      const hw = rt ? rt.hw : LANE_W;
      if (pr.d <= hw + extra && (!best || pr.d < best.d)) best = { road: r, t: pr.t, s: pr.t * dist(A, B), d: pr.d };
    }
    return best;
  }

  crosswalkAt(p: Vec): CrosswalkRT | undefined {
    for (const c of this.crosswalks) {
      const d = sub(p, c.center);
      const a = dot(d, c.along), u = dot(d, c.across);
      if (Math.abs(a) < 3 && u > c.uMin - 1 && u < c.uMax + 1) return c;
    }
    return undefined;
  }

  // ------------------------------------------------------------ rebuild derived geometry
  rebuild() {
    this.version++;
    for (const dr of this.drs) this.emaCache.set(dr.key, dr.ema);
    this.islands = this.islands.filter((i) => {
      let k = 0;
      for (const n of this.nodes.values()) if (Math.abs(Math.hypot(n.x - i.x, n.y - i.y) - i.r) < 2) k++;
      return k >= 3;
    });
    const nn = new Map<number, NodeRT>();
    const rn = new Map<number, RoadRT>();
    for (const d of this.nodes.values()) nn.set(d.id, new NodeRT(d));
    for (const d of this.roads.values()) {
      const A = nn.get(d.a), B = nn.get(d.b);
      if (!A || !B || A === B) continue;
      const r = new RoadRT(d, A, B);
      rn.set(d.id, r);
      A.ends.push({ road: r, u: r.dir, ang: Math.atan2(r.dir.y, r.dir.x), trim: 0, isA: true });
      const ub = neg(r.dir);
      B.ends.push({ road: r, u: ub, ang: Math.atan2(ub.y, ub.x), trim: 0, isA: false });
    }
    this.nn = nn;
    this.rn = rn;

    // --- trims
    for (const node of nn.values()) {
      node.ends.sort((a, b) => a.ang - b.ang);
      node.degree = node.ends.length;
      node.gateway = node.degree === 1;
      node.gated = node.degree >= 3;
      for (const e of node.ends) {
        let t = 0;
        if (node.degree >= 3) {
          for (const f of node.ends) {
            if (f === e) continue;
            const c = dot(e.u, f.u);
            // opposite roads, and near-parallel ones (two carriageways of one street) need no clearance
            if (c < -0.9 || c > 0.9) continue;
            const s = Math.max(Math.sqrt(Math.max(0, 1 - c * c)), 0.3);
            t = Math.max(t, (f.road.hw + e.road.hw * Math.abs(c)) / s);
          }
          t += 1.8;
        } else if (node.degree === 2) {
          // a bend: just enough room for a smooth arc on the inside edge
          const f = node.ends[0] === e ? node.ends[1] : node.ends[0];
          const defl = Math.PI - Math.acos(clamp(dot(e.u, f.u), -1, 1));
          const hw = Math.max(e.road.hw, f.road.hw);
          t = Math.max(1, Math.min(hw * 2.5, hw * Math.tan(defl / 2) + 0.6));
          const [r1, r2] = node.ends.map((x) => x.road.d);
          if (r1.lanesAB + r1.lanesBA !== r2.lanesAB + r2.lanesBA) t = Math.max(t, 7);
        }
        e.trim = t;
        if (e.isA) e.road.trimA = t; else e.road.trimB = t;
      }
    }
    for (const r of rn.values()) {
      const sum = r.trimA + r.trimB;
      if (sum > r.len - 2) {
        const k = Math.max(0, r.len - 2) / sum;
        r.trimA *= k; r.trimB *= k;
        for (const e of r.A.ends) if (e.road === r) e.trim = r.trimA;
        for (const e of r.B.ends) if (e.road === r) e.trim = r.trimB;
      }
    }

    // --- control sanity + automatic main road
    for (const node of nn.values()) {
      const d = node.d;
      if (node.degree < 3 && d.control !== 'none') { d.control = 'none'; d.program = undefined; }
      if (d.control === 'priority') {
        const ids = node.ends.map((e) => e.road.d.id);
        d.main = d.main.filter((x) => ids.includes(x));
        if (d.main.length < 2) d.main = autoMain(node);
      }
      d.cw = d.cw.filter((id) => node.ends.some((e) => e.road.d.id === id));
    }

    // --- directional roads and lanes
    this.drs = [];
    this.lanes = [];
    this.tracks = new Map();
    for (const r of rn.values()) {
      for (const dir of [0, 1] as const) {
        const n = dir === 0 ? r.d.lanesAB : r.d.lanesBA;
        if (n <= 0) continue;
        const from = dir === 0 ? r.A : r.B, to = dir === 0 ? r.B : r.A;
        const h = dir === 0 ? r.dir : neg(r.dir);
        const nr = perpR(h);
        const tFrom = dir === 0 ? r.trimA : r.trimB, tTo = dir === 0 ? r.trimB : r.trimA;
        const sc = add(from.pos, mul(h, tFrom));
        const ec = sub(to.pos, mul(h, tTo));
        const dr = new DirRoad(this.drs.length, r, dir, from, to, h, r.d.speed / 3.6);
        dr.ema = this.emaCache.get(dr.key) ?? dr.speed;
        for (let i = 0; i < n; i++) {
          const off = r.oneWay ? (i + 0.5 - n / 2) * LANE_W : (i + 0.5) * LANE_W;
          const lane = new Lane(`l:${r.d.id}:${dir}:${i}`, dr, i, off, add(sc, mul(nr, off)), add(ec, mul(nr, off)), h, nr);
          dr.lanes.push(lane);
          this.lanes.push(lane);
          this.tracks.set(lane.key, lane);
        }
        dr.length = dr.lanes[0].length;
        r.drs[dir] = dr;
        this.drs.push(dr);
        from.outgoing.push(dr);
        to.incoming.push(dr);
      }
    }

    // --- crosswalks
    const newCache = new Map<string, CrosswalkRT>();
    this.crosswalks = [];
    const setupCw = (key: string, r: RoadRT, pos: number, kind: CrosswalkRT['kind']) => {
      const cw = this.cwCache.get(key) ?? new CrosswalkRT(key);
      cw.road = r; cw.pos = pos; cw.kind = kind;
      cw.center = r.posAt(pos); cw.along = r.dir; cw.across = r.nrm;
      cw.uMin = -r.hwL - 1.2; cw.uMax = r.hwR + 1.2;
      cw.zones = [];
      for (const dr of r.drs) {
        if (!dr) continue;
        for (const lane of dr.lanes) {
          const s = dr.dir === 0 ? pos - r.trimA : r.len - pos - r.trimB;
          const z: CwZone = { cw, lane, s0: s - 2, s1: s + 2, off: dr.dir === 0 ? lane.offset : -lane.offset };
          lane.cwZones.push(z);
          cw.zones.push(z);
        }
      }
      for (const p of cw.peds) p.u = clamp(p.u, cw.uMin, cw.uMax);
      newCache.set(key, cw);
      this.crosswalks.push(cw);
      return cw;
    };
    for (const c of this.cws.values()) {
      const r = rn.get(c.road);
      if (!r) { this.cws.delete(c.id); continue; }
      const lo = r.trimA + 3, hi = r.len - r.trimB - 3;
      if (hi <= lo) continue;
      c.pos = clamp(c.pos, lo, hi);
      const cw = setupCw('m' + c.id, r, c.pos, c.kind);
      cw.d = c; cw.node = undefined; cw.pedRate = c.pedRate; cw.minGreen = c.minGreen;
    }
    for (const node of nn.values()) {
      if (node.degree < 3) continue;
      for (const rid of node.d.cw) {
        const r = rn.get(rid)!;
        const isA = r.A === node;
        if (r.len - r.trimA - r.trimB < 14) continue;
        const pos = isA ? r.trimA + 2.5 : r.len - r.trimB - 2.5;
        const cw = setupCw(`n${node.d.id}:${rid}`, r, pos, 'node');
        cw.node = node; cw.d = undefined; cw.pedRate = node.d.pedRate;
      }
    }
    this.cwCache = newCache;
    for (const lane of this.lanes) {
      lane.cwZones.sort((a, b) => a.s0 - b.s0);
      for (const z of lane.cwZones) if (z.cw.node && z.s1 > lane.length - 6) lane.stopS = Math.min(lane.stopS, z.s0 - 1);
    }

    // --- connections inside nodes
    this.conns = [];
    for (const node of nn.values()) {
      if (node.gateway || node.degree < 2) continue;
      for (const din of node.incoming) this.buildConns(node, din);
      this.buildConflicts(node);
    }
    for (const dr of this.drs) {
      for (const lane of dr.lanes) {
        for (const c of lane.conns) {
          const dout = c.to.dr;
          lane.connByOut.set(dout, c);
          let arr = dr.lanesTo.get(dout);
          if (!arr) { arr = []; dr.lanesTo.set(dout, arr); dr.succ.push(dout); dout.pred.push(dr); }
          if (!arr.includes(lane.index)) arr.push(lane.index);
          c.siblings = lane.conns.filter((x) => x !== c);
        }
      }
    }

    // --- signals
    const newSig = new Map<number, SignalCtl>();
    for (const node of nn.values()) {
      const d = node.d;
      if (d.control !== 'lights') { d.program = undefined; continue; }
      const sig = programSig(node.ends.map((e) => e.road.d.id));
      if (!d.program || d.program.sig !== sig) d.program = genProgram(node, '2');
      const ctl = this.sigCache.get(d.id) ?? new SignalCtl();
      ctl.attach(node);
      node.signal = ctl;
      newSig.set(d.id, ctl);
    }
    this.sigCache = newSig;

    // --- intersection polygons
    for (const node of nn.values()) {
      if (node.degree < 2) continue;
      const pts: { p: Vec; a: number }[] = [];
      for (const e of node.ends) {
        const r = e.road;
        const c = add(node.pos, mul(e.u, e.trim));
        for (const p of [add(c, mul(r.nrm, r.hwR)), sub(c, mul(r.nrm, r.hwL))]) {
          pts.push({ p, a: Math.atan2(p.y - node.pos.y, p.x - node.pos.x) });
        }
      }
      pts.sort((a, b) => a.a - b.a);
      node.poly = pts.map((x) => x.p);
    }

    this.gateways = [...nn.values()].filter((n) => n.gateway);
  }

  private buildConns(node: NodeRT, din: DirRoad) {
    let outs = node.outgoing.filter((o) => o.road !== din.road);
    if (!outs.length) outs = node.outgoing.filter((o) => o.road === din.road);
    if (!outs.length) return;
    const items = outs.map((o) => ({ o, d: turnAngle(din.heading, o.heading) })).sort((a, b) => a.d - b.d);
    const single = items.length === 1;
    const turnOf = (d: number): Turn => {
      if (single && node.degree === 2) return 'S';
      if (Math.abs(d) > 2.6) return 'L';
      return d < -0.61 ? 'L' : d > 0.61 ? 'R' : 'S';
    };
    const n = din.lanes.length;
    const all = din.lanes.map((_, i) => i);
    const lanesFor = new Map<DirRoad, number[]>();
    if (single || n === 1) for (const it of items) lanesFor.set(it.o, all);
    else {
      const L = items.filter((t) => turnOf(t.d) === 'L');
      const S = items.filter((t) => turnOf(t.d) === 'S');
      const R = items.filter((t) => turnOf(t.d) === 'R');
      let mode = node.d.turnLanes?.[din.road.d.id] ?? 'auto';
      if (mode === 'LR' && n < 3) mode = 'auto';
      if (S.length) {
        let sl = n >= 3 && L.length ? all.slice(1) : all;
        if (mode === 'L' && L.length) sl = all.slice(1);
        if (mode === 'R' && R.length) sl = L.length && n >= 3 ? all.slice(1, n - 1) : all.slice(0, n - 1);
        if (mode === 'LR') sl = all.slice(L.length ? 1 : 0, R.length ? n - 1 : n);
        for (const t of L) lanesFor.set(t.o, [0]);
        for (const t of S) lanesFor.set(t.o, sl);
        for (const t of R) lanesFor.set(t.o, [n - 1]);
      } else if (L.length && R.length) {
        const half = Math.ceil(n / 2);
        for (const t of L) lanesFor.set(t.o, all.slice(0, half));
        for (const t of R) lanesFor.set(t.o, all.slice(half));
      } else for (const t of items) lanesFor.set(t.o, all);
    }
    for (const it of items) {
      const idxs = lanesFor.get(it.o)!;
      const turn = turnOf(it.d);
      const k = it.o.lanes.length, c = idxs.length;
      const move = `${din.road.d.id}>${it.o.road.d.id}`;
      let mv = node.moves.get(move);
      if (!mv) {
        mv = { key: move, inRoad: din.road.d.id, outRoad: it.o.road.d.id, din, dout: it.o, turn, conns: [] };
        node.moves.set(move, mv);
      }
      for (let p = 0; p < c; p++) {
        const i = idxs[p];
        const j = turn === 'L' ? Math.min(p, k - 1) : Math.max(0, k - 1 - (c - 1 - p));
        const from = din.lanes[i], to = it.o.lanes[j];
        const conn = this.makeConn(node, from, to, turn, move, it.d);
        from.conns.push(conn);
        to.inConns.push(conn);
        node.conns.push(conn);
        mv.conns.push(conn);
        this.conns.push(conn);
        this.tracks.set(conn.key, conn);
      }
    }
  }

  private makeConn(node: NodeRT, from: Lane, to: Lane, turn: Turn, move: string, delta: number): Conn {
    const P0 = from.end, h0 = from.heading, P3 = to.start, h3 = to.heading;
    const dd = dist(P0, P3);
    let c1: Vec, c2: Vec;
    const ri = rayIntersect(P0, h0, P3, neg(h3));
    if (Math.abs(delta) > 2.6) {
      const k = Math.max(dd, 5);
      c1 = add(P0, mul(h0, k)); c2 = sub(P3, mul(h3, k));
    } else if (Math.abs(delta) > 0.25 && ri && ri.t > 0.3 && ri.u > 0.3) {
      c1 = add(P0, mul(h0, ri.t * 0.55)); c2 = add(P3, mul(neg(h3), ri.u * 0.55));
    } else {
      const k = dd * 0.35;
      c1 = add(P0, mul(h0, k)); c2 = sub(P3, mul(h3, k));
    }
    const pts = bezier(P0, c1, c2, P3, Math.max(6, Math.ceil(dd / 0.9) + 2));
    const tmp = new Polyline(pts);
    const R = tmp.minRadius();
    const vc = R === Infinity ? 99 : clamp(Math.sqrt(2.8 * R), 3.5, 30);
    const speed = Math.min(vc, Math.max(from.speed, to.speed));
    return new Conn(`c:${from.key}>${to.key}`, pts, speed, from, to, node, turn, move);
  }

  private buildConflicts(node: NodeRT) {
    const cs = node.conns;
    const zone = (a: Conn, b: Conn, merge: boolean): [number, number] | null => {
      let s0 = -1, s1 = -1;
      const n = Math.ceil(a.length / 0.5);
      const P = { x: 0, y: 0, a: 0 };
      for (let i = 0; i <= n; i++) {
        const s = (i / n) * a.length;
        a.path.pose(s, P);
        const d = b.path.distTo(P.x, P.y);
        if (d < 2.4) {
          if (s0 < 0) s0 = s;
          s1 = s;
        } else if (s0 >= 0 && !merge) break;
      }
      if (merge) return s0 < 0 ? [Math.max(0, a.length - 2), a.length] : [s0, a.length];
      return s0 < 0 ? null : [s0, s1];
    };
    for (let i = 0; i < cs.length; i++) {
      for (let j = i + 1; j < cs.length; j++) {
        const a = cs[i], b = cs[j];
        if (a.from === b.from) continue;
        const merge = a.to === b.to;
        const za = zone(a, b, merge), zb = zone(b, a, merge);
        if (!za || !zb) continue;
        const p = comparePrio(a, b, node);
        a.conflicts.push({ other: b, s0: za[0], s1: za[1], os0: zb[0], os1: zb[1], prio: p, merge });
        b.conflicts.push({ other: a, s0: zb[0], s1: zb[1], os0: za[0], os1: za[1], prio: -p, merge });
      }
    }
  }
}

const RANK: Record<Turn, number> = { S: 0, R: 1, L: 2 };

/** +1 when c1 has right of way over c2, -1 the opposite, 0 none (first come, first served). */
export function comparePrio(c1: Conn, c2: Conn, node: NodeRT): number {
  const ctrl = node.d.control;
  if (ctrl === 'allstop') return 0;
  const r1 = c1.from.dr.road.d.id, r2 = c2.from.dr.road.d.id;
  if (ctrl === 'priority') {
    const m1 = node.d.main.includes(r1), m2 = node.d.main.includes(r2);
    if (m1 && !m2) return 1;
    if (!m1 && m2) return -1;
  }
  const a1 = neg(c1.from.heading), a2 = neg(c2.from.heading);
  const opp = dot(a1, a2) < -0.75;
  const k1 = RANK[c1.turn], k2 = RANK[c2.turn];
  if (opp || ctrl === 'lights') {
    if (k1 < k2) return 1;
    if (k1 > k2) return -1;
    if (opp) return 0;
  }
  return dot(a1, perpR(c2.from.heading)) > 0 ? 1 : -1;
}

export function autoMain(node: NodeRT): number[] {
  let best: number[] = [], bs = -Infinity;
  for (let i = 0; i < node.ends.length; i++) {
    for (let j = i + 1; j < node.ends.length; j++) {
      const a = node.ends[i], b = node.ends[j];
      const la = a.road.d.lanesAB + a.road.d.lanesBA, lb = b.road.d.lanesAB + b.road.d.lanesBA;
      const score = (la + lb) * 10 + (a.road.d.speed + b.road.d.speed) / 10 - dot(a.u, b.u) * 15;
      if (score > bs) { bs = score; best = [a.road.d.id, b.road.d.id]; }
    }
  }
  return best;
}

/** All candidate main-road pairs at a node (for cycling in the UI). */
export function mainPairs(node: NodeRT): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < node.ends.length; i++)
    for (let j = i + 1; j < node.ends.length; j++) out.push([node.ends[i].road.d.id, node.ends[j].road.d.id]);
  return out;
}
