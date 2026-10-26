import './style.css';
import { Vec, dist } from './geom';
import { Network, Snap, NetData } from './network';
import { Sim, DT } from './sim';
import { Camera, Renderer, Overlay, Hover } from './render';
import { UI } from './ui';
import { SCENARIOS } from './scenarios';
import { sampleAdvisor } from './advisor';
import type { Vehicle } from './vehicle';
import type { ImportResult } from './osm/types';

export type Tool = 'select' | 'road' | 'delete' | 'lights' | 'priority' | 'crosswalk' | 'roundabout';
export type Sel = { kind: 'node'; id: number } | { kind: 'road'; id: number } | { kind: 'cw'; id: string } | { kind: 'veh'; v: Vehicle };

type Drag =
  | { kind: 'road'; start: Snap; cur: Snap }
  | { kind: 'pan'; sx: number; sy: number; cx: number; cy: number; moved: boolean }
  | { kind: 'node'; id: number; moved: boolean; before: string };

const SAVE_KEY = 'ruch-miejski.v1';

export class App {
  net = new Network();
  sim: Sim;
  cam = new Camera();
  renderer: Renderer;
  canvas: HTMLCanvasElement;
  ui: UI;

  running = true;
  speed = 1;
  private acc = 0;
  private last = performance.now();

  tool: Tool = 'select';
  lanesAB = 1;
  lanesBA = 1;
  roadSpeed = 50;
  sel: Sel | null = null;
  hover?: Hover;
  heat = false;
  hoverPhase?: number;
  follow = false;
  private drag: Drag | null = null;
  private mouse: Vec = { x: 0, y: 0 };
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private geomDirty = false;
  private saveTimer = 0;
  private spaceDown = false;

  constructor() {
    this.canvas = document.getElementById('view') as HTMLCanvasElement;
    const ctx = this.canvas.getContext('2d', { alpha: false })!;
    this.sim = new Sim(this.net);
    this.renderer = new Renderer(ctx, this.cam, this.net, this.sim);
    this.ui = new UI(this);
    this.sim.onSecond.push(() => sampleAdvisor(this));
    this.resize();
    if (!this.loadSaved()) this.loadScenario('cross');
    window.addEventListener('resize', () => this.resize());
    this.bindInput();
    this.ui.init();
    requestAnimationFrame((t) => this.frame(t));
  }

