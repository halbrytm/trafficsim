// Map underlay: OpenStreetMap raster tiles drawn under the roads of a network imported from OSM.
// STUB — implemented by cloud task `.ai/cloud/map-underlay.md`. Keep this public interface.
import type { Camera } from './render';
import type { Network } from './network';

export class Underlay {
  /** User toggle (top bar "Podkład mapy"). */
  enabled = true;

  /** True when the underlay will draw something: enabled and the network has a geographic origin. */
  active(net: Network): boolean {
    return this.enabled && !!net.geo;
  }

  /** Called with the world transform set (units: meters), right after the ground is cleared. */
  drawWorld(_ctx: CanvasRenderingContext2D, _cam: Camera, _net: Network): void {}

  /** Called with the screen transform set (CSS pixels), after everything else — attribution goes here. */
  drawScreen(_ctx: CanvasRenderingContext2D, _cam: Camera, _net: Network): void {}
}
