// Map underlay: OpenStreetMap raster tiles drawn under the roads of a network imported from OSM.
// World coordinates are a linear transform of Web Mercator (see `osm/geo.ts`), so every slippy-map tile
// is an axis-aligned square in world space: tiles are placed with `Projection`, never a second projection.
import type { Camera } from './render';
import type { Network } from './network';
import { Projection } from './osm/geo';

const TILE_URL = 'https://tile.openstreetmap.org/';
const TILE_PX = 256;
const MAX_ZOOM = 19;
/** Device pixel ratio above which tiles are not refined further (keeps the tile count bounded). */
const MAX_DPR = 1.5;
/** Ancestor levels searched for a stand-in while a tile loads. */
const FALLBACK_LEVELS = 4;
const MAX_IN_FLIGHT = 8;
const CACHE_SIZE = 300;
const RETRY_MS = 60_000;
/** A request still pending after this long is treated as failed (blocked network may hang). */
const TIMEOUT_MS = 20_000;
/** A pending request for a tile that left the view this long ago is cancelled to free its slot. */
const STALE_MS = 1_000;

// Muting (U4) is baked into each tile once, when it loads (desaturate, then wash toward the ground colour),
// so a frame only blits cached canvases — no per-frame filters or blend passes.
const DESATURATE = 'rgba(128,128,128,0.65)'; // with 'saturation' blending: removes 65% of the colour
const WASH = 'rgba(230,225,210,0.45)'; // ground colour (#e6e1d2) at 45%: lighter, lower contrast

const ATTRIBUTION = '© OpenStreetMap contributors';
const ATTR_FONT = '11px system-ui, -apple-system, "Segoe UI", sans-serif';

const enum State { Loading, Ok, Failed }

interface Tile {
  img: HTMLImageElement | null;
  /** The muted tile, once loaded. */
  bmp: HTMLCanvasElement | null;
  state: State;
  /** Request time while loading, failure time when failed. */
  t: number;
  /** Last time the tile was wanted or drawn (LRU). */
  seen: number;
}

/** Numeric cache key: z ≤ 19, x, y < 2^19 — fits exactly in a double. */
const key = (z: number, x: number, y: number) => (z * 524288 + x) * 524288 + y;

export class Underlay {
  /** User toggle (top bar "Podkład mapy"). */
  enabled = true;

  private tiles = new Map<number, Tile>();
  private inFlight = 0;
  private proj: Projection | null = null;
  private attrW = 0;
  // Visible tile range of the current frame (used by the request pass).
  private z = 0; private x0 = 0; private y0 = 0; private x1 = -1; private y1 = -1;
  private cx = 0; private cy = 0;

  /** True when the underlay will draw something: enabled and the network has a geographic origin. */
  active(net: Network): boolean {
    return this.enabled && !!net.geo;
  }

  /** Called with the world transform set (units: meters), right after the ground is cleared. */
  drawWorld(ctx: CanvasRenderingContext2D, cam: Camera, net: Network): void {
    const geo = net.geo;
    if (!geo) return;
    let proj = this.proj;
    if (!proj || proj.ref.lat !== geo.lat || proj.ref.lon !== geo.lon) proj = this.proj = new Projection({ ...geo });
    const now = performance.now();

    // Tile zoom: one tile pixel ≈ one device pixel (dpr capped), clamped to the tile server's range.
    const dpr = Math.min(cam.dpr, MAX_DPR);
    const z = Math.max(0, Math.min(MAX_ZOOM, Math.round(Math.log2((proj.tileSize(0) * cam.z * dpr) / TILE_PX))));
    const n = 2 ** z;
    const tl = proj.worldToTile(cam.x - cam.w / 2 / cam.z, cam.y - cam.h / 2 / cam.z, z);
    const br = proj.worldToTile(cam.x + cam.w / 2 / cam.z, cam.y + cam.h / 2 / cam.z, z);
    const x0 = Math.max(0, Math.floor(tl.tx)), x1 = Math.min(n - 1, Math.floor(br.tx));
    const y0 = Math.max(0, Math.floor(tl.ty)), y1 = Math.min(n - 1, Math.floor(br.ty));
    this.z = z; this.x0 = x0; this.y0 = y0; this.x1 = x1; this.y1 = y1;
    this.cx = (tl.tx + br.tx) / 2; this.cy = (tl.ty + br.ty) / 2;
    if (x1 < x0 || y1 < y0) return;

    // Device-pixel placement, edges rounded so neighbouring tiles share them (no seams).
    const c0 = proj.tileCorner(x0, y0, z);
    const sc = cam.z * cam.dpr;
    const ox = (c0.x - cam.x) * sc + (cam.w / 2) * cam.dpr;
    const oy = (c0.y - cam.y) * sc + (cam.h / 2) * cam.dpr;
    const sd = proj.tileSize(z) * sc;

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = true;
    for (let y = y0; y <= y1; y++) {
      const dy = Math.round(oy + (y - y0) * sd), dh = Math.round(oy + (y - y0 + 1) * sd) - dy;
      for (let x = x0; x <= x1; x++) {
        const dx = Math.round(ox + (x - x0) * sd), dw = Math.round(ox + (x - x0 + 1) * sd) - dx;
        this.drawTile(ctx, z, x, y, dx, dy, dw, dh, now);
      }
    }
    ctx.restore();

    this.request(now);
  }

