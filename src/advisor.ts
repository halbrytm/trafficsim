// Congestion advisor: finds where and why vehicles wait and suggests changes in plain Polish.
// STUB — implemented by cloud task `.ai/cloud/advisor.md`. Keep the exported signatures.
import type { App } from './main';

/** Called once per simulated second (via `Sim.onSecond`). */
export function sampleAdvisor(_app: App): void {}

/** Renders the advisor panel into `el` (the `#advisor` section); called by the UI ~4×/s. */
export function renderAdvisor(_app: App, _el: HTMLElement): void {}