  // ---------------------------------------------------------------- persistence
  private loadSaved(): boolean {
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return false;
      const d = JSON.parse(raw) as { net: NetData; cam?: { x: number; y: number; z: number }; demand?: number };
      this.net.load(d.net);
      this.sim.onRebuild();
      this.sim.reset();
      if (d.cam) { this.cam.x = d.cam.x; this.cam.y = d.cam.y; this.cam.z = d.cam.z; }
      if (d.demand) this.sim.demandMul = d.demand;
      return true;
    } catch {
      return false;
    }
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      try {
        localStorage.setItem(SAVE_KEY, JSON.stringify({ net: this.net.toData(), cam: { x: this.cam.x, y: this.cam.y, z: this.cam.z }, demand: this.sim.demandMul }));
      } catch { /* storage unavailable */ }
    }, 400);
  }

  loadScenario(id: string) {
    const sc = SCENARIOS.find((s) => s.id === id) ?? SCENARIOS[0];
    if (this.net.nodes.size) this.pushUndo();
    this.net.clear();
    sc.build(this.net);
    this.net.rebuild();
    this.sim.onRebuild();
    this.sim.reset();
    this.sel = null;
    this.fitView();
    this.save();
    this.ui?.refreshProps();
    this.ui?.refreshTop();
  }

  loadData(d: NetData) {
    this.pushUndo();
    this.net.load(d);
    this.sim.onRebuild();
    this.sim.reset();
    this.sel = null;
    this.fitView();
    this.save();
    this.ui.refreshProps();
    this.ui.refreshTop();
  }

  /** Load a network produced by the OSM import (see `osm/import.ts`), with the map underlay on. */
  loadImported(r: ImportResult) {
    this.loadData(r.data);
    this.renderer.underlay.enabled = true;
    this.ui.refreshTop();
    const s = r.stats;
    this.toast(`Zaimportowano: ${s.roads} odcinków, ${s.junctions} skrzyżowań, ${s.signals} z sygnalizacją, ${s.gateways} wlotów`, true);
  }

  fitView() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of this.net.nodes.values()) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y); }
    if (x0 === Infinity) { this.cam.x = 0; this.cam.y = 0; this.cam.z = 2; return; }
    this.cam.x = (x0 + x1) / 2;
    this.cam.y = (y0 + y1) / 2;
    const w = Math.max(this.cam.w, 300), h = Math.max(this.cam.h, 300);
    this.cam.z = Math.min(6, Math.max(0.4, Math.min(w / (x1 - x0 + 120), h / (y1 - y0 + 120))));
  }

  // ---------------------------------------------------------------- editing
  private pushUndo(snapshot?: string) {
    this.undoStack.push(snapshot ?? JSON.stringify(this.net.toData()));
    if (this.undoStack.length > 80) this.undoStack.shift();
    this.redoStack = [];
  }

  /** Structural edit: snapshot for undo, apply, rebuild geometry. Return false from fn to cancel. */
  edit(fn: () => void | boolean) {
    const before = JSON.stringify(this.net.toData());
    if (fn() === false) return;
    this.pushUndo(before);
    this.afterEdit();
  }

  /** Data-only edit that keeps geometry (signal timings etc.). */
  editData(fn: () => void) {
    this.pushUndo();
    fn();
    for (const n of this.net.nn.values()) n.signal?.refresh();
    this.sim.syncSignals();
    this.router();
    this.save();
  }

  private router() { this.sim.router.recompute(); }

  afterEdit() {
    this.net.rebuild();
    this.sim.onRebuild();
    this.validateSel();
    this.save();
    this.ui.refreshProps();
  }

  undo() {
    const s = this.undoStack.pop();
    if (!s) return;
    this.redoStack.push(JSON.stringify(this.net.toData()));
    this.restore(s);
  }
  redo() {
    const s = this.redoStack.pop();
    if (!s) return;
    this.undoStack.push(JSON.stringify(this.net.toData()));
    this.restore(s);
  }
  private restore(s: string) {
    const d = JSON.parse(s) as NetData;
    const nodes = d.nodes;
    this.net.nodes.clear(); this.net.roads.clear(); this.net.cws.clear();
    for (const n of nodes) this.net.nodes.set(n.id, n);
    for (const r of d.roads) this.net.roads.set(r.id, r);
    for (const c of d.crosswalks) this.net.cws.set(c.id, c);
    this.net.nextId = d.nextId;
    this.net.islands = d.islands ?? [];
    this.net.geo = d.geo;
    this.afterEdit();
  }

  private validateSel() {
    const s = this.sel;
    if (!s) return;
    if (s.kind === 'node' && !this.net.nodes.has(s.id)) this.sel = null;
    else if (s.kind === 'road' && !this.net.roads.has(s.id)) this.sel = null;
    else if (s.kind === 'cw' && !this.net.crosswalks.some((c) => c.key === s.id)) this.sel = null;
  }

  select(s: Sel | null) {
    this.sel = s;
    this.hoverPhase = undefined;
    if (!s || s.kind !== 'veh') this.follow = false;
    this.ui.refreshProps();
  }

  setTool(t: Tool) {
    this.tool = t;
    this.drag = null;
    this.canvas.className = t === 'select' ? 'select' : '';
    this.ui.refreshTools();
  }

  deleteSelection() {
    const s = this.sel;
    if (!s) return;
    if (s.kind === 'node') this.edit(() => this.net.removeNode(s.id));
    else if (s.kind === 'road') this.edit(() => this.net.removeRoad(s.id));
    else if (s.kind === 'cw') this.removeCrosswalk(s.id);
    this.select(null);
  }

  removeCrosswalk(key: string) {
    const cw = this.net.crosswalks.find((c) => c.key === key);
    if (!cw) return;
    this.edit(() => {
      if (cw.d) this.net.cws.delete(cw.d.id);
      else if (cw.node) this.net.toggleNodeCrosswalk(cw.node.d.id, cw.road.d.id);
    });
  }

  toast(msg: string, info = false) { this.ui.toast(msg, info); }

  // ---------------------------------------------------------------- input
  private snapRadius() { return Math.max(3, 13 / this.cam.z); }

  private snap(p: Vec, fine: boolean): Snap {
    const n = this.net.nodeAt(p, this.snapRadius());
    if (n) return { node: n.id, p: { x: n.x, y: n.y } };
    const rd = this.net.roadAt(p, 1);
    if (rd) {
      const A = this.net.nodes.get(rd.road.a)!, B = this.net.nodes.get(rd.road.b)!;
      const L = dist(A, B);
      if (rd.s < 8) return { node: A.id, p: { x: A.x, y: A.y } };
      if (L - rd.s < 8) return { node: B.id, p: { x: B.x, y: B.y } };
      const t = rd.t;
      return { road: rd.road.id, p: { x: A.x + (B.x - A.x) * t, y: A.y + (B.y - A.y) * t } };
    }
    const g = fine ? 1 : 5;
    return { p: { x: Math.round(p.x / g) * g, y: Math.round(p.y / g) * g } };
  }

  private vehicleAt(p: Vec): Vehicle | undefined {
    let best: Vehicle | undefined, bd = Infinity;
    for (const v of this.sim.vehicles) {
      const d = Math.hypot(v.x - p.x, v.y - p.y);
      if (d < v.len / 2 + 1 && d < bd) { bd = d; best = v; }
    }
    return best;
  }

  private hitTest(p: Vec, kinds: ('veh' | 'cw' | 'node' | 'road')[]): Sel | null {
    for (const k of kinds) {
      if (k === 'veh') { const v = this.vehicleAt(p); if (v) return { kind: 'veh', v }; }
      if (k === 'cw') { const c = this.net.crosswalkAt(p); if (c) return { kind: 'cw', id: c.key }; }
      if (k === 'node') { const n = this.net.nodeAt(p, Math.max(this.snapRadius(), this.junctionRadius(p))); if (n) return { kind: 'node', id: n.id }; }
      if (k === 'road') { const r = this.net.roadAt(p, 0.5); if (r) return { kind: 'road', id: r.road.id }; }
    }
    return null;
  }

  private junctionRadius(p: Vec): number {
    let best = 0;
    for (const n of this.net.nn.values()) {
      if (n.degree < 3) continue;
      const r = Math.max(...n.ends.map((e) => e.trim)) * 0.8;
      if (dist(n.pos, p) < r) best = Math.max(best, r);
    }
    return best;
  }

  private kindsForTool(): ('veh' | 'cw' | 'node' | 'road')[] {
    switch (this.tool) {
      case 'select': return ['veh', 'cw', 'node', 'road'];
      case 'delete': return ['cw', 'node', 'road'];
      case 'lights': case 'priority': case 'roundabout': return ['node'];
      case 'crosswalk': return ['cw', 'road'];
      default: return [];
    }
  }

  private bindInput() {
    const c = this.canvas;
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('pointerdown', (e) => this.onDown(e));
    c.addEventListener('pointermove', (e) => this.onMove(e));
    window.addEventListener('pointerup', (e) => this.onUp(e));
    c.addEventListener('pointerleave', () => { this.hover = undefined; });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const sx = e.clientX - r.left, sy = e.clientY - r.top;
      const before = this.cam.toWorld(sx, sy);
      const k = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016));
      this.cam.z = Math.min(14, Math.max(0.25, this.cam.z * k));
      const after = this.cam.toWorld(sx, sy);
      this.cam.x += before.x - after.x;
      this.cam.y += before.y - after.y;
      this.save();
    }, { passive: false });
    window.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('keyup', (e) => { if (e.code === 'Space') this.spaceDown = false; });
  }

  private screenPt(e: PointerEvent): Vec {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private onDown(e: PointerEvent) {
    const sp = this.screenPt(e);
    const p = this.cam.toWorld(sp.x, sp.y);
    this.canvas.setPointerCapture(e.pointerId);
    if (e.button === 1 || e.button === 2 || (e.button === 0 && e.altKey)) {
      this.drag = { kind: 'pan', sx: sp.x, sy: sp.y, cx: this.cam.x, cy: this.cam.y, moved: false };
      this.canvas.classList.add('panning');
      return;
    }
    if (e.button !== 0) return;
    const hit = this.hitTest(p, this.kindsForTool());
    switch (this.tool) {
      case 'select': {
        if (hit?.kind === 'node') {
          this.select(hit);
          this.drag = { kind: 'node', id: hit.id, moved: false, before: JSON.stringify(this.net.toData()) };
        } else if (hit) {
          this.select(hit);
        } else {
          this.drag = { kind: 'pan', sx: sp.x, sy: sp.y, cx: this.cam.x, cy: this.cam.y, moved: false };
          this.canvas.classList.add('panning');
        }
        break;
      }
      case 'road': {
        const s = this.snap(p, e.shiftKey);
        this.drag = { kind: 'road', start: s, cur: s };
        break;
      }
      case 'delete': {
        if (!hit) break;
        if (hit.kind === 'cw') this.removeCrosswalk(hit.id);
        else if (hit.kind === 'node') this.edit(() => this.net.removeNode(hit.id));
        else if (hit.kind === 'road') this.edit(() => this.net.removeRoad(hit.id));
        break;
      }
      case 'lights': {
        if (hit?.kind !== 'node') break;
        const nd = this.net.nn.get(hit.id);
        if (!nd || nd.degree < 3) { this.toast('Sygnalizację można postawić na skrzyżowaniu (min. 3 wloty)'); break; }
        this.edit(() => { nd.d.control = nd.d.control === 'lights' ? 'none' : 'lights'; });
        this.select({ kind: 'node', id: hit.id });
        break;
      }
      case 'priority': {
        if (hit?.kind !== 'node') break;
        const nd = this.net.nn.get(hit.id);
        if (!nd || nd.degree < 3) { this.toast('Oznakowanie dotyczy skrzyżowań (min. 3 wloty)'); break; }
        const order = ['none', 'priority', 'allstop'] as const;
        const cur = nd.d.control === 'lights' ? -1 : order.indexOf(nd.d.control as 'none');
        this.edit(() => { nd.d.control = order[(cur + 1) % 3]; nd.d.main = []; });
        this.select({ kind: 'node', id: hit.id });
        break;
      }
      case 'crosswalk': {
        if (hit?.kind === 'cw') { this.removeCrosswalk(hit.id); break; }
        if (hit?.kind !== 'road') break;
        const r = this.net.rn.get(hit.id);
        if (!r) break;
        const s = (p.x - r.A.pos.x) * r.dir.x + (p.y - r.A.pos.y) * r.dir.y;
        if (s < r.trimA + 10 && r.A.degree >= 3) this.edit(() => this.net.toggleNodeCrosswalk(r.A.d.id, r.d.id));
        else if (r.len - s < r.trimB + 10 && r.B.degree >= 3) this.edit(() => this.net.toggleNodeCrosswalk(r.B.d.id, r.d.id));
        else if (r.len - r.trimA - r.trimB < 10) this.toast('Za krótki odcinek na przejście');
        else this.edit(() => { this.net.addCrosswalk(r.d.id, s); });
        break;
      }
      case 'roundabout': {
        if (hit?.kind !== 'node') break;
        let err: string | null = null;
        this.edit(() => { err = this.net.makeRoundabout(hit.id); return err === null; });
        if (err) this.toast(err); else { this.toast('Zbudowano rondo', true); this.select(null); }
        break;
      }
    }
  }

  private onMove(e: PointerEvent) {
    const sp = this.screenPt(e);
    const p = this.cam.toWorld(sp.x, sp.y);
    this.mouse = p;
    const d = this.drag;
    if (d?.kind === 'pan') {
      this.cam.x = d.cx - (sp.x - d.sx) / this.cam.z;
      this.cam.y = d.cy - (sp.y - d.sy) / this.cam.z;
      d.moved = true;
      this.follow = false;
      return;
    }
    if (d?.kind === 'road') { d.cur = this.snap(p, e.shiftKey); return; }
    if (d?.kind === 'node') {
      const n = this.net.nodes.get(d.id);
      if (!n) return;
      const g = e.shiftKey ? 1 : 5;
      const nx = Math.round(p.x / g) * g, ny = Math.round(p.y / g) * g;
      if (nx !== n.x || ny !== n.y) { n.x = nx; n.y = ny; d.moved = true; this.geomDirty = true; }
      return;
    }
    const hit = this.hitTest(p, this.kindsForTool());
    this.hover = hit ? (hit.kind === 'veh' ? { kind: 'veh', id: hit.v.id } : { kind: hit.kind, id: hit.id }) : undefined;
  }

  private onUp(_e: PointerEvent) {
    const d = this.drag;
    this.drag = null;
    this.canvas.classList.remove('panning');
    if (!d) return;
    if (d.kind === 'pan') { this.save(); if (!d.moved && this.tool === 'select') this.select(null); return; }
    if (d.kind === 'road') {
      const a = d.start, b = d.cur;
      if (dist(a.p, b.p) < 6) return;
      this.edit(() => this.net.drawRoad(a, b, this.lanesAB, this.lanesBA, this.roadSpeed));
      return;
    }
    if (d.kind === 'node' && d.moved) {
      this.pushUndo(d.before);
      this.afterEdit();
    }
  }

  private onKey(e: KeyboardEvent) {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); this.redo(); return; }
    if (mod) return;
    const tools: Record<string, Tool> = { '1': 'select', v: 'select', '2': 'road', r: 'road', '3': 'delete', x: 'delete', '4': 'lights', l: 'lights', '5': 'priority', p: 'priority', '6': 'crosswalk', c: 'crosswalk', '7': 'roundabout', o: 'roundabout' };
    const k = e.key.toLowerCase();
    if (tools[k]) { this.setTool(tools[k]); return; }
    if (e.code === 'Space') { e.preventDefault(); if (!this.spaceDown) this.togglePlay(); this.spaceDown = true; return; }
    if (k === 'h') { this.heat = !this.heat; this.ui.refreshTop(); return; }
    if (k === 'delete' || k === 'backspace') { this.deleteSelection(); return; }
    if (k === 'escape') { this.drag = null; this.select(null); return; }
    if (k === 'f') { this.fitView(); return; }
  }

  togglePlay() {
    this.running = !this.running;
    this.ui.refreshTop();
  }

  setSpeed(s: number) {
    this.speed = s;
    this.ui.refreshTop();
  }

  resetTraffic() {
    this.sim.reset();
    this.select(this.sel?.kind === 'veh' ? null : this.sel);
  }

  // ---------------------------------------------------------------- loop
  private resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.cam.w = r.width;
    this.cam.h = r.height;
    this.cam.dpr = dpr;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
  }

  private frame(now: number) {
    const dtReal = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    if (this.geomDirty) {
      this.geomDirty = false;
      this.net.rebuild();
      this.sim.onRebuild();
    }
    if (this.running) {
      this.acc += dtReal * this.speed;
      const t0 = performance.now();
      while (this.acc >= DT) {
        this.sim.step(DT);
        this.acc -= DT;
        if (performance.now() - t0 > 28) { this.acc = 0; break; }
      }
    }
    if (this.follow && this.sel?.kind === 'veh') {
      const v = this.sel.v;
      if (v.dead) this.follow = false;
      else { this.cam.x += (v.x - this.cam.x) * 0.15; this.cam.y += (v.y - this.cam.y) * 0.15; }
    }
    if (this.sel?.kind === 'veh' && this.sel.v.dead) this.select(null);
    const d = this.drag;
    const ov: Overlay = {
      heat: this.heat,
      tool: this.tool,
      hover: this.hover,
      hoverPhase: this.hoverPhase,
      selNode: this.sel?.kind === 'node' ? this.sel.id : undefined,
      selRoad: this.sel?.kind === 'road' ? this.sel.id : undefined,
      selCw: this.sel?.kind === 'cw' ? this.sel.id : undefined,
      selVeh: this.sel?.kind === 'veh' ? this.sel.v : undefined,
    };
    if (d?.kind === 'road') {
      ov.preview = { a: d.start.p, b: d.cur.p, lanesAB: this.lanesAB, lanesBA: this.lanesBA };
      ov.snapPt = d.cur.node || d.cur.road ? d.cur.p : undefined;
    } else if (this.tool === 'road') {
      const s = this.snap(this.mouse, false);
      if (s.node || s.road) ov.snapPt = s.p;
    }
    const alpha = this.running ? Math.min(1, this.acc / DT) : 1;
    this.renderer.draw(alpha, ov);
    this.ui.frame();
    requestAnimationFrame((t) => this.frame(t));
  }
}

const app = new App();
// dev-only handle for debugging in the browser console
if (import.meta.env.DEV) (window as unknown as { app: App }).app = app;
