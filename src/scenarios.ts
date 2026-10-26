// Built-in starting layouts.
import { Network } from './network';
import { convertOsm } from './osm/convert';
import type { OsmData } from './osm/types';
import gdynia from '../fixtures/osm-gdynia-srodmiescie.json';

export interface Scenario { id: string; name: string; build(net: Network): void }

function gw(net: Network, id: number, rate: number) {
  net.nodes.get(id)!.rate = rate;
}

export const SCENARIOS: Scenario[] = [
  {
    id: 'cross',
    name: 'Skrzyżowanie w centrum',
    build(net) {
      const n = (x: number, y: number) => net.addNode(x, y).id;
      const W = n(-340, 0), E = n(340, 0), N = n(0, -260), S = n(0, 260), C = n(0, 0);
      const r1 = net.addRoad(W, C, 2, 2, 50), r2 = net.addRoad(C, E, 2, 2, 50);
      const r3 = net.addRoad(N, C, 1, 1, 50), r4 = net.addRoad(C, S, 1, 1, 50);
      const c = net.nodes.get(C)!;
      c.control = 'lights';
      c.cw = [r1.id, r2.id, r3.id, r4.id];
      c.pedRate = 90;
      gw(net, W, 560); gw(net, E, 560); gw(net, N, 240); gw(net, S, 240);
    },
  },
  {
    id: 'grid',
    name: 'Siatka ulic (dzielnica)',
    build(net) {
      const xs = [-180, 0, 180], ys = [-160, 0, 160];
      const id: number[][] = [];
      for (let i = 0; i < 3; i++) { id.push([]); for (let j = 0; j < 3; j++) id[i].push(net.addNode(xs[i], ys[j]).id); }
      const art = (i: number, j: number, horiz: boolean) => (horiz ? j === 1 : i === 1);
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
        if (i < 2) { const a = art(i, j, true); net.addRoad(id[i][j], id[i + 1][j], a ? 2 : 1, a ? 2 : 1, 50); }
        if (j < 2) { const a = art(i, j, false); net.addRoad(id[i][j], id[i][j + 1], a ? 2 : 1, a ? 2 : 1, 50); }
      }
      for (let j = 0; j < 3; j++) {
        const big = j === 1;
        const L = net.addNode(-400, ys[j]).id, R = net.addNode(400, ys[j]).id;
        net.addRoad(L, id[0][j], big ? 2 : 1, big ? 2 : 1, 50);
        net.addRoad(id[2][j], R, big ? 2 : 1, big ? 2 : 1, 50);
        gw(net, L, big ? 420 : 150); gw(net, R, big ? 420 : 150);
      }
      for (let i = 0; i < 3; i++) {
        const big = i === 1;
        const T = net.addNode(xs[i], -360).id, B = net.addNode(xs[i], 360).id;
        net.addRoad(T, id[i][0], big ? 2 : 1, big ? 2 : 1, 50);
        net.addRoad(id[i][2], B, big ? 2 : 1, big ? 2 : 1, 50);
        gw(net, T, big ? 420 : 150); gw(net, B, big ? 420 : 150);
      }
      net.nodes.get(id[1][1])!.control = 'lights';
      for (const [i, j] of [[0, 1], [2, 1], [1, 0], [1, 2]]) net.nodes.get(id[i][j])!.control = 'priority';
    },
  },
  {
    id: 'artery',
    name: 'Arteria — zielona fala',
    build(net) {
      const xs = [-420, -210, 0, 210, 420];
      const W = net.addNode(-680, 0).id, E = net.addNode(680, 0).id;
      gw(net, W, 850); gw(net, E, 850);
      let prev = W;
      for (const x of xs) {
        const c = net.addNode(x, 0).id;
        net.addRoad(prev, c, 2, 2, 60);
        prev = c;
        const N = net.addNode(x, -190).id, S = net.addNode(x, 190).id;
        net.addRoad(N, c, 1, 1, 50);
        net.addRoad(c, S, 1, 1, 50);
        gw(net, N, 90); gw(net, S, 90);
        net.nodes.get(c)!.control = 'lights';
      }
      net.addRoad(prev, E, 2, 2, 60);
    },
  },
  {
    id: 'roundabout',
    name: 'Rondo z zebrami',
    build(net) {
      const C = net.addNode(0, 0).id;
      const arms = [[-300, 0], [300, 0], [0, -260], [0, 260]];
      const roads: number[] = [];
      for (const [x, y] of arms) {
        const g = net.addNode(x, y).id;
        gw(net, g, 400);
        roads.push(net.addRoad(g, C, 1, 1, 50).id);
      }
      net.rebuild();
      net.makeRoundabout(C);
      for (const rid of roads) {
        const r = net.roads.get(rid)!;
        const A = net.nodes.get(r.a)!, B = net.nodes.get(r.b)!;
        const len = Math.hypot(B.x - A.x, B.y - A.y);
        net.addCrosswalk(rid, len - 12, 'zebra').pedRate = 100;
      }
    },
  },
  {
    id: 'gdynia',
    name: 'Gdynia — Śródmieście (OSM)',
    build(net) {
      const f = gdynia as unknown as OsmData & { center: { lat: number; lon: number } };
      net.load(convertOsm(f, { lat: f.center.lat, lon: f.center.lon, radius: 500, detail: 'all' }).data);
    },
  },
  {
    id: 'empty',
    name: 'Pusta mapa',
    build() {},
  },
];