  /** Called with the screen transform set (CSS pixels), after everything else — attribution goes here. */
  drawScreen(ctx: CanvasRenderingContext2D, cam: Camera, _net: Network): void {
    ctx.save();
    ctx.font = ATTR_FONT;
    if (!this.attrW) this.attrW = ctx.measureText(ATTRIBUTION).width;
    const h = 18, pad = 7, m = 6;
    const w = this.attrW + pad * 2;
    const x = cam.w - m - w, y = cam.h - m - h;
    ctx.fillStyle = 'rgba(20,22,28,0.6)';
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, h / 2);
    ctx.fill();
    ctx.fillStyle = '#f4f2ea';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(ATTRIBUTION, x + pad, y + h / 2 + 0.5);
    ctx.restore();
  }

  // ---------------------------------------------------------------- drawing

  /** Draws tile (z, x, y), or the best loaded stand-in, into the device rect. */
  private drawTile(ctx: CanvasRenderingContext2D, z: number, x: number, y: number,
    dx: number, dy: number, dw: number, dh: number, now: number) {
    const t = this.tiles.get(key(z, x, y));
    if (t) {
      t.seen = now;
      if (t.bmp) { ctx.drawImage(t.bmp, dx, dy, dw, dh); return; }
    }
    // Nearest loaded ancestor, cropped to the quarter (of a quarter…) that this tile covers.
    for (let d = 1; d <= FALLBACK_LEVELS && d <= z; d++) {
      const a = this.tiles.get(key(z - d, x >> d, y >> d));
      if (!a?.bmp) continue;
      a.seen = now;
      const s = TILE_PX >> d, m = (1 << d) - 1;
      ctx.drawImage(a.bmp, (x & m) * s, (y & m) * s, s, s, dx, dy, dw, dh);
      return;
    }
    // Zooming out: the four children from the previous level, if loaded.
    if (z >= MAX_ZOOM) return;
    const hw = dw / 2, hh = dh / 2;
    for (let i = 0; i < 4; i++) {
      const c = this.tiles.get(key(z + 1, 2 * x + (i & 1), 2 * y + (i >> 1)));
      if (!c?.bmp) continue;
      c.seen = now;
      ctx.drawImage(c.bmp, dx + (i & 1) * hw, dy + (i >> 1) * hh, hw, hh);
    }
  }

  // ---------------------------------------------------------------- loading

  /** Starts requests for missing visible tiles, nearest to the view centre first, up to the in-flight cap. */
  private request(now: number) {
    const { z, x0, y0, x1, y1, cx, cy } = this;
    while (true) {
      let bx = -1, by = -1, bd = Infinity;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const t = this.tiles.get(key(z, x, y));
          if (t && (t.state !== State.Failed || now - t.t < RETRY_MS)) continue;
          const d = (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2;
          if (d < bd) { bd = d; bx = x; by = y; }
        }
      }
      if (bx < 0) return;
      if (this.inFlight >= MAX_IN_FLIGHT && !this.freeSlot(now)) return;
      this.load(z, bx, by, now);
    }
  }

  /** Cancels a pending request that is no longer useful (left the view, or timed out). */
  private freeSlot(now: number): boolean {
    for (const [k, t] of this.tiles) {
      if (t.state !== State.Loading) continue;
      if (now - t.t > TIMEOUT_MS) { this.settle(t, State.Failed, now); return true; }
      if (now - t.seen > STALE_MS) { this.settle(t, State.Failed, now); this.tiles.delete(k); return true; }
    }
    return false;
  }

  private load(z: number, x: number, y: number, now: number) {
    const img = new Image();
    const t: Tile = { img, bmp: null, state: State.Loading, t: now, seen: now };
    this.tiles.set(key(z, x, y), t);
    this.inFlight++;
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      if (t.state !== State.Loading) return;
      t.bmp = img.naturalWidth > 0 ? mute(img) : null;
      this.settle(t, t.bmp ? State.Ok : State.Failed, performance.now());
    };
    img.onerror = () => {
      if (t.state === State.Loading) this.settle(t, State.Failed, performance.now());
    };
    img.src = `${TILE_URL}${z}/${x}/${y}.png`;
    this.evict(now);
  }

  private settle(t: Tile, state: State, now: number) {
    if (t.state === State.Loading) this.inFlight--;
    const img = t.img;
    if (img) {
      img.onload = img.onerror = null;
      if (!img.complete) img.src = ''; // cancel a pending download
      t.img = null;
    }
    t.state = state;
    t.t = now;
  }

  /** Drops least recently seen tiles beyond the cache size (pending and just-seen tiles stay). */
  private evict(now: number) {
    while (this.tiles.size > CACHE_SIZE) {
      let ok = -1, oldest = now;
      for (const [k, t] of this.tiles) {
        if (t.state !== State.Loading && t.seen < oldest) { oldest = t.seen; ok = k; }
      }
      if (ok < 0) return;
      this.tiles.delete(ok);
    }
  }
}

/** A muted copy of a loaded tile (null if the image cannot be drawn). */
function mute(img: HTMLImageElement): HTMLCanvasElement | null {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = TILE_PX;
    const g = c.getContext('2d');
    if (!g) return null;
    g.drawImage(img, 0, 0, TILE_PX, TILE_PX);
    g.globalCompositeOperation = 'saturation';
    g.fillStyle = DESATURATE;
    g.fillRect(0, 0, TILE_PX, TILE_PX);
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = WASH;
    g.fillRect(0, 0, TILE_PX, TILE_PX);
    return c;
  } catch {
    return null;
  }
}
