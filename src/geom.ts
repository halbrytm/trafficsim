// Basic 2D geometry. World units are meters, x to the right, y down (screen orientation).

export interface Vec { x: number; y: number }
export interface Pose { x: number; y: number; a: number }

export const vec = (x: number, y: number): Vec => ({ x, y });
export const add = (a: Vec, b: Vec): Vec => ({ x: a.x + b.x, y: a.y + b.y });
export const sub = (a: Vec, b: Vec): Vec => ({ x: a.x - b.x, y: a.y - b.y });
export const mul = (a: Vec, k: number): Vec => ({ x: a.x * k, y: a.y * k });
export const dot = (a: Vec, b: Vec): number => a.x * b.x + a.y * b.y;
export const cross = (a: Vec, b: Vec): number => a.x * b.y - a.y * b.x;
export const len = (a: Vec): number => Math.hypot(a.x, a.y);
export const dist = (a: Vec, b: Vec): number => Math.hypot(a.x - b.x, a.y - b.y);
export const neg = (a: Vec): Vec => ({ x: -a.x, y: -a.y });
export const norm = (a: Vec): Vec => {
  const l = Math.hypot(a.x, a.y) || 1;
  return { x: a.x / l, y: a.y / l };
};
/** Right-hand normal of a direction (for y-down screen coordinates). */
export const perpR = (d: Vec): Vec => ({ x: -d.y, y: d.x });
export const lerpV = (a: Vec, b: Vec, t: number): Vec => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** Signed turn angle from heading h0 to h1. Positive = right turn (y-down). */
export const turnAngle = (h0: Vec, h1: Vec): number => Math.atan2(cross(h0, h1), dot(h0, h1));

export function segIntersect(p1: Vec, p2: Vec, p3: Vec, p4: Vec): { t: number; u: number; x: number; y: number } | null {
  const d1x = p2.x - p1.x, d1y = p2.y - p1.y;
  const d2x = p4.x - p3.x, d2y = p4.y - p3.y;
  const den = d1x * d2y - d1y * d2x;
  if (Math.abs(den) < 1e-9) return null;
  const ex = p3.x - p1.x, ey = p3.y - p1.y;
  const t = (ex * d2y - ey * d2x) / den;
  const u = (ex * d1y - ey * d1x) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return { t, u, x: p1.x + t * d1x, y: p1.y + t * d1y };
}

/** Ray-ray intersection, returns params along each ray (may be negative). */
export function rayIntersect(p: Vec, d: Vec, q: Vec, e: Vec): { t: number; u: number } | null {
  const den = cross(d, e);
  if (Math.abs(den) < 1e-6) return null;
  const w = sub(q, p);
  return { t: cross(w, e) / den, u: cross(w, d) / den };
}

export function projSeg(p: Vec, a: Vec, b: Vec): { t: number; d: number; x: number; y: number } {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy || 1e-9;
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  const x = a.x + dx * t, y = a.y + dy * t;
  return { t, d: Math.hypot(p.x - x, p.y - y), x, y };
}

export function bezier(p0: Vec, p1: Vec, p2: Vec, p3: Vec, n: number): Vec[] {
  const out: Vec[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    out.push({ x: a * p0.x + b * p1.x + c * p2.x + d * p3.x, y: a * p0.y + b * p1.y + c * p2.y + d * p3.y });
  }
  return out;
}

/** Arc-length parametrised polyline. */
export class Polyline {
  xs: Float64Array;
  ys: Float64Array;
  cum: Float64Array;
  length: number;

  constructor(pts: Vec[]) {
    const n = pts.length;
    this.xs = new Float64Array(n);
    this.ys = new Float64Array(n);
    this.cum = new Float64Array(n);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      this.xs[i] = pts[i].x;
      this.ys[i] = pts[i].y;
      if (i > 0) acc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      this.cum[i] = acc;
    }
    this.length = acc;
  }

  get count() { return this.xs.length; }

  pose(s: number, out: Pose): Pose {
    const n = this.xs.length;
    const xs = this.xs, ys = this.ys, cum = this.cum;
    if (s <= 0 || n < 2) {
      const dx = xs[1] - xs[0], dy = ys[1] - ys[0];
      const l = Math.hypot(dx, dy) || 1;
      out.x = xs[0] + (dx / l) * s;
      out.y = ys[0] + (dy / l) * s;
      out.a = Math.atan2(dy, dx);
      return out;
    }
    if (s >= this.length) {
      const dx = xs[n - 1] - xs[n - 2], dy = ys[n - 1] - ys[n - 2];
      const l = Math.hypot(dx, dy) || 1;
      const e = s - this.length;
      out.x = xs[n - 1] + (dx / l) * e;
      out.y = ys[n - 1] + (dy / l) * e;
      out.a = Math.atan2(dy, dx);
      return out;
    }
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid; else hi = mid;
    }
    const segL = cum[hi] - cum[lo] || 1e-9;
    const t = (s - cum[lo]) / segL;
    const dx = xs[hi] - xs[lo], dy = ys[hi] - ys[lo];
    out.x = xs[lo] + dx * t;
    out.y = ys[lo] + dy * t;
    out.a = Math.atan2(dy, dx);
    return out;
  }

  distTo(px: number, py: number): number {
    let best = Infinity;
    for (let i = 1; i < this.xs.length; i++) {
      const r = projSeg({ x: px, y: py }, { x: this.xs[i - 1], y: this.ys[i - 1] }, { x: this.xs[i], y: this.ys[i] });
      if (r.d < best) best = r.d;
    }
    return best;
  }

  /** Minimum radius of curvature (meters), Infinity when straight. */
  minRadius(): number {
    let best = Infinity;
    for (let i = 1; i < this.xs.length - 1; i++) {
      const a1 = Math.atan2(this.ys[i] - this.ys[i - 1], this.xs[i] - this.xs[i - 1]);
      const a2 = Math.atan2(this.ys[i + 1] - this.ys[i], this.xs[i + 1] - this.xs[i]);
      let da = Math.abs(a2 - a1);
      if (da > Math.PI) da = 2 * Math.PI - da;
      if (da < 1e-4) continue;
      const ds = (this.cum[i + 1] - this.cum[i - 1]) / 2;
      best = Math.min(best, ds / da);
    }
    return best;
  }
}

export function angleLerp(a: number, b: number, t: number): number {
  let d = b - a;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return a + d * t;
}

export const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
