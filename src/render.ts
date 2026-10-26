// Top-down orthographic renderer (Canvas 2D). World units are meters.
import { Vec, Pose, add, mul, sub, angleLerp } from './geom';
import { Network, Lane, Conn, NodeRT, DirRoad, LANE_W, SIDEWALK, Turn, CrosswalkRT } from './network';
import type { Sim } from './sim';
import type { Vehicle } from './vehicle';
import { Underlay } from './underlay';
import { Labels } from './labels';

export class Camera {
  x = 0; y = 0; z = 2.5; w = 800; h = 600; dpr = 1;
  toWorld(sx: number, sy: number): Vec { return { x: (sx - this.w / 2) / this.z + this.x, y: (sy - this.h / 2) / this.z + this.y }; }
  toScreen(wx: number, wy: number): Vec { return { x: (wx - this.x) * this.z + this.w / 2, y: (wy - this.y) * this.z + this.h / 2 }; }
}

export interface Hover { kind: 'node' | 'road' | 'cw' | 'veh'; id: number | string }
export interface Overlay {
  heat: boolean;
  tool: string;
  selNode?: number;
  selRoad?: number;
  selCw?: string;
  selVeh?: Vehicle;
  hoverPhase?: number;
  hover?: Hover;
  preview?: { a: Vec; b: Vec; lanesAB: number; lanesBA: number };
  snapPt?: Vec;
}

const C = {
  ground: '#e6e1d2',
  grid: 'rgba(70,60,40,0.07)',
  grid2: 'rgba(70,60,40,0.13)',
  sidewalk: '#cfc9b8',
  curb: '#b7b09d',
  asphalt: '#454950',
  mark: '#f4f2ea',
  sel: '#f5b301',
  hover: 'rgba(245,179,1,0.55)',
};
/** Extra CSS pixels cached around the viewport on each side, so small pans need no redraw. */
const CACHE_MARGIN = 192;
const PED_COLORS = ['#2d3a4f', '#7b3b3b', '#3f5f4a', '#5a4a7a', '#8a6a2a', '#2f2f2f', '#6d6f75', '#a04f2f'];

export class Renderer {
  P: Pose = { x: 0, y: 0, a: 0 };
  underlay = new Underlay();
  labels = new Labels();
  constructor(public ctx: CanvasRenderingContext2D, public cam: Camera, public net: Network, public sim: Sim) {}

  private view = { x0: 0, y0: 0, x1: 0, y1: 0 };
  private visible(p: Vec, r: number) {
    const v = this.view;
    return p.x > v.x0 - r && p.x < v.x1 + r && p.y > v.y0 - r && p.y < v.y1 + r;
  }

