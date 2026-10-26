// Dynamic route choice: per-destination cost-to-go tables (reverse Dijkstra) over directed roads,
// using live travel-time estimates, so drivers react to congestion and signal timing.
import type { Network, DirRoad, NodeRT } from './network';

class Heap {
  k: number[] = []; v: number[] = [];
  push(key: number, val: number) {
    const k = this.k, v = this.v;
    k.push(key); v.push(val);
    let i = k.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= k[i]) break;
      [k[p], k[i]] = [k[i], k[p]]; [v[p], v[i]] = [v[i], v[p]];
      i = p;
    }
  }
  pop(): number {
    const k = this.k, v = this.v;
    const top = v[0];
    const lk = k.pop()!, lv = v.pop()!;
    if (k.length) {
      k[0] = lk; v[0] = lv;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < k.length && k[l] < k[m]) m = l;
        if (r < k.length && k[r] < k[m]) m = r;
        if (m === i) break;
        [k[m], k[i]] = [k[i], k[m]]; [v[m], v[i]] = [v[i], v[m]];
        i = m;
      }
    }
    return top;
  }
  topKey() { return this.k[0]; }
  get size() { return this.k.length; }
}

export class Router {
  costs = new Map<number, Float64Array>();
  version = -1;
  constructor(public net: Network) {}

  travel(dr: DirRoad): number {
    return dr.length / Math.max(dr.ema, 1.2) + 1;
  }

  turnPen(din: DirRoad, dout: DirRoad): number {
    const node = din.to;
    const mv = node.moves.get(`${din.road.d.id}>${dout.road.d.id}`);
    let p = 0;
    if (mv) p += mv.turn === 'L' ? 3 : mv.turn === 'R' ? 1.5 : 0;
    const c = node.d.control;
    if (node.signal && mv) {
      const cyc = node.signal.cycleLength();
      const red = cyc * (1 - node.signal.greenShare(mv.key));
      p += (red * red) / (2 * Math.max(cyc, 1));
    } else if (c === 'allstop') p += 5;
    else if (c === 'priority' && !node.d.main.includes(din.road.d.id)) p += 4;
    else if (node.gated) p += 2;
    return p;
  }

  recompute() {
    const net = this.net;
    const n = net.drs.length;
    this.costs.clear();
    this.version = net.version;
    for (const g of net.gateways) {
      const cost = new Float64Array(n).fill(Infinity);
      const heap = new Heap();
      for (const dr of g.incoming) {
        cost[dr.idx] = this.travel(dr);
        heap.push(cost[dr.idx], dr.idx);
      }
      const done = new Uint8Array(n);
      while (heap.size) {
        const k = heap.topKey();
        const i = heap.pop();
        if (done[i]) continue;
        done[i] = 1;
        const dr = net.drs[i];
        if (k > cost[i]) continue;
        for (const p of dr.pred) {
          if (p.to.gateway) continue;
          const c = cost[i] + this.turnPen(p, dr) + this.travel(p);
          if (c < cost[p.idx]) { cost[p.idx] = c; heap.push(c, p.idx); }
        }
      }
      this.costs.set(g.d.id, cost);
    }
  }

  costToGo(dest: NodeRT, dr: DirRoad): number {
    const c = this.costs.get(dest.d.id);
    return c ? c[dr.idx] : Infinity;
  }

  /** Best next road after `dr` towards `dest`; `salt` gives each driver a stable personal preference. */
  next(dr: DirRoad, dest: NodeRT, salt: number, fromLanes?: number[]): DirRoad | null {
    const c = this.costs.get(dest.d.id);
    if (!c || dr.to === dest) return null;
    let best: DirRoad | null = null, bc = Infinity;
    for (const s of dr.succ) {
      if (fromLanes) {
        const ls = dr.lanesTo.get(s);
        if (!ls || !ls.some((l) => fromLanes.includes(l))) continue;
      }
      const base = c[s.idx];
      if (base === Infinity) continue;
      const h = Math.sin(salt * 12.9898 + s.idx * 78.233) * 43758.5453;
      const noise = 1 + 0.18 * (h - Math.floor(h));
      const v = (this.turnPen(dr, s) + base) * noise;
      if (v < bc) { bc = v; best = s; }
    }
    return best;
  }
}
