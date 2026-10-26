// Street name labels drawn along roads (names come from OpenStreetMap imports).
// Consecutive roads with the same name are chained into one street; each street gets a label on its
// straightest stretch, repeated every ~REPEAT px. Labels are placed greedily, longest streets first, and a
// label that would collide with an already placed one is skipped. Placement is recomputed only when the
// camera or the network changes; drawing the placed labels is cheap.
import type { Camera } from './render';
import type { Network } from './network';

const FONT = '600 11.5px Inter, system-ui, sans-serif';
const TEXT_H = 15; // label box height in px, halo included
const PAD = 10; // extra px of road the label needs beyond its text width
const REPEAT = 400; // px between repeated labels of one long street
const MAX_DEV = 2; // max px the road may stray from the straight label baseline
const SAME_NAME_GAP = REPEAT / 2; // px; a label is not repeated closer than this to one of the same name
const STEP = 6; // px between candidate positions along a street
const MAX_LABELS = 60;
const MIN_Z = 0.9; // below this the streets are too thin and too many to label legibly
const MAX_BEND = 100; // degrees; a sharper turn between same-name roads ends the street (e.g. dual carriageway ends)

interface Street { name: string; xs: number[]; ys: number[]; s: number[]; len: number; x0: number; y0: number; x1: number; y1: number }
/** A placed label in screen space (CSS px): centre, unit direction, half extents. */
interface Placed { name: string; x: number; y: number; ux: number; uy: number; hw: number; hh: number }

export class Labels {
  enabled = true;
  private streets: Street[] = [];
  private streetsVersion = -1;
  private placed: Placed[] = [];
  private placedKey = '';
  private widths = new Map<string, number>();

  /** Called with the screen transform set (CSS pixels), after vehicles and signals, before editor overlays' labels. */
  draw(ctx: CanvasRenderingContext2D, cam: Camera, net: Network): void {
    if (cam.z < MIN_Z) return;
    if (this.streetsVersion !== net.version) {
      this.streets = buildStreets(net);
      this.streetsVersion = net.version;
      this.placedKey = '';
    }
    if (!this.streets.length) return;
    ctx.save();
    ctx.font = FONT;
    const key = `${net.version}|${cam.x}|${cam.y}|${cam.z}|${cam.w}|${cam.h}`;
    if (key !== this.placedKey) {
      this.placed = this.place(ctx, cam);
      this.placedKey = key;
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(28,30,36,0.9)';
    ctx.fillStyle = '#f5f3ec';
    const d = cam.dpr;
    for (const l of this.placed) {
      ctx.setTransform(d * l.ux, d * l.uy, -d * l.uy, d * l.ux, d * l.x, d * l.y);
      ctx.strokeText(l.name, 0, 0.5);
      ctx.fillText(l.name, 0, 0.5);
    }
    ctx.restore();
  }

  private width(ctx: CanvasRenderingContext2D, name: string): number {
    let w = this.widths.get(name);
    if (w === undefined) { w = ctx.measureText(name).width; this.widths.set(name, w); }
    return w;
  }

  private place(ctx: CanvasRenderingContext2D, cam: Camera): Placed[] {
    const out: Placed[] = [];
    const z = cam.z;
    const tl = cam.toWorld(0, 0), br = cam.toWorld(cam.w, cam.h);
    for (const st of this.streets) {
      if (out.length >= MAX_LABELS) break;
      const tw = this.width(ctx, st.name);
      const hwPx = (tw + PAD) / 2, hw = hwPx / z; // half label length in px / in meters
      if (st.len < 2 * hw) continue;
      if (st.x1 < tl.x - hw || st.x0 > br.x + hw || st.y1 < tl.y - hw || st.y0 > br.y + hw) continue;
      const lenPx = st.len * z;
      const bins = lenPx > REPEAT * 1.5 ? Math.round(lenPx / REPEAT) : 1;
      const B = st.len / bins;
      for (let bi = 0; bi < bins && out.length < MAX_LABELS; bi++) {
        // candidates stay in the middle of their bin so repeated labels keep their distance
        const lo = bins === 1 ? hw : Math.max(hw, bi * B + 0.2 * B);
        const hi = bins === 1 ? st.len - hw : Math.min(st.len - hw, (bi + 1) * B - 0.2 * B);
        const mid = bins === 1 ? st.len / 2 : (bi + 0.5) * B;
        const cands: { score: number; p: Placed }[] = [];
        for (let c = lo; c <= hi + 1e-9; c += STEP / z) {
          const a = pointAt(st, c - hw), b = pointAt(st, c + hw);
          const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
          if (cx < tl.x - hw || cx > br.x + hw || cy < tl.y - hw || cy > br.y + hw) continue;
          const dev = deviation(st, c - hw, c + hw, a, b) * z;
          if (dev > MAX_DEV) continue;
          let ux = b.x - a.x, uy = b.y - a.y;
          const n = Math.hypot(ux, uy) || 1;
          ux /= n; uy /= n;
          // keep the text upright; (near-)vertical text reads bottom to top
          if (Math.abs(ux) < 0.087 ? uy > 0 : ux < 0) { ux = -ux; uy = -uy; }
          const s = cam.toScreen(cx, cy);
          cands.push({ score: dev + (Math.abs(c - mid) * z) / 100, p: { name: st.name, x: s.x, y: s.y, ux, uy, hw: hwPx, hh: TEXT_H / 2 } });
        }
        cands.sort((p, q) => p.score - q.score);
        // the other carriageway of a dual street, or a label of this street just placed, is close enough
        const ok = cands.find((c) => !out.some((o) => overlaps(o, c.p)
          || (o.name === c.p.name && Math.hypot(o.x - c.p.x, o.y - c.p.y) < SAME_NAME_GAP)));
        if (ok) out.push(ok.p);
      }
    }
    return out;
  }
}

/** Chain named roads into streets: through every node where exactly two roads of one name meet. */
function buildStreets(net: Network): Street[] {
  const byNode = new Map<string, number[]>(); // `${node}|${name}` → road ids
  const named: number[] = [];
  for (const r of net.roads.values()) {
    const name = r.name?.trim();
    if (!name || !net.rn.has(r.id)) continue;
    named.push(r.id);
    for (const n of [r.a, r.b]) {
      const k = `${n}|${name}`;
      const l = byNode.get(k);
      if (l) l.push(r.id); else byNode.set(k, [r.id]);
    }
  }
  const pos = (id: number) => net.nodes.get(id)!;
  const seen = new Set<number>();
  // next road of the same street after leaving `road` through `node`, or undefined at the street's end
  const next = (road: number, node: number, name: string, prev: number): number | undefined => {
    const l = byNode.get(`${node}|${name}`)!;
    if (l.length !== 2) return undefined;
    const r = l[0] === road ? l[1] : l[0];
    if (seen.has(r)) return undefined;
    const d = net.roads.get(r)!;
    const far = d.a === node ? d.b : d.a;
    const p = pos(prev), m = pos(node), q = pos(far);
    const a1 = Math.atan2(m.y - p.y, m.x - p.x), a2 = Math.atan2(q.y - m.y, q.x - m.x);
    let turn = Math.abs(a2 - a1);
    if (turn > Math.PI) turn = 2 * Math.PI - turn;
    return turn * (180 / Math.PI) > MAX_BEND ? undefined : r;
  };
  const streets: Street[] = [];
  for (const id of named) {
    if (seen.has(id)) continue;
    const r0 = net.roads.get(id)!;
    const name = r0.name!.trim();
    seen.add(id);
    const nodes = [r0.a, r0.b];
    for (const forward of [true, false]) {
      let road = id;
      for (;;) {
        const node = forward ? nodes[nodes.length - 1] : nodes[0];
        const prev = forward ? nodes[nodes.length - 2] : nodes[1];
        const r = next(road, node, name, prev);
        if (r === undefined) break;
        seen.add(r);
        const d = net.roads.get(r)!;
        const far = d.a === node ? d.b : d.a;
        if (forward) nodes.push(far); else nodes.unshift(far);
        road = r;
      }
    }
    const xs = nodes.map((n) => pos(n).x), ys = nodes.map((n) => pos(n).y);
    const s = [0];
    for (let i = 1; i < xs.length; i++) s.push(s[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]));
    streets.push({
      name, xs, ys, s, len: s[s.length - 1],
      x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys),
    });
  }
  return streets.sort((a, b) => b.len - a.len);
}

