// Street name labels drawn along roads (names come from OpenStreetMap imports).
// STUB — implemented by cloud task `.ai/cloud/labels-and-render-cache.md`. Keep the public interface.
import type { Camera } from './render';
import type { Network } from './network';

export class Labels {
  enabled = true;
  /** Called with the screen transform set (CSS pixels), after vehicles and signals, before editor overlays' labels. */
  draw(_ctx: CanvasRenderingContext2D, _cam: Camera, _net: Network): void {}
}
