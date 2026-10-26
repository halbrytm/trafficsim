// OSM → network conversion. FIRST CUT: raw topology only (split at shared nodes, clipped to the circle,
// sparse intermediate vertices, lanes/oneway/maxspeed from tags). Junction cleanup, controls, crosswalks
// and demand are being built on top of this.
import { Projection } from './geo';
import type { NetData, NodeD, RoadD } from '../network';
import { ImportParams, ImportResult, OsmData, OsmNode, OsmWay, ImportError } from './types';
import { ROAD_CLASSES } from './import';

export function convertOsm(osm: OsmData, p: ImportParams): ImportResult {
  const proj = new Projection({ lat: p.lat, lon: p.lon });
  const classes = new Set(ROAD_CLASSES[p.detail]);
  const nodes = new Map<number, OsmNode>();
  const ways: OsmWay[] = [];
  for (const e of osm.elements) {
    if (e.type === 'node') nodes.set(e.id, e);
    else {
      const hw = (e.tags?.highway ?? '').replace(/_link$/, '');
      if (classes.has(hw) && e.tags?.access !== 'private' && e.tags?.access !== 'no') ways.push(e);
    }
  }
  const use = new Map<number, number>();
  for (const w of ways) for (const id of w.nodes) use.set(id, (use.get(id) ?? 0) + 1);

  let nextId = 1;
  const netNodes = new Map<number, NodeD>();
  const roads: RoadD[] = [];
  const xy = (id: number) => { const n = nodes.get(id)!; return proj.toXY(n.lat, n.lon); };
  const inside = (id: number) => { const q = xy(id); return Math.hypot(q.x, q.y) <= p.radius; };
  const nodeFor = (key: number, x: number, y: number): NodeD => {
    let n = netNodes.get(key);
    if (!n) {
      n = { id: nextId++, x, y, control: 'none', main: [], rate: 150, cw: [], pedRate: 40 };
      netNodes.set(key, n);
    }
    return n;
  };
  let synthetic = -1;
  for (const w of ways) {
    const ids = w.nodes.filter((id) => nodes.has(id));
    const t = w.tags ?? {};
    const oneway = t.oneway === 'yes' || t.oneway === '1' || t.junction === 'roundabout' || t.highway === 'motorway' ? 1 : t.oneway === '-1' ? -1 : 0;
    const lanes = Math.max(1, Math.min(4, parseInt(t.lanes ?? '', 10) || (oneway ? 1 : 2)));
    const lAB = oneway ? lanes : Math.max(1, Math.ceil(lanes / 2));
    const lBA = oneway ? 0 : Math.max(1, Math.floor(lanes / 2));
    const speed = parseInt(t.maxspeed ?? '', 10) || 50;
    let prev: NodeD | null = null;
    let lastKept = { x: 0, y: 0 };
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!inside(id)) { prev = null; continue; }
      const q = xy(id);
      const split = i === 0 || i === ids.length - 1 || (use.get(id) ?? 0) > 1 || (i > 0 && !inside(ids[i - 1])) || (i < ids.length - 1 && !inside(ids[i + 1]));
      if (!split && prev && Math.hypot(q.x - lastKept.x, q.y - lastKept.y) < 15) continue;
      const n = nodeFor(split ? id : synthetic--, q.x, q.y);
      if (prev && prev !== n) {
        const [a, b] = oneway === -1 ? [n, prev] : [prev, n];
        roads.push({ id: nextId++, a: a.id, b: b.id, lanesAB: lAB, lanesBA: lBA, speed, name: t.name });
      }
      prev = n;
      lastKept = q;
    }
  }
  if (!roads.length) throw new ImportError('W tym obszarze nie ma dróg do zaimportowania.', 'empty');
  const used = new Set(roads.flatMap((r) => [r.a, r.b]));
  const nodeList = [...netNodes.values()].filter((n) => used.has(n.id));
  const deg = new Map<number, number>();
  for (const r of roads) { deg.set(r.a, (deg.get(r.a) ?? 0) + 1); deg.set(r.b, (deg.get(r.b) ?? 0) + 1); }
  const data: NetData = { nodes: nodeList, roads, crosswalks: [], nextId, geo: { lat: p.lat, lon: p.lon } };
  return {
    data,
    stats: {
      ways: ways.length, roads: roads.length,
      junctions: nodeList.filter((n) => (deg.get(n.id) ?? 0) >= 3).length,
      signals: 0, roundabouts: 0, crosswalks: 0,
      gateways: nodeList.filter((n) => deg.get(n.id) === 1).length,
    },
  };
}
