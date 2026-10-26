// OSM → network conversion.
//  1. ways filtered by class/access, projected to local meters (osm/geo.ts)
//  2. split at shared nodes into edges, clipped to the import circle (cut ends become gateways)
//  3. only near-duplicate junction nodes merged (≤ MERGE_R); dual carriageways stay separate one-way roads
//  4. polylines simplified (Douglas–Peucker + minimum spacing); each kept vertex becomes a bend node
//  5. tags → lanes, one-way, speed, turn lanes; signals, stop/give-way, roundabouts → junction control
//  6. crossing nodes → crosswalks on junction approaches or mid-block; gateway demand from road class
import { Projection } from './geo';
import { Network, NetData, NodeD, RoadD, CrosswalkD, Island, TurnMode, LANE_W } from '../network';
import { genProgram } from '../signals';
import { ImportParams, ImportResult, OsmData, OsmNode, OsmWay, ImportError, ROAD_CLASSES } from './types';

const MERGE_R = 4; // m — junction nodes closer than this are one node
const DP_TOL = 1.5; // m — Douglas–Peucker tolerance
const MIN_SPACING = 12; // m — minimum distance between kept bend vertices (8 m on roundabouts)
const SIGNAL_R = 35; // m — a signal node (often at the stop line) this close to a junction node controls it
const SIGNAL_CLUSTER_R = 50; // m — signalised nodes this close form one junction (shared phase order)
const CROSSING_NODE_R = 22; // m — a crossing this close to a junction becomes its approach crosswalk
const SIGN_R = 30;
const MIN_RING_RADIUS = 12; // m — smaller roundabouts are imported as an ordinary junction
const MIN_LINK_LANE = 7; // m — shorter lane between two junctions: merge them (no room to wait in between) // m — a stop/give-way sign this close to a junction marks that approach minor

const RANK: Record<string, number> = { motorway: 7, trunk: 6, primary: 5, secondary: 4, tertiary: 3, unclassified: 2, residential: 1 };
const GATEWAY_RATE: Record<string, number> = { motorway: 700, trunk: 600, primary: 480, secondary: 340, tertiary: 220, unclassified: 110, residential: 60 };
const DEAD_END_RATE = 25;

interface P { x: number; y: number }
interface Attr {
  cls: string; rank: number; link: boolean;
  oneway: boolean; lanesF: number; lanesB: number; speed: number;
  name?: string; ring: boolean; turnF?: string; turnB?: string;
}
interface GNode { key: string; x: number; y: number; boundary: boolean }
interface Edge { a: string; b: string; pts: P[]; attr: Attr }

// ------------------------------------------------------------------ tag parsing

function parseLanes(t: Record<string, string>, cls: string, oneway: boolean): [number, number] {
  const int = (v?: string) => { const n = parseInt(v ?? '', 10); return Number.isFinite(n) && n > 0 ? n : 0; };
  const psv = int(t['lanes:psv']) + int(t['lanes:bus']);
  const cap = (n: number) => Math.max(1, Math.min(4, n));
  if (oneway) {
    const n = int(t.lanes) - psv;
    return [cap(n > 0 ? n : cls === 'trunk' || cls === 'primary' || cls === 'motorway' ? 2 : 1), 0];
  }
  const f = int(t['lanes:forward']), b = int(t['lanes:backward']);
  if (f && b) return [cap(f), cap(b)];
  const n = int(t.lanes) - psv;
  if (n >= 2) return [cap(Math.ceil(n / 2)), cap(Math.floor(n / 2))];
  return [1, 1];
}

function parseSpeed(v: string | undefined, cls: string): number {
  if (v) {
    const n = parseInt(v, 10);
    if (Number.isFinite(n) && n > 0) return Math.max(10, Math.min(130, v.includes('mph') ? Math.round(n * 1.609) : n));
    if (v === 'PL:urban') return 50;
    if (v === 'PL:rural') return 90;
    if (v === 'PL:motorway') return 140;
    if (v === 'walk') return 10;
    if (/zone:?30/.test(v)) return 30;
  }
  return cls === 'residential' ? 40 : 50;
}