  draw(alpha: number, ov: Overlay) {
    const { ctx, cam } = this;
    const dpr = cam.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = C.ground;
    ctx.fillRect(0, 0, cam.w * dpr, cam.h * dpr);
    ctx.setTransform(cam.z * dpr, 0, 0, cam.z * dpr, (cam.w / 2 - cam.x * cam.z) * dpr, (cam.h / 2 - cam.y * cam.z) * dpr);
    const tl = cam.toWorld(0, 0), br = cam.toWorld(cam.w, cam.h);
    this.view = { x0: tl.x, y0: tl.y, x1: br.x, y1: br.y };

    if (this.underlay.active(this.net)) this.underlay.drawWorld(ctx, cam, this.net);
    else this.drawGrid();
    this.drawStatic();
    if (ov.heat) this.drawHeat();
    this.drawCrosswalkSignals();
    this.drawSelectionUnder(ov);
    this.drawPeds();
    this.drawVehicles(alpha, ov);
    this.drawSignals();
    this.drawEditor(ov);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.labels.enabled) this.labels.draw(ctx, cam, this.net);
    this.drawLabels(ov);
    if (this.underlay.active(this.net)) this.underlay.drawScreen(ctx, cam, this.net);
  }

  // ---------------------------------------------------------------- static layer cache
  // Kerbs, asphalt, islands, markings, crosswalk stripes, stop lines and signs depend only on the network
  // and the zoom, so they are drawn into an offscreen canvas (with a margin around the viewport) and
  // blitted each frame. The cache shares the screen's sub-pixel phase, so an unmoved view is blitted at an
  // integer offset and looks the same as drawing directly.
  private cache: { cv: HTMLCanvasElement; key: string; x0: number; y0: number } | null = null;
  private lastKey = '';

  /** Draw the static layer, from the cache when possible. Called with the world transform set. */
  private drawStatic() {
    const { ctx, cam, net } = this;
    const dpr = cam.dpr, k = cam.z * dpr;
    const W = ctx.canvas.width, H = ctx.canvas.height;
    // device-pixel position of the screen's top-left corner on a grid anchored at the world origin
    const ox = cam.x * k - (cam.w / 2) * dpr, oy = cam.y * k - (cam.h / 2) * dpr;
    const key = `${net.version}|${cam.z}|${dpr}|${W}|${H}`;
    const steady = key === this.lastKey;
    this.lastKey = key;
    let c = this.cache;
    const fits = (c: { x0: number; y0: number; cv: HTMLCanvasElement }) => {
      const dx = Math.round(c.x0 - ox), dy = Math.round(c.y0 - oy);
      return dx <= 0 && dy <= 0 && dx + c.cv.width >= W && dy + c.cv.height >= H;
    };
    if (!c || c.key !== key || !fits(c)) {
      // while the key changes every frame (zooming, dragging a node) a cache would be thrown away at once
      if (!steady) { this.drawStaticDirect(); return; }
      const m = Math.round(CACHE_MARGIN * dpr);
      const cv = c?.cv ?? document.createElement('canvas');
      if (cv.width !== W + 2 * m) cv.width = W + 2 * m;
      if (cv.height !== H + 2 * m) cv.height = H + 2 * m;
      c = this.cache = { cv, key, x0: ox - m, y0: oy - m };
      const cctx = cv.getContext('2d')!;
      cctx.setTransform(1, 0, 0, 1, 0, 0);
      cctx.clearRect(0, 0, cv.width, cv.height);
      cctx.setTransform(k, 0, 0, k, -c.x0, -c.y0);
      const view = this.view;
      this.view = { x0: c.x0 / k, y0: c.y0 / k, x1: (c.x0 + cv.width) / k, y1: (c.y0 + cv.height) / k };
      this.ctx = cctx;
      try { this.drawStaticDirect(); } finally { this.ctx = ctx; this.view = view; }
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(c.cv, Math.round(c.x0 - ox), Math.round(c.y0 - oy));
    ctx.restore();
    // the per-frame layers after this one inherit these from the static drawing
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
  }

  private drawStaticDirect() {
    this.ctx.lineCap = 'butt';
    this.drawRoadBase();
    this.drawMarkings();
    this.drawCrosswalks();
    this.drawControls();
  }

  // ---------------------------------------------------------------- background
  private drawGrid() {
    const { ctx, cam } = this;
    const v = this.view;
    const step = cam.z < 0.8 ? 100 : cam.z < 2 ? 50 : 10;
    ctx.lineWidth = 1 / cam.z;
    ctx.strokeStyle = C.grid;
    ctx.beginPath();
    for (let x = Math.floor(v.x0 / step) * step; x < v.x1; x += step) { ctx.moveTo(x, v.y0); ctx.lineTo(x, v.y1); }
    for (let y = Math.floor(v.y0 / step) * step; y < v.y1; y += step) { ctx.moveTo(v.x0, y); ctx.lineTo(v.x1, y); }
    ctx.stroke();
    if (step === 10) {
      ctx.strokeStyle = C.grid2;
      ctx.beginPath();
      for (let x = Math.floor(v.x0 / 50) * 50; x < v.x1; x += 50) { ctx.moveTo(x, v.y0); ctx.lineTo(x, v.y1); }
      for (let y = Math.floor(v.y0 / 50) * 50; y < v.y1; y += 50) { ctx.moveTo(v.x0, y); ctx.lineTo(v.x1, y); }
      ctx.stroke();
    }
  }

  private roadQuad(r: { A: NodeRT; dir: Vec; nrm: Vec; len: number; trimA: number; trimB: number; hwR: number; hwL: number }, extra: number, from?: number, to?: number): Vec[] {
    const s0 = from ?? r.trimA, s1 = to ?? r.len - r.trimB;
    const p0 = add(r.A.pos, mul(r.dir, s0)), p1 = add(r.A.pos, mul(r.dir, s1));
    const R = r.hwR + extra, L = r.hwL + extra;
    return [add(p0, mul(r.nrm, R)), add(p1, mul(r.nrm, R)), sub(p1, mul(r.nrm, L)), sub(p0, mul(r.nrm, L))];
  }

  private poly(pts: Vec[]) {
    const ctx = this.ctx;
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
  }

  private drawRoadBase() {
    const { ctx, net } = this;
    // kerb + sidewalk
    for (const [color, extra] of [[C.curb, SIDEWALK + 0.35], [C.sidewalk, SIDEWALK]] as const) {
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (const r of net.rn.values()) {
        if (!this.visible(r.A.pos, r.len + 40) && !this.visible(r.B.pos, r.len + 40)) continue;
        this.poly(this.roadQuad(r, extra));
      }
      ctx.fill();
      for (const n of net.nn.values()) {
        if (n.poly.length < 3 || !this.visible(n.pos, 60)) continue;
        ctx.lineWidth = extra * 2;
        ctx.beginPath();
        this.poly(n.poly);
        ctx.fill();
        ctx.stroke();
      }
      for (const i of net.islands) {
        ctx.lineWidth = (i.hw + extra) * 2 + 1;
        ctx.beginPath(); ctx.arc(i.x, i.y, i.r, 0, Math.PI * 2); ctx.stroke();
      }
    }
    // asphalt
    ctx.fillStyle = C.asphalt;
    ctx.beginPath();
    for (const r of net.rn.values()) this.poly(this.roadQuad(r, 0));
    for (const n of net.nn.values()) if (n.poly.length >= 3) this.poly(n.poly);
    ctx.fill();
    // rounded junction corners
    ctx.strokeStyle = C.asphalt;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    for (const n of net.nn.values()) if (n.poly.length >= 3) this.poly(n.poly);
    ctx.stroke();
    // roundabouts: circular carriageway + central island
    for (const i of net.islands) {
      ctx.strokeStyle = C.asphalt;
      ctx.lineWidth = i.hw * 2 + 1.6;
      ctx.beginPath(); ctx.arc(i.x, i.y, i.r, 0, Math.PI * 2); ctx.stroke();
      const ri = i.r - i.hw - 0.8;
      ctx.fillStyle = C.curb;
      ctx.beginPath(); ctx.arc(i.x, i.y, ri, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#a9bf8c';
      ctx.beginPath(); ctx.arc(i.x, i.y, ri - 0.4, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#9bb47e';
      ctx.beginPath(); ctx.arc(i.x, i.y, ri * 0.55, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(244,242,234,0.7)';
      ctx.lineWidth = 0.15;
      ctx.beginPath(); ctx.arc(i.x, i.y, i.r + i.hw - 0.35, 0, Math.PI * 2); ctx.stroke();
    }
  }

  private drawHeat() {
    const { ctx, net } = this;
    ctx.globalAlpha = 0.6;
    for (const dr of net.drs) {
      const ratio = Math.max(0, Math.min(1, dr.ema / dr.speed));
      ctx.fillStyle = heatColor(ratio);
      const l0 = dr.lanes[0], ln = dr.lanes[dr.lanes.length - 1];
      const a = add(l0.start, mul(l0.normal, -LANE_W / 2 + 0.2)), b = add(l0.end, mul(l0.normal, -LANE_W / 2 + 0.2));
      const c = add(ln.end, mul(ln.normal, LANE_W / 2 - 0.2)), d = add(ln.start, mul(ln.normal, LANE_W / 2 - 0.2));
      ctx.beginPath();
      this.poly([a, b, c, d]);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // ---------------------------------------------------------------- markings
  private line(a: Vec, b: Vec) { this.ctx.moveTo(a.x, a.y); this.ctx.lineTo(b.x, b.y); }

  private drawMarkings() {
    const { ctx, net, cam } = this;
    if (cam.z < 0.6) return;
    ctx.strokeStyle = C.mark;
    ctx.lineCap = 'butt';
    const solid: [Vec, Vec][] = [], dashed: [Vec, Vec][] = [], edges: [Vec, Vec][] = [];
    for (const r of net.rn.values()) {
      if (!this.visible(r.A.pos, r.len) && !this.visible(r.B.pos, r.len)) continue;
      const s0 = r.trimA, s1 = r.len - r.trimB;
      if (s1 - s0 < 1) continue;
      const P = (s: number, off: number) => add(r.A.pos, add(mul(r.dir, s), mul(r.nrm, off)));
      edges.push([P(s0, r.hwR - 0.35), P(s1, r.hwR - 0.35)]);
      edges.push([P(s0, -r.hwL + 0.35), P(s1, -r.hwL + 0.35)]);
      if (!r.oneWay) {
        const big = r.d.lanesAB + r.d.lanesBA >= 3;
        if (big) {
          solid.push([P(s0, 0.18), P(s1, 0.18)]);
          solid.push([P(s0, -0.18), P(s1, -0.18)]);
        } else {
          const gA = r.A.gated ? 18 : 0, gB = r.B.gated ? 18 : 0;
          if (s1 - s0 > gA + gB + 4) {
            dashed.push([P(s0 + gA, 0), P(s1 - gB, 0)]);
            if (gA) solid.push([P(s0, 0), P(s0 + gA, 0)]);
            if (gB) solid.push([P(s1 - gB, 0), P(s1, 0)]);
          } else solid.push([P(s0, 0), P(s1, 0)]);
        }
      }
      for (const dr of r.drs) {
        if (!dr) continue;
        for (let i = 1; i < dr.lanes.length; i++) {
          const a = dr.lanes[i - 1], b = dr.lanes[i];
          const off = (a.offset + b.offset) / 2;
          const at = (s: number) => add(a.start, add(mul(a.heading, s), mul(a.normal, off - a.offset)));
          const g = dr.to.gated ? Math.min(20, a.length * 0.4) : 0;
          dashed.push([at(0), at(a.length - g)]);
          if (g) solid.push([at(a.length - g), at(a.stopS)]);
        }
      }
    }
    ctx.lineWidth = 0.15;
    ctx.globalAlpha = 0.75;
    ctx.beginPath();
    for (const [a, b] of edges) this.line(a, b);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 0.16;
    ctx.beginPath();
    for (const [a, b] of solid) this.line(a, b);
    ctx.stroke();
    ctx.setLineDash([3, 4.5]);
    ctx.beginPath();
    for (const [a, b] of dashed) this.line(a, b);
    ctx.stroke();
    ctx.setLineDash([]);

    // painted turn arrows
    if (cam.z > 1.6) {
      ctx.fillStyle = 'rgba(244,242,234,0.85)';
      ctx.strokeStyle = 'rgba(244,242,234,0.85)';
      for (const lane of net.lanes) {
        if (!lane.dr.to.gated || lane.length < 30 || !this.visible(lane.end, 30)) continue;
        const turns = new Set<Turn>(lane.conns.map((c) => c.turn));
        const p = add(lane.start, mul(lane.heading, lane.stopS - 12));
        this.drawTurnGlyph(p, Math.atan2(lane.heading.y, lane.heading.x), turns, 1, false);
      }
    }
  }

  private drawTurnGlyph(p: Vec, ang: number, turns: Set<Turn>, k: number, filledHead: boolean) {
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(ang);
    ctx.scale(k, k);
    ctx.lineWidth = 0.32;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(-2.4, 0);
    ctx.lineTo(turns.has('S') ? 0.9 : -0.2, 0);
    if (turns.has('L')) { ctx.moveTo(-0.6, 0); ctx.quadraticCurveTo(0.2, 0, 0.2, -0.9); }
    if (turns.has('R')) { ctx.moveTo(-0.6, 0); ctx.quadraticCurveTo(0.2, 0, 0.2, 0.9); }
    ctx.stroke();
    ctx.beginPath();
    if (turns.has('S')) { ctx.moveTo(1.8, 0); ctx.lineTo(0.8, -0.55); ctx.lineTo(0.8, 0.55); ctx.closePath(); }
    if (turns.has('L')) { ctx.moveTo(0.2, -1.8); ctx.lineTo(-0.35, -0.8); ctx.lineTo(0.75, -0.8); ctx.closePath(); }
    if (turns.has('R')) { ctx.moveTo(0.2, 1.8); ctx.lineTo(-0.35, 0.8); ctx.lineTo(0.75, 0.8); ctx.closePath(); }
    ctx.fill();
    ctx.restore();
    void filledHead;
  }

  private drawCrosswalks() {
    const { ctx, net } = this;
    ctx.fillStyle = C.mark;
    ctx.beginPath();
    for (const cw of net.crosswalks) {
      if (!this.visible(cw.center, 30)) continue;
      for (let u = cw.uMin + 1.3; u < cw.uMax - 1.3; u += 1.0) {
        this.poly([cw.worldPos(u, -2), cw.worldPos(u + 0.5, -2), cw.worldPos(u + 0.5, 2), cw.worldPos(u, 2)]);
      }
    }
    ctx.fill();
    // stop lines of signalised mid-block crossings
    for (const cw of net.crosswalks) {
      if (cw.kind !== 'signal' || !this.visible(cw.center, 30)) continue;
      for (const z of cw.zones) {
        const [a, b] = this.cwStopLine(z.lane, z.s0);
        ctx.strokeStyle = C.mark; ctx.lineWidth = 0.45;
        ctx.beginPath(); this.line(a, b); ctx.stroke();
      }
    }
  }

  private cwStopLine(l: Lane, s0: number): [Vec, Vec] {
    const s = s0 - 1;
    return [
      add(l.start, add(mul(l.heading, s), mul(l.normal, -LANE_W / 2 + 0.15))),
      add(l.start, add(mul(l.heading, s), mul(l.normal, LANE_W / 2 - 0.15))),
    ];
  }

  /** Per-frame part of signalised mid-block crossings: the car signal bar and pedestrian heads. */
  private drawCrosswalkSignals() {
    const { ctx, net } = this;
    for (const cw of net.crosswalks) {
      if (cw.kind !== 'signal' || !this.visible(cw.center, 30)) continue;
      const cs = cw.carSignal();
      for (const z of cw.zones) {
        const l = z.lane;
        const [a, b] = this.cwStopLine(l, z.s0);
        ctx.strokeStyle = sigColor(cs); ctx.lineWidth = 0.35;
        const a2 = add(a, mul(l.heading, -0.6)), b2 = add(b, mul(l.heading, -0.6));
        ctx.beginPath(); this.line(a2, b2); ctx.stroke();
      }
      // pedestrian heads
      const walk = cw.sig === 'W' ? '#3fd17a' : cw.sig === 'FL' ? (this.sim.time % 1 < 0.5 ? '#3fd17a' : '#333') : '#e0453a';
      for (const u of [cw.uMin + 0.4, cw.uMax - 0.4]) {
        const p = cw.worldPos(u, 2.6);
        ctx.fillStyle = '#1b1d22';
        ctx.fillRect(p.x - 0.45, p.y - 0.45, 0.9, 0.9);
        ctx.fillStyle = walk;
        ctx.beginPath(); ctx.arc(p.x, p.y, 0.3, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  private approachType(node: NodeRT, dr: DirRoad): 'signal' | 'stop' | 'yield' | 'main' | 'none' {
    if (node.signal) return 'signal';
    const c = node.d.control;
    if (c === 'allstop') return 'stop';
    if (c === 'priority') return node.d.main.includes(dr.road.d.id) ? 'main' : 'yield';
    return 'none';
  }

  private drawControls() {
    const { ctx, net, cam } = this;
    for (const node of net.nn.values()) {
      if (!node.gated || !this.visible(node.pos, 60)) continue;
      for (const dr of node.incoming) {
        const type = this.approachType(node, dr);
        const l0 = dr.lanes[0], ln = dr.lanes[dr.lanes.length - 1];
        const s = l0.stopS;
        const a = add(l0.start, add(mul(l0.heading, s), mul(l0.normal, -LANE_W / 2 + 0.2)));
        const b = add(ln.start, add(mul(ln.heading, s), mul(ln.normal, LANE_W / 2 - 0.15)));
        const h = l0.heading, n = l0.normal;
        if (type === 'signal' || type === 'stop') {
          ctx.strokeStyle = C.mark;
          ctx.lineWidth = type === 'stop' ? 0.6 : 0.45;
          ctx.beginPath(); this.line(a, b); ctx.stroke();
        } else if (type === 'yield') {
          ctx.strokeStyle = C.mark;
          ctx.lineWidth = 0.4;
          ctx.setLineDash([0.9, 0.6]);
          ctx.beginPath(); this.line(a, b); ctx.stroke();
          ctx.setLineDash([]);
          if (cam.z > 2) {
            ctx.fillStyle = C.mark;
            ctx.beginPath();
            const w = LANE_W * dr.lanes.length;
            for (let k = 0.6; k < w - 0.4; k += 1.0) {
              const p = add(a, mul(n, k));
              const tip = add(p, mul(h, -0.4));
              const base = add(p, mul(h, -1.5));
              this.poly([tip, add(base, mul(n, -0.35)), add(base, mul(n, 0.35))]);
            }
            ctx.fill();
          }
        }
        // road sign on the right kerb
        if (type !== 'none' && type !== 'signal') {
          const sp = add(ln.start, add(mul(h, s - 2.5), mul(n, LANE_W / 2 + 1.4)));
          this.drawSign(sp, type);
        }
      }
    }
  }

  private drawSignals() {
    for (const node of this.net.nn.values()) {
      if (!node.signal || !this.visible(node.pos, 60)) continue;
      for (const dr of node.incoming) this.drawSignalHeads(node, dr);
    }
  }

  private drawSign(p: Vec, type: 'stop' | 'yield' | 'main') {
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.fillStyle = 'rgba(0,0,0,0.25)';
    ctx.beginPath(); ctx.arc(0.15, 0.2, 0.75, 0, Math.PI * 2); ctx.fill();
    if (type === 'yield') {
      ctx.fillStyle = '#fff'; ctx.strokeStyle = '#c62828'; ctx.lineWidth = 0.22;
      ctx.beginPath(); ctx.moveTo(0, 0.75); ctx.lineTo(-0.8, -0.6); ctx.lineTo(0.8, -0.6); ctx.closePath(); ctx.fill(); ctx.stroke();
    } else if (type === 'main') {
      ctx.fillStyle = '#f2c230'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 0.2;
      ctx.beginPath(); ctx.moveTo(0, -0.8); ctx.lineTo(0.8, 0); ctx.lineTo(0, 0.8); ctx.lineTo(-0.8, 0); ctx.closePath(); ctx.fill(); ctx.stroke();
    } else {
      ctx.fillStyle = '#c62828'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 0.12;
      ctx.beginPath();
      for (let i = 0; i < 8; i++) { const a = Math.PI / 8 + (i * Math.PI) / 4; ctx.lineTo(Math.cos(a) * 0.75, Math.sin(a) * 0.75); }
      ctx.closePath(); ctx.fill(); ctx.stroke();
    }
    ctx.restore();
  }

  private drawSignalHeads(node: NodeRT, dr: DirRoad) {
    const { ctx, cam } = this;
    const sig = node.signal!;
    for (const lane of dr.lanes) {
      const byTurn = new Map<Turn, string>();
      for (const c of lane.conns) {
        const st = sig.stateOf(c.move);
        const prev = byTurn.get(c.turn);
        if (!prev || st === 'G') byTurn.set(c.turn, st);
      }
      const ang = Math.atan2(lane.heading.y, lane.heading.x);
      if (cam.z < 2.2) {
        const st = byTurn.get('S') ?? [...byTurn.values()][0] ?? 'R';
        const p = add(lane.start, mul(lane.heading, lane.stopS + 0.5));
        ctx.strokeStyle = sigColor(st as 'G');
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        this.line(add(p, mul(lane.normal, -LANE_W / 2 + 0.3)), add(p, mul(lane.normal, LANE_W / 2 - 0.3)));
        ctx.stroke();
        continue;
      }
      const turns = (['L', 'S', 'R'] as Turn[]).filter((t) => byTurn.has(t));
      const k = turns.length;
      const size = 1.0;
      const center = add(lane.start, mul(lane.heading, lane.stopS + 0.9));
      ctx.fillStyle = '#16181c';
      ctx.save();
      ctx.translate(center.x, center.y);
      ctx.rotate(ang);
      const wTot = k * size + 0.2;
      roundRect(ctx, -size / 2 - 0.1, -wTot / 2, size + 0.2, wTot, 0.25);
      ctx.fill();
      turns.forEach((t, i) => {
        const y = -wTot / 2 + 0.1 + size * (i + 0.5);
        const st = byTurn.get(t)!;
        const col = sigColor(st as 'G');
        ctx.fillStyle = col;
        ctx.strokeStyle = col;
        ctx.shadowColor = col;
        ctx.shadowBlur = 6;
        ctx.save();
        ctx.translate(0, y);
        ctx.lineWidth = 0.16;
        ctx.lineCap = 'round';
        ctx.beginPath();
        if (t === 'S') { ctx.moveTo(-0.32, 0); ctx.lineTo(0.15, 0); }
        else { ctx.moveTo(-0.32, 0); ctx.lineTo(-0.05, 0); ctx.lineTo(-0.05, t === 'L' ? -0.22 : 0.22); }
        ctx.stroke();
        ctx.beginPath();
        if (t === 'S') { ctx.moveTo(0.38, 0); ctx.lineTo(0.1, -0.2); ctx.lineTo(0.1, 0.2); }
        else { const sg = t === 'L' ? -1 : 1; ctx.moveTo(-0.05, sg * 0.4); ctx.lineTo(-0.25, sg * 0.15); ctx.lineTo(0.15, sg * 0.15); }
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        ctx.shadowBlur = 0;
      });
      ctx.restore();
    }
  }

  // ---------------------------------------------------------------- dynamic
  private drawSelectionUnder(ov: Overlay) {
    const { ctx, net } = this;
    const node = ov.selNode !== undefined ? net.nn.get(ov.selNode) : undefined;
    if (node && !node.gateway) {
      const sig = node.signal;
      const ph = ov.hoverPhase ?? (sig ? sig.phase : -1);
      ctx.lineCap = 'round';
      for (const c of node.conns) {
        let col: string | null = null;
        if (sig) {
          if (sig.sets[ph]?.has(c.move)) col = c.turn === 'L' ? 'rgba(80,220,140,0.85)' : 'rgba(60,200,120,0.85)';
        } else col = c.turn === 'L' ? 'rgba(255,170,60,0.7)' : c.turn === 'R' ? 'rgba(90,170,255,0.7)' : 'rgba(255,255,255,0.6)';
        if (!col) continue;
        ctx.strokeStyle = col;
        ctx.lineWidth = 0.7;
        this.strokeTrack(c);
      }
    }
    const v = ov.selVeh;
    if (v && !v.dead) {
      ctx.strokeStyle = 'rgba(37,140,255,0.7)';
      ctx.lineWidth = 1.2;
      ctx.lineCap = 'round';
      for (let i = v.pi; i < v.path.length; i++) {
        const dr = v.path[i];
        const lane = dr.lanes[Math.min(dr.lanes.length - 1, 0)];
        ctx.beginPath();
        const a = i === v.pi && v.track.isLane ? add(lane.start, mul(lane.heading, v.s)) : lane.start;
        this.line(a, lane.end);
        ctx.stroke();
      }
    }
  }

  private strokeTrack(t: Lane | Conn) {
    const ctx = this.ctx;
    const p = t.path;
    ctx.beginPath();
    ctx.moveTo(p.xs[0], p.ys[0]);
    for (let i = 1; i < p.count; i++) ctx.lineTo(p.xs[i], p.ys[i]);
    ctx.stroke();
  }

  private drawPeds() {
    const { ctx, net, cam } = this;
    if (cam.z < 1) return;
    for (const cw of net.crosswalks) {
      if (!this.visible(cw.center, 30)) continue;
      let k = 0;
      for (const p of cw.peds) {
        let u = p.u;
        if (p.state === 0) u = p.dir > 0 ? cw.uMin - 0.5 - (k % 3) * 0.5 : cw.uMax + 0.5 + (k % 3) * 0.5;
        k++;
        const pos = cw.worldPos(u, p.along);
        const col = PED_COLORS[Math.floor(p.t0 * 7) % PED_COLORS.length];
        ctx.fillStyle = 'rgba(0,0,0,0.2)';
        ctx.beginPath(); ctx.arc(pos.x + 0.1, pos.y + 0.15, 0.36, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.ellipse(pos.x, pos.y, 0.38, 0.3, Math.atan2(cw.across.y, cw.across.x) + Math.PI / 2, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#e8c9a8';
        ctx.beginPath(); ctx.arc(pos.x, pos.y, 0.17, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  private drawVehicles(alpha: number, ov: Overlay) {
    const { ctx, cam } = this;
    const simple = cam.z < 1.3;
    const blinkOn = this.sim.time % 0.8 < 0.4;
    for (const v of this.sim.vehicles) {
      const x = v.px + (v.x - v.px) * alpha, y = v.py + (v.y - v.py) * alpha;
      if (!this.visible({ x, y }, 15)) continue;
      const a = angleLerp(v.pa, v.a, alpha);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(a);
      const L = v.len, W = v.w;
      if (simple) {
        ctx.fillStyle = v.kind === 'bus' ? v.color : v.color;
        ctx.fillRect(-L / 2, -W / 2, L, W);
        ctx.restore();
        continue;
      }
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      roundRect(ctx, -L / 2 + 0.25, -W / 2 + 0.3, L, W, 0.5);
      ctx.fill();
      if (v.kind === 'truck') {
        ctx.fillStyle = v.color2;
        roundRect(ctx, -L / 2, -W / 2, L - 2.7, W, 0.2); ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.12)'; ctx.lineWidth = 0.08;
        ctx.beginPath(); for (let k = -L / 2 + 1; k < L / 2 - 3; k += 1.2) { ctx.moveTo(k, -W / 2 + 0.1); ctx.lineTo(k, W / 2 - 0.1); } ctx.stroke();
        ctx.fillStyle = v.color;
        roundRect(ctx, L / 2 - 2.4, -W / 2, 2.4, W, 0.35); ctx.fill();
        ctx.fillStyle = '#20262e';
        ctx.fillRect(L / 2 - 0.75, -W / 2 + 0.2, 0.45, W - 0.4);
      } else if (v.kind === 'bus') {
        ctx.fillStyle = v.color;
        roundRect(ctx, -L / 2, -W / 2, L, W, 0.4); ctx.fill();
        ctx.fillStyle = '#e9e5da';
        ctx.fillRect(-L / 2 + 1, -0.5, L - 2.2, 1.0);
        ctx.fillStyle = '#20262e';
        ctx.fillRect(L / 2 - 0.6, -W / 2 + 0.15, 0.4, W - 0.3);
        ctx.fillStyle = v.color2;
        ctx.fillRect(-L / 2 + 0.2, -W / 2 + 0.2, 0.3, W - 0.4);
      } else {
        ctx.fillStyle = v.color;
        roundRect(ctx, -L / 2, -W / 2, L, W, 0.55); ctx.fill();
        const roofCol = v.kind === 'van' ? 'rgba(255,255,255,0.15)' : 'rgba(0,0,0,0.13)';
        ctx.fillStyle = roofCol;
        roundRect(ctx, -L / 2 + (v.kind === 'van' ? 0.4 : 1.1), -W / 2 + 0.22, L - (v.kind === 'van' ? 1.9 : 2.6), W - 0.44, 0.35); ctx.fill();
        ctx.fillStyle = '#1e242c';
        const wf = v.kind === 'van' ? L / 2 - 1.5 : L / 2 - 1.55;
        ctx.beginPath();
        ctx.moveTo(wf, -W / 2 + 0.22); ctx.lineTo(wf + 0.7, -W / 2 + 0.12); ctx.lineTo(wf + 0.7, W / 2 - 0.12); ctx.lineTo(wf, W / 2 - 0.22); ctx.closePath(); ctx.fill();
        if (v.kind === 'car') { ctx.fillRect(-L / 2 + 0.55, -W / 2 + 0.3, 0.45, W - 0.6); }
      }
      // lights
      const braking = v.acc < -0.9 || v.v < 0.2;
      ctx.fillStyle = braking ? '#ff3b26' : '#7d1e17';
      if (braking) { ctx.shadowColor = '#ff3b26'; ctx.shadowBlur = 8; }
      ctx.fillRect(-L / 2 - 0.05, -W / 2 + 0.15, 0.22, 0.45);
      ctx.fillRect(-L / 2 - 0.05, W / 2 - 0.6, 0.22, 0.45);
      ctx.shadowBlur = 0;
      if (v.blink !== 0 && blinkOn) {
        ctx.fillStyle = '#ffb020';
        ctx.shadowColor = '#ffb020'; ctx.shadowBlur = 8;
        const yy = v.blink > 0 ? W / 2 - 0.35 : -W / 2;
        ctx.fillRect(L / 2 - 0.35, yy, 0.35, 0.35);
        ctx.fillRect(-L / 2, yy, 0.35, 0.35);
        ctx.shadowBlur = 0;
      }
      if (ov.selVeh === v) {
        ctx.strokeStyle = C.sel; ctx.lineWidth = 0.35;
        roundRect(ctx, -L / 2 - 0.5, -W / 2 - 0.5, L + 1, W + 1, 0.7); ctx.stroke();
      }
      ctx.restore();
    }
  }

  // ---------------------------------------------------------------- editor overlays
  private drawEditor(ov: Overlay) {
    const { ctx, net, cam } = this;
    const px = 1 / cam.z;
    const hv = ov.hover;
    // hovered / selected road & crosswalk
    const outlineRoad = (id: number, col: string) => {
      const r = net.rn.get(id);
      if (!r) return;
      ctx.strokeStyle = col; ctx.lineWidth = 3 * px;
      ctx.beginPath(); this.poly(this.roadQuad(r, 0.6, 0, r.len)); ctx.stroke();
    };
    if (hv?.kind === 'road') outlineRoad(hv.id as number, C.hover);
    if (ov.selRoad !== undefined) outlineRoad(ov.selRoad, C.sel);
    const outlineCw = (cw: CrosswalkRT | undefined, col: string) => {
      if (!cw) return;
      ctx.strokeStyle = col; ctx.lineWidth = 3 * px;
      ctx.beginPath(); this.poly([cw.worldPos(cw.uMin, -2.6), cw.worldPos(cw.uMax, -2.6), cw.worldPos(cw.uMax, 2.6), cw.worldPos(cw.uMin, 2.6)]); ctx.stroke();
    };
    if (hv?.kind === 'cw') outlineCw(net.crosswalks.find((c) => c.key === hv.id), C.hover);
    if (ov.selCw) outlineCw(net.crosswalks.find((c) => c.key === ov.selCw), C.sel);

    const showNodes = ov.tool !== 'crosswalk';
    if (showNodes) {
      for (const n of net.nn.values()) {
        if (!this.visible(n.pos, 20)) continue;
        const isHover = hv?.kind === 'node' && hv.id === n.d.id;
        const isSel = ov.selNode === n.d.id;
        if (n.gateway) continue;
        if (n.degree === 2 && !isHover && !isSel && ov.tool !== 'road' && ov.tool !== 'delete') continue;
        if (!isHover && !isSel && ov.tool === 'select' && cam.z < 1.5) continue;
        ctx.fillStyle = isSel ? C.sel : isHover ? '#ffd560' : 'rgba(255,255,255,0.85)';
        ctx.strokeStyle = 'rgba(20,22,28,0.7)';
        ctx.lineWidth = 1.5 * px;
        ctx.beginPath();
        ctx.arc(n.pos.x, n.pos.y, (isHover || isSel ? 6 : 4) * px, 0, Math.PI * 2);
        ctx.fill(); ctx.stroke();
      }
    }
    // gateways
    for (const g of net.gateways) {
      if (!this.visible(g.pos, 30)) continue;
      const e = g.ends[0];
      const isSel = ov.selNode === g.d.id, isHover = hv?.kind === 'node' && hv.id === g.d.id;
      const r = Math.max(2.6, 9 * px);
      ctx.fillStyle = isSel ? C.sel : isHover ? '#ffd560' : '#2a2f38';
      ctx.strokeStyle = '#f5f3ec';
      ctx.lineWidth = 2 * px;
      ctx.beginPath(); ctx.arc(g.pos.x, g.pos.y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      // arrows in/out
      ctx.save();
      ctx.translate(g.pos.x, g.pos.y);
      ctx.rotate(Math.atan2(e.u.y, e.u.x));
      ctx.fillStyle = isSel || isHover ? '#16181c' : '#f5b301';
      const k = r * 0.55;
      ctx.beginPath();
      if (g.outgoing.length) { ctx.moveTo(k, -k * 0.2 - k * 0.5); ctx.lineTo(k * 0.1, -k * 0.2 - k * 1.1); ctx.lineTo(k * 0.1, -k * 0.2 + k * 0.1); }
      if (g.incoming.length) { ctx.moveTo(-k, k * 0.2 + k * 0.5); ctx.lineTo(-k * 0.1, k * 0.2 + k * 1.1); ctx.lineTo(-k * 0.1, k * 0.2 - k * 0.1); }
      ctx.fill();
      ctx.restore();
    }
    // drawing preview
    if (ov.preview) {
      const { a, b, lanesAB, lanesBA } = ov.preview;
      const d = sub(b, a);
      const l = Math.hypot(d.x, d.y);
      if (l > 0.5) {
        const dir = mul(d, 1 / l), nrm = { x: -dir.y, y: dir.x };
        const one = lanesAB === 0 || lanesBA === 0;
        const hwR = one ? ((lanesAB || lanesBA) * LANE_W) / 2 : lanesAB * LANE_W;
        const hwL = one ? hwR : lanesBA * LANE_W;
        ctx.fillStyle = 'rgba(69,73,80,0.55)';
        ctx.beginPath();
        this.poly([add(a, mul(nrm, hwR)), add(b, mul(nrm, hwR)), sub(b, mul(nrm, hwL)), sub(a, mul(nrm, hwL))]);
        ctx.fill();
        ctx.strokeStyle = C.sel; ctx.lineWidth = 2 * px;
        ctx.setLineDash([8 * px, 6 * px]);
        ctx.beginPath(); this.line(a, b); ctx.stroke();
        ctx.setLineDash([]);
        // direction chevrons for one-way
        if (one) {
          ctx.fillStyle = C.sel;
          const sign = lanesAB ? 1 : -1;
          for (let s = 8; s < l - 4; s += 12) {
            const p = add(a, mul(dir, s));
            const f = mul(dir, 1.6 * sign);
            this.ctx.beginPath();
            this.poly([add(p, f), add(sub(p, f), mul(nrm, 1.2)), sub(sub(p, f), mul(nrm, 1.2))]);
            this.ctx.fill();
          }
        }
      }
    }
    if (ov.snapPt) {
      ctx.strokeStyle = C.sel; ctx.lineWidth = 2 * px;
      ctx.beginPath(); ctx.arc(ov.snapPt.x, ov.snapPt.y, 7 * px, 0, Math.PI * 2); ctx.stroke();
    }
  }

  private drawLabels(ov: Overlay) {
    const { ctx, net, cam } = this;
    ctx.font = '600 11px Inter, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (const g of net.gateways) {
      if (!this.visible(g.pos, 40)) continue;
      const e = g.ends[0];
      const p = cam.toScreen(g.pos.x - e.u.x * 4, g.pos.y - e.u.y * 4);
      const off = { x: -e.u.x * 26, y: -e.u.y * 26 };
      const label = g.outgoing.length ? `${Math.round(g.d.rate * this.sim.demandMul)}/h` : 'wyjazd';
      const back = g.pending.length;
      const txt = back > 2 ? `${label}  ⏳${back}` : label;
      const w = ctx.measureText(txt).width + 12;
      const x = p.x + off.x - w / 2, y = p.y + off.y - 10;
      ctx.fillStyle = back > 8 ? 'rgba(190,40,30,0.92)' : 'rgba(22,24,28,0.82)';
      roundRect(ctx, x, y, w, 20, 6);
      ctx.fill();
      ctx.fillStyle = '#f5f3ec';
      ctx.textAlign = 'center';
      ctx.fillText(txt, x + w / 2, y + 10.5);
    }
    // signal countdown for selected node
    const node = ov.selNode !== undefined ? net.nn.get(ov.selNode) : undefined;
    if (node?.signal) {
      const sig = node.signal;
      const p = cam.toScreen(node.pos.x, node.pos.y);
      const ph = sig.prog.phases[sig.phase];
      const stageName = ['ziel.', 'żółte', 'czerw.'][sig.stage];
      const left = sig.stage === 0 ? Math.max(0, (sig.prog.mode === 'fixed' ? ph.green : ph.maxGreen) - sig.t) : sig.stage === 1 ? sig.prog.yellow - sig.t : sig.prog.allRed - sig.t;
      const txt = `F${sig.phase + 1} ${stageName} ${left.toFixed(0)}s`;
      const w = ctx.measureText(txt).width + 14;
      ctx.fillStyle = 'rgba(22,24,28,0.88)';
      roundRect(ctx, p.x - w / 2, p.y - 11, w, 22, 6);
      ctx.fill();
      ctx.fillStyle = sig.stage === 0 ? '#5be08f' : sig.stage === 1 ? '#ffc94a' : '#ff6b5b';
      ctx.textAlign = 'center';
      ctx.fillText(txt, p.x, p.y + 0.5);
    }
  }
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function sigColor(s: 'G' | 'Y' | 'R'): string {
  return s === 'G' ? '#3fe07f' : s === 'Y' ? '#ffc21a' : '#ff4433';
}

export function heatColor(r: number): string {
  // 0 → red, 0.5 → amber, 1 → green
  const stops = [[200, 40, 35], [235, 140, 30], [240, 205, 50], [80, 185, 90]];
  const x = r * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const t = x - i;
  const c = stops[i].map((v, k) => Math.round(v + (stops[i + 1][k] - v) * t));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}