/** Index i of the segment [i, i+1] containing arc length t. */
function segAt(st: Street, t: number): number {
  let lo = 0, hi = st.s.length - 2;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (st.s[m] <= t) lo = m; else hi = m - 1;
  }
  return lo;
}

function pointAt(st: Street, t: number): { x: number; y: number } {
  const i = segAt(st, t);
  const l = st.s[i + 1] - st.s[i];
  const k = l > 0 ? Math.min(1, Math.max(0, (t - st.s[i]) / l)) : 0;
  return { x: st.xs[i] + (st.xs[i + 1] - st.xs[i]) * k, y: st.ys[i] + (st.ys[i + 1] - st.ys[i]) * k };
}

/** Max distance (m) of the street's vertices between arc lengths t0..t1 from the chord a–b. */
function deviation(st: Street, t0: number, t1: number, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const n = Math.hypot(dx, dy);
  if (n < 1e-6) return Infinity;
  let max = 0;
  for (let i = segAt(st, t0) + 1; i < st.s.length && st.s[i] < t1; i++) {
    max = Math.max(max, Math.abs((st.xs[i] - a.x) * dy - (st.ys[i] - a.y) * dx) / n);
  }
  return max;
}

/** Separating-axis test of two oriented label boxes. */
function overlaps(p: Placed, q: Placed): boolean {
  const dx = q.x - p.x, dy = q.y - p.y;
  for (const [ax, ay] of [[p.ux, p.uy], [-p.uy, p.ux], [q.ux, q.uy], [-q.uy, q.ux]]) {
    const rp = p.hw * Math.abs(p.ux * ax + p.uy * ay) + p.hh * Math.abs(-p.uy * ax + p.ux * ay);
    const rq = q.hw * Math.abs(q.ux * ax + q.uy * ay) + q.hh * Math.abs(-q.uy * ax + q.ux * ay);
    if (Math.abs(dx * ax + dy * ay) > rp + rq) return false;
  }
  return true;
}