/** Dedicated left / right lanes from a `turn:lanes` value, when it describes exactly `n` lanes. */
function turnMode(v: string | undefined, n: number): TurnMode | undefined {
  if (!v || n < 2) return undefined;
  const lanes = v.split('|');
  if (lanes.length !== n) return undefined;
  const has = (s: string, k: string) => s.split(';').some((x) => x.trim() === k);
  const leftOnly = has(lanes[0], 'left') && !has(lanes[0], 'through');
  const rightOnly = has(lanes[n - 1], 'right') && !has(lanes[n - 1], 'through');
  if (leftOnly && rightOnly && n >= 3) return 'LR';
  if (leftOnly) return 'L';
  if (rightOnly) return 'R';
  return undefined;
}

// ------------------------------------------------------------------ geometry helpers

/** Parameter interval [t0, t1] of segment a→b that lies inside the circle of radius r around the origin. */
function segInCircle(a: P, b: P, r: number): [number, number] | null {
  const dx = b.x - a.x, dy = b.y - a.y;
  const A = dx * dx + dy * dy, B = 2 * (a.x * dx + a.y * dy), Cc = a.x * a.x + a.y * a.y - r * r;
  if (A < 1e-9) return Cc <= 0 ? [0, 1] : null;
  const disc = B * B - 4 * A * Cc;
  if (disc <= 0) return null;
  const s = Math.sqrt(disc);
  const t0 = Math.max(0, (-B - s) / (2 * A)), t1 = Math.min(1, (-B + s) / (2 * A));
  return t0 < t1 ? [t0, t1] : null;
}

function douglasPeucker(pts: P[], tol: number): P[] {
  if (pts.length <= 2) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    const a = pts[i], b = pts[j];
    const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1e-9;
    let best = -1, bd = tol;
    for (let k = i + 1; k < j; k++) {
      const d = Math.abs((pts[k].x - a.x) * dy - (pts[k].y - a.y) * dx) / L;
      if (d > bd) { bd = d; best = k; }
    }
    if (best >= 0) { keep[best] = 1; stack.push([i, best], [best, j]); }
  }
  return pts.filter((_, i) => keep[i]);
}

function spaced(pts: P[], min: number): P[] {
  if (pts.length <= 2) return pts;
  const out = [pts[0]];
  const end = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i], last = out[out.length - 1];
    if (Math.hypot(p.x - last.x, p.y - last.y) >= min && Math.hypot(end.x - p.x, end.y - p.y) >= min) out.push(p);
  }
  out.push(end);
  return out;
}

function projectOnSeg(p: P, a: P, b: P): { t: number; d: number } {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy || 1e-9;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return { t, d: Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t) };
}

class UnionFind {
  p = new Map<string, string>();
  find(k: string): string {
    let r = this.p.get(k) ?? k;
    while (r !== (this.p.get(r) ?? r)) r = this.p.get(r)!;
    let c = k;
    while (c !== r) { const n = this.p.get(c) ?? c; this.p.set(c, r); c = n; }
    return r;
  }
  union(a: string, b: string) { const ra = this.find(a), rb = this.find(b); if (ra !== rb) this.p.set(ra, rb); }
}

// ------------------------------------------------------------------ conversion

