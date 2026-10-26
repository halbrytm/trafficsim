// Headless smoke test: runs every built-in scenario plus the OSM fixture import for N simulated seconds
// and fails if traffic gridlocks. Usage: npm run sim:check [-- seconds]
import { readFileSync, readdirSync } from 'node:fs';
import { Network } from '../src/network';
import { Sim, DT } from '../src/sim';
import { SCENARIOS } from '../src/scenarios';
import { convertOsm } from '../src/osm/convert';
import type { OsmData } from '../src/osm/types';

const secs = Number(process.argv[2] ?? 900);
let failed = false;

function run(name: string, build: (net: Network) => void) {
  const net = new Network();
  build(net);
  net.rebuild();
  const sim = new Sim(net);
  sim.reset();
  const t0 = performance.now();
  for (let i = 0; i < secs / DT; i++) sim.step(DT);
  const L = sim.live;
  const removedShare = L.trips + L.removed > 0 ? L.removed / (L.trips + L.removed) : 0;
  const ok = removedShare <= 0.02 && L.trips > 0;
  if (!ok) failed = true;
  console.log(
    `${ok ? 'OK  ' : 'FAIL'} ${name.padEnd(30)} ${(performance.now() - t0).toFixed(0).padStart(5)} ms  veh=${L.veh} trips=${L.trips} ` +
      `flow=${L.flow.toFixed(0)}% delay=${L.delay.toFixed(0)}s removed=${L.removed} (${(removedShare * 100).toFixed(1)}%) backlog=${L.backlog}`,
  );
}

for (const sc of SCENARIOS) if (sc.id !== 'empty') run(sc.id, (net) => sc.build(net));

for (const file of readdirSync(new URL('../fixtures/', import.meta.url)).filter((f) => f.startsWith('osm-')).sort()) {
  const fx = JSON.parse(readFileSync(new URL(`../fixtures/${file}`, import.meta.url), 'utf8')) as OsmData & { center: { lat: number; lon: number }; radius: number };
  const radius = Math.min(500, fx.radius);
  for (const detail of ['main', 'all'] as const) {
    run(`${file.slice(4, -5)} ${detail}`, (net) => {
      net.load(convertOsm(fx, { lat: fx.center.lat, lon: fx.center.lon, radius, detail }).data);
    });
  }
}
process.exit(failed ? 1 : 0);