export function convertOsm(osm: OsmData, p: ImportParams): ImportResult {
  const proj = new Projection({ lat: p.lat, lon: p.lon });
  const classes = new Set(ROAD_CLASSES[p.detail]);
  const R = p.radius;

  const nodes = new Map<number, OsmNode & P>();
  const ways: OsmWay[] = [];
  for (const e of osm.elements) {
    if (e.type === 'node') nodes.set(e.id, { ...e, ...proj.toXY(e.lat, e.lon) });
    else {
      const t = e.tags ?? {};
      const cls = (t.highway ?? '').replace(/_link$/, '');
      if (!classes.has(cls) || t.area === 'yes') continue;
      if (['private', 'no'].includes(t.access ?? '') || ['private', 'no'].includes(t.motor_vehicle ?? '')) continue;
      ways.push(e);
    }
  }

  // --- 1–2: edges between shared nodes, clipped to the circle
  const use = new Map<number, number>();
  for (const w of ways) w.nodes.forEach((id, i) => use.set(id, (use.get(id) ?? 0) + (i === 0 || i === w.nodes.length - 1 ? 2 : 1)));
  const gnodes = new Map<string, GNode>();
  const edges: Edge[] = [];
  let bcount = 0;
  const gnode = (key: string, q: P, boundary: boolean) => {
    let n = gnodes.get(key);
    if (!n) { n = { key, x: q.x, y: q.y, boundary }; gnodes.set(key, n); }
    return n;
  };
  for (const w of ways) {
    const t = w.tags ?? {};
    const cls = (t.highway ?? '').replace(/_link$/, '');
    const ring = t.junction === 'roundabout' || t.junction === 'circular';
    const ow = t.oneway === 'yes' || t.oneway === '1' || t.oneway === 'true' ? 1 : t.oneway === '-1' ? -1 : ring || cls === 'motorway' ? 1 : 0;
    let ids = w.nodes.filter((id) => nodes.has(id));
    if (ow === -1) ids = [...ids].reverse();
    const [lanesF, lanesB] = parseLanes(t, cls, ow !== 0);
    const attr: Attr = {
      cls, rank: (RANK[cls] ?? 1) - (t.highway?.endsWith('_link') ? 0.5 : 0), link: !!t.highway?.endsWith('_link'),
      oneway: ow !== 0, lanesF, lanesB, speed: parseSpeed(t.maxspeed, cls), name: t.name, ring,
      turnF: ow === -1 ? t['turn:lanes:backward'] : ow ? t['turn:lanes'] : t['turn:lanes:forward'],
      turnB: ow ? undefined : t['turn:lanes:backward'],
    };
    // split the way at shared nodes
    let start = 0;
    for (let i = 1; i < ids.length; i++) {
      if (i < ids.length - 1 && (use.get(ids[i]) ?? 0) < 2) continue;
      const seg = ids.slice(start, i + 1);
      start = i;
      // clip to the circle
      let run: P[] = [];
      let runStart: GNode | null = null;
      const flush = (endNode: GNode) => {
        if (runStart && run.length >= 2 && runStart.key !== endNode.key) edges.push({ a: runStart.key, b: endNode.key, pts: run, attr });
        run = []; runStart = null;
      };
      for (let k = 0; k < seg.length - 1; k++) {
        const A = nodes.get(seg[k])!, B = nodes.get(seg[k + 1])!;
        const iv = segInCircle(A, B, R);
        if (!iv) continue;
        const [t0, t1] = iv;
        const pa = { x: A.x + (B.x - A.x) * t0, y: A.y + (B.y - A.y) * t0 };
        const pb = { x: A.x + (B.x - A.x) * t1, y: A.y + (B.y - A.y) * t1 };
        if (!runStart) {
          runStart = t0 > 0 ? gnode(`b${bcount++}`, pa, true) : gnode(`n${seg[k]}`, A, false);
          run = [{ x: runStart.x, y: runStart.y }];
        }
        if (t1 < 1) { run.push(pb); flush(gnode(`b${bcount++}`, pb, true)); }
        else {
          run.push({ x: B.x, y: B.y });
          if (k + 1 === seg.length - 1) flush(gnode(`n${seg[k + 1]}`, B, false));
        }
      }
    }
  }
  if (!edges.length) throw new ImportError('W tym obszarze nie ma dróg do zaimportowania.', 'empty');

  // --- 3: merge near-duplicate junction nodes (never across a real gap such as a median)
  const uf = new UnionFind();
  const ends = [...new Set(edges.flatMap((e) => [e.a, e.b]))].map((k) => gnodes.get(k)!).filter((n) => !n.boundary);
  const cell = (v: number) => Math.floor(v / MERGE_R);
  const grid = new Map<string, GNode[]>();
  for (const n of ends) {
    const k = `${cell(n.x)},${cell(n.y)}`;
    (grid.get(k) ?? grid.set(k, []).get(k)!).push(n);
  }
  for (const n of ends) {
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const m of grid.get(`${cell(n.x) + dx},${cell(n.y) + dy}`) ?? []) {
        if (m !== n && Math.hypot(m.x - n.x, m.y - n.y) <= MERGE_R) uf.union(n.key, m.key);
      }
    }
  }
  const groups = new Map<string, GNode[]>();
  for (const n of ends) (groups.get(uf.find(n.key)) ?? groups.set(uf.find(n.key), []).get(uf.find(n.key))!).push(n);
  for (const [root, g] of groups) {
    if (g.length < 2) continue;
    const r = gnodes.get(root)!;
    r.x = g.reduce((s, n) => s + n.x, 0) / g.length;
    r.y = g.reduce((s, n) => s + n.y, 0) / g.length;
  }
  for (const e of edges) {
    e.a = uf.find(e.a); e.b = uf.find(e.b);
    const A = gnodes.get(e.a)!, B = gnodes.get(e.b)!;
    e.pts[0] = { x: A.x, y: A.y };
    e.pts[e.pts.length - 1] = { x: B.x, y: B.y };
  }

  // --- 4: build the network data (bend vertices become degree-2 nodes)
  let nextId = 1;
  const netNode = new Map<string, NodeD>();
  const nodeList: NodeD[] = [];
  const mkNode = (x: number, y: number): NodeD => {
    const n: NodeD = { id: nextId++, x, y, control: 'none', main: [], rate: DEAD_END_RATE, cw: [], pedRate: 40 };
    nodeList.push(n);
    return n;
  };
  const nodeOf = (k: string) => {
    let n = netNode.get(k);
    if (!n) { const g = gnodes.get(k)!; n = mkNode(g.x, g.y); netNode.set(k, n); }
    return n;
  };
  const roads: RoadD[] = [];
  const roadAttr = new Map<number, Attr>();
  const roadFwd = new Map<number, boolean>(); // road a→b runs in the way's forward direction
  const pairRoad = new Map<string, RoadD>();
  const gatewayOf = new Map<number, string>(); // net node id → class of the road cut at the boundary
  for (const e of edges) {
    if (e.a === e.b) continue;
    let pts = douglasPeucker(e.pts, DP_TOL);
    pts = spaced(pts, e.attr.ring ? 8 : MIN_SPACING);
    const chain: NodeD[] = [nodeOf(e.a)];
    for (let i = 1; i < pts.length - 1; i++) chain.push(mkNode(pts[i].x, pts[i].y));
    chain.push(nodeOf(e.b));
    if (gnodes.get(e.a)!.boundary) gatewayOf.set(chain[0].id, e.attr.cls);
    if (gnodes.get(e.b)!.boundary) gatewayOf.set(chain[chain.length - 1].id, e.attr.cls);
    for (let i = 1; i < chain.length; i++) {
      const a = chain[i - 1], b = chain[i];
      if (Math.hypot(b.x - a.x, b.y - a.y) < 0.5) continue;
      const key = a.id < b.id ? `${a.id}-${b.id}` : `${b.id}-${a.id}`;
      const ex = pairRoad.get(key);
      if (ex) {
        // the same two nodes: opposite one-ways sharing both ends are one two-way road
        if (e.attr.oneway && ex.lanesBA === 0 && ex.a === b.id && roadAttr.get(ex.id)!.oneway) ex.lanesBA = e.attr.lanesF;
        continue;
      }
      const r: RoadD = { id: nextId++, a: a.id, b: b.id, lanesAB: e.attr.lanesF, lanesBA: e.attr.oneway ? 0 : e.attr.lanesB, speed: e.attr.speed, name: e.attr.name };
      roads.push(r);
      pairRoad.set(key, r);
      roadAttr.set(r.id, e.attr);
      roadFwd.set(r.id, true);
    }
  }

  // --- keep the largest connected piece
  const adj = new Map<number, RoadD[]>();
  for (const r of roads) for (const k of [r.a, r.b]) (adj.get(k) ?? adj.set(k, []).get(k)!).push(r);
  const comp = new Map<number, number>();
  let best = -1, bestSize = 0;
  for (const n of nodeList) {
    if (comp.has(n.id) || !adj.has(n.id)) continue;
    const id = n.id;
    let size = 0;
    const stack = [n.id];
    comp.set(n.id, id);
    while (stack.length) {
      const c = stack.pop()!;
      for (const r of adj.get(c) ?? []) {
        size++;
        const o = r.a === c ? r.b : r.a;
        if (!comp.has(o)) { comp.set(o, id); stack.push(o); }
      }
    }
    if (size > bestSize) { bestSize = size; best = id; }
  }
  let keptRoads = roads.filter((r) => comp.get(r.a) === best);
  let keptNodes = nodeList.filter((n) => comp.get(n.id) === best);

  /** Replace every group of the union-find by one node at the group's centroid; drop roads that collapse. */
  const applyMerge = (muf: UnionFind) => {
    const members = new Map<string, NodeD[]>();
    for (const n of keptNodes) { const k = muf.find(String(n.id)); (members.get(k) ?? members.set(k, []).get(k)!).push(n); }
    const keep = new Set<number>();
    for (const [k, g] of members) {
      const root = g.find((n) => String(n.id) === k)!;
      root.x = g.reduce((s, n) => s + n.x, 0) / g.length;
      root.y = g.reduce((s, n) => s + n.y, 0) / g.length;
      keep.add(root.id);
      const gw = g.map((n) => gatewayOf.get(n.id)).find(Boolean);
      if (gw) gatewayOf.set(root.id, gw);
    }
    const pairs = new Map<string, RoadD>();
    const next: RoadD[] = [];
    for (const r of keptRoads) {
      r.a = Number(muf.find(String(r.a)));
      r.b = Number(muf.find(String(r.b)));
      if (r.a === r.b) continue;
      const key = r.a < r.b ? `${r.a}-${r.b}` : `${r.b}-${r.a}`;
      const ex = pairs.get(key);
      if (ex) {
        if (ex.lanesBA === 0 && r.lanesBA === 0 && ex.a === r.b) ex.lanesBA = r.lanesAB;
        continue;
      }
      pairs.set(key, r);
      next.push(r);
    }
    keptRoads = next;
    keptNodes = keptNodes.filter((n) => keep.has(n.id));
  };

  // --- 3a: a roundabout too small to hold cars on its ring (mini-roundabout) becomes one junction
  {
    const pos = new Map(keptNodes.map((n) => [n.id, n]));
    const ringUf = new UnionFind();
    const ring = keptRoads.filter((r) => roadAttr.get(r.id)!.ring);
    for (const r of ring) ringUf.union(String(r.a), String(r.b));
    const groups = new Map<string, number[]>();
    for (const r of ring) for (const k of [r.a, r.b]) {
      const g = ringUf.find(String(k));
      const arr = groups.get(g) ?? groups.set(g, []).get(g)!;
      if (!arr.includes(k)) arr.push(k);
    }
    const muf = new UnionFind();
    let any = false;
    for (const ids of groups.values()) {
      const pts = ids.map((i) => pos.get(i)!);
      const cx = pts.reduce((a, q) => a + q.x, 0) / pts.length, cy = pts.reduce((a, q) => a + q.y, 0) / pts.length;
      const rad = pts.reduce((a, q) => a + Math.hypot(q.x - cx, q.y - cy), 0) / pts.length;
      if (rad >= MIN_RING_RADIUS) continue;
      for (const i of ids) muf.union(String(ids[0]), String(i));
      any = true;
    }
    if (any) applyMerge(muf);
  }

  // --- 3b: a link between two junctions too short to hold a car (a narrow median) makes them one junction
  for (let pass = 0; pass < 6; pass++) {
    const tmp = new Network();
    tmp.load({ nodes: keptNodes, roads: keptRoads, crosswalks: [], nextId });
    const muf = new UnionFind();
    let merges = 0;
    for (const r of tmp.rn.values()) {
      if (r.A.degree < 3 || r.B.degree < 3 || r.len - r.trimA - r.trimB >= MIN_LINK_LANE) continue;
      muf.union(String(r.d.a), String(r.d.b));
      merges++;
    }
    if (!merges) break;
    applyMerge(muf);
  }
  const byId = new Map(keptNodes.map((n) => [n.id, n]));
  const nodeRoads = new Map<number, RoadD[]>();
  for (const r of keptRoads) for (const k of [r.a, r.b]) (nodeRoads.get(k) ?? nodeRoads.set(k, []).get(k)!).push(r);
  const degree = (id: number) => nodeRoads.get(id)?.length ?? 0;
  const junctions = keptNodes.filter((n) => degree(n.id) >= 3);
  const nearestJunction = (q: P, maxD: number): NodeD | undefined => {
    let bj: NodeD | undefined, bd = maxD;
    for (const j of junctions) { const d = Math.hypot(j.x - q.x, j.y - q.y); if (d < bd) { bd = d; bj = j; } }
    return bj;
  };
  const roadLen = (r: RoadD) => { const A = byId.get(r.a)!, B = byId.get(r.b)!; return Math.hypot(B.x - A.x, B.y - A.y); };
  const nearestRoad = (q: P, maxD: number) => {
    let br: RoadD | undefined, bd = maxD, bt = 0;
    for (const r of keptRoads) {
      const pr = projectOnSeg(q, byId.get(r.a)!, byId.get(r.b)!);
      if (pr.d < bd) { bd = pr.d; br = r; bt = pr.t; }
    }
    return br ? { road: br, s: bt * roadLen(br) } : undefined;
  };
  const osmTagged = [...nodes.values()].filter((n) => n.tags && Math.hypot(n.x, n.y) <= R + 10);

  // --- 5a: gateways and demand
  for (const n of keptNodes) {
    if (degree(n.id) !== 1) continue;
    const cls = gatewayOf.get(n.id);
    const r = nodeRoads.get(n.id)![0];
    const lanes = Math.max(r.lanesAB, r.lanesBA);
    n.rate = cls ? Math.round(((GATEWAY_RATE[cls] ?? 100) * (1 + 0.25 * (lanes - 1))) / 10) * 10 : DEAD_END_RATE;
  }

  // --- 5b: signals
  const signalNodes = osmTagged.filter((n) => n.tags!.highway === 'traffic_signals');
  const lit = new Set<NodeD>();
  const midBlockSignals: P[] = [];
  for (const s of signalNodes) {
    const j = nearestJunction(s, SIGNAL_R);
    if (j) lit.add(j);
    else midBlockSignals.push(s);
  }
  for (const j of lit) j.control = 'lights';

  // --- 5c: roundabouts — ring nodes give way on entry, ring has priority; islands for rendering
  const islands: Island[] = [];
  const ringRoads = keptRoads.filter((r) => roadAttr.get(r.id)!.ring);
  if (ringRoads.length) {
    const ringUf = new UnionFind();
    for (const r of ringRoads) ringUf.union(String(r.a), String(r.b));
    const rings = new Map<string, Set<number>>();
    for (const r of ringRoads) for (const k of [r.a, r.b]) {
      const root = ringUf.find(String(k));
      (rings.get(root) ?? rings.set(root, new Set()).get(root)!).add(k);
    }
    for (const ids of rings.values()) {
      const pts = [...ids].map((i) => byId.get(i)!);
      const cx = pts.reduce((s, q) => s + q.x, 0) / pts.length, cy = pts.reduce((s, q) => s + q.y, 0) / pts.length;
      const rads = pts.map((q) => Math.hypot(q.x - cx, q.y - cy));
      const rad = rads.reduce((s, v) => s + v, 0) / rads.length;
      const spread = Math.max(...rads.map((v) => Math.abs(v - rad)));
      if (pts.length >= 4 && rad >= 8 && spread < rad * 0.3) {
        const lanes = Math.max(...ringRoads.filter((r) => ids.has(r.a)).map((r) => r.lanesAB));
        islands.push({ x: cx, y: cy, r: rad, hw: (lanes * LANE_W) / 2 });
      }
      for (const id of ids) {
        if (degree(id) < 3) continue;
        const n = byId.get(id)!;
        if (n.control === 'lights') continue;
        n.control = 'priority';
        n.main = nodeRoads.get(id)!.filter((r) => roadAttr.get(r.id)!.ring).map((r) => r.id);
      }
    }
  }

  // --- 5d: stop / give-way signs and road hierarchy
  const minorRoads = new Map<number, Set<number>>(); // junction id → incoming road ids with a sign
  const stopCount = new Map<number, number>();
  for (const s of osmTagged) {
    const hw = s.tags!.highway;
    if (hw !== 'stop' && hw !== 'give_way') continue;
    const j = nearestJunction(s, SIGN_R);
    if (!j) continue;
    let br: RoadD | undefined, bd = 8;
    for (const r of nodeRoads.get(j.id)!) {
      const d = projectOnSeg(s, byId.get(r.a)!, byId.get(r.b)!).d;
      if (d < bd) { bd = d; br = r; }
    }
    if (!br) continue;
    (minorRoads.get(j.id) ?? minorRoads.set(j.id, new Set()).get(j.id)!).add(br.id);
    if (hw === 'stop') stopCount.set(j.id, (stopCount.get(j.id) ?? 0) + 1);
  }
  const dirOut = (j: NodeD, r: RoadD) => {
    const o = byId.get(r.a === j.id ? r.b : r.a)!;
    const l = Math.hypot(o.x - j.x, o.y - j.y) || 1;
    return { x: (o.x - j.x) / l, y: (o.y - j.y) / l };
  };
  const bestPair = (j: NodeD, cand: RoadD[]): number[] => {
    let bp: number[] = [], bs = -Infinity;
    for (let i = 0; i < cand.length; i++) for (let k = i + 1; k < cand.length; k++) {
      const a = cand[i], b = cand[k];
      const ua = dirOut(j, a), ub = dirOut(j, b);
      const score = (roadAttr.get(a.id)!.rank + roadAttr.get(b.id)!.rank) * 10 - (ua.x * ub.x + ua.y * ub.y) * 8;
      if (score > bs) { bs = score; bp = [a.id, b.id]; }
    }
    return bp;
  };
  for (const j of junctions) {
    if (j.control !== 'none') continue;
    const rs = nodeRoads.get(j.id)!;
    const minor = minorRoads.get(j.id);
    if (minor && (stopCount.get(j.id) ?? 0) >= rs.length && rs.length >= 3) { j.control = 'allstop'; continue; }
    if (minor && minor.size) {
      const cand = rs.filter((r) => !minor.has(r.id));
      if (cand.length >= 2) { j.control = 'priority'; j.main = bestPair(j, cand); continue; }
    }
    const pair = bestPair(j, rs);
    const others = rs.filter((r) => !pair.includes(r.id));
    const minMain = Math.min(...pair.map((id) => roadAttr.get(id)!.rank));
    const maxOther = Math.max(...others.map((r) => roadAttr.get(r.id)!.rank));
    if (minMain > maxOther) { j.control = 'priority'; j.main = pair; }
  }

  // --- 5e: turn lanes at the end of each road that reaches a junction
  for (const r of keptRoads) {
    const a = roadAttr.get(r.id)!;
    const set = (nodeId: number, v: string | undefined, n: number) => {
      if (degree(nodeId) < 3) return;
      const m = turnMode(v, n);
      if (!m) return;
      const nd = byId.get(nodeId)!;
      nd.turnLanes = { ...(nd.turnLanes ?? {}), [r.id]: m };
    };
    if (roadFwd.get(r.id)) { set(r.b, a.turnF, r.lanesAB); set(r.a, a.turnB, r.lanesBA); }
  }

  // --- 6: crosswalks
  const crosswalks: CrosswalkD[] = [];
  const cwSeen: { road: number; s: number }[] = [];
  const crossingNodes = osmTagged.filter((n) => n.tags!.highway === 'crossing' && !['unmarked', 'no', 'informal'].includes(n.tags!.crossing ?? ''));
  for (const c of [...crossingNodes, ...midBlockSignals.map((q) => ({ ...q, tags: { crossing: 'traffic_signals' } as Record<string, string> }))]) {
    const hit = nearestRoad(c, 6);
    if (!hit) continue;
    const r = hit.road, L = roadLen(r);
    const ja = degree(r.a) >= 3 && hit.s < CROSSING_NODE_R ? byId.get(r.a) : undefined;
    const jb = degree(r.b) >= 3 && L - hit.s < CROSSING_NODE_R ? byId.get(r.b) : undefined;
    const j = ja && jb ? (hit.s < L - hit.s ? ja : jb) : ja ?? jb;
    if (j) {
      if (!j.cw.includes(r.id)) j.cw.push(r.id);
      continue;
    }
    if (cwSeen.some((x) => x.road === r.id && Math.abs(x.s - hit.s) < 15)) continue;
    cwSeen.push({ road: r.id, s: hit.s });
    const signal = c.tags?.crossing === 'traffic_signals';
    crosswalks.push({ id: nextId++, road: r.id, pos: hit.s, kind: signal ? 'signal' : 'zebra', pedRate: 50, minGreen: 25 });
  }

  const data: NetData = { nodes: keptNodes, roads: keptRoads, crosswalks, nextId, islands, geo: { lat: p.lat, lon: p.lon } };

  // --- 5f: signal programs with a consistent phase order across the nodes of one junction
  const net = new Network();
  net.load(data);
  const litRT = [...net.nn.values()].filter((n) => n.d.control === 'lights');
  const cuf = new UnionFind();
  for (const a of litRT) for (const b of litRT) {
    if (a !== b && Math.hypot(a.pos.x - b.pos.x, a.pos.y - b.pos.y) <= SIGNAL_CLUSTER_R) cuf.union(String(a.d.id), String(b.d.id));
  }
  const clusters = new Map<string, typeof litRT>();
  for (const n of litRT) { const k = cuf.find(String(n.d.id)); (clusters.get(k) ?? clusters.set(k, []).get(k)!).push(n); }
  for (const cl of clusters.values()) {
    let axis = { x: 1, y: 0 }, br = -1;
    for (const n of cl) for (const e of n.ends) {
      const rk = roadAttr.get(e.road.d.id)?.rank ?? 0;
      if (rk > br) { br = rk; axis = e.road.dir; }
    }
    for (const n of cl) n.d.program = genProgram(n, '2', axis);
  }
  const out = net.toData();

  const deg2 = new Map<number, number>();
  for (const r of out.roads) for (const k of [r.a, r.b]) deg2.set(k, (deg2.get(k) ?? 0) + 1);
  return {
    data: out,
    stats: {
      ways: ways.length,
      roads: out.roads.length,
      junctions: out.nodes.filter((n) => (deg2.get(n.id) ?? 0) >= 3).length,
      signals: out.nodes.filter((n) => n.control === 'lights').length,
      roundabouts: islands.length,
      crosswalks: out.crosswalks.length + out.nodes.reduce((s, n) => s + n.cw.length, 0),
      gateways: out.nodes.filter((n) => deg2.get(n.id) === 1).length,
    },
  };
}
