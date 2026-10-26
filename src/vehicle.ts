// Vehicles and driver parameters (Intelligent Driver Model).
import type { Track, DirRoad, Conn, NodeRT } from './network';

export type VKind = 'car' | 'van' | 'truck' | 'bus';

const CAR_COLORS = ['#f2f1ec', '#f2f1ec', '#b9bdc4', '#b9bdc4', '#2b2e33', '#2b2e33', '#5d636c', '#2f5d8a', '#a8312a', '#2f5a45', '#c9b48f', '#27324a', '#7a2e3b', '#d8d2c0'];
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

let VID = 1;

export class Vehicle {
  id = VID++;
  len: number; w: number;
  aMax: number; b: number; T: number; s0: number;
  vf: number; // desired speed factor relative to the speed limit
  pol: number; // MOBIL politeness
  color: string; color2: string;
  adaptive: boolean;

  track!: Track;
  s = 0; v = 0; acc = 0;
  path: DirRoad[] = [];
  pi = 0;
  dest!: NodeRT;
  lost = false;
  nextConn: Conn | null = null;
  committed = false;
  commitSeq = 0;
  commitConn: Conn | null = null;

  x = 0; y = 0; a = 0; px = 0; py = 0; pa = 0;
  lat = 0; // lateral offset while changing lanes (visual)
  lcCool = 0;
  blink = 0;

  t0 = 0; free = 0; stops = 0; moving = true;
  stuck = 0; blockedT = 0; stopT = 0; wrongLaneT = 0;
  ghost = false;
  dead = false;
  why = '';

  constructor(public kind: VKind) {
    switch (kind) {
      case 'car':
        this.len = rnd(4.1, 4.9); this.w = 1.8; this.aMax = rnd(1.6, 2.5); this.b = rnd(2.4, 3.2); this.T = rnd(0.9, 1.4); this.s0 = 1.8;
        this.color = CAR_COLORS[(Math.random() * CAR_COLORS.length) | 0]; this.color2 = '';
        break;
      case 'van':
        this.len = rnd(5.2, 6.0); this.w = 2.0; this.aMax = rnd(1.3, 1.8); this.b = 2.4; this.T = rnd(1.0, 1.5); this.s0 = 2;
        this.color = Math.random() < 0.7 ? '#eceae4' : '#d9d3c3'; this.color2 = '';
        break;
      case 'truck':
        this.len = rnd(10, 13); this.w = 2.5; this.aMax = rnd(0.6, 0.9); this.b = 2.0; this.T = rnd(1.6, 2.0); this.s0 = 3;
        this.color = ['#e9e6dd', '#3d6ea5', '#b23a2e', '#2d4f3b'][(Math.random() * 4) | 0]; this.color2 = '#c9c6bc';
        break;
      default:
        this.len = 12; this.w = 2.55; this.aMax = 0.9; this.b = 2.0; this.T = 1.5; this.s0 = 3;
        this.color = '#c8202f'; this.color2 = '#f2c230';
    }
    this.vf = kind === 'car' ? rnd(0.92, 1.12) : kind === 'van' ? rnd(0.9, 1.05) : rnd(0.85, 0.98);
    this.pol = rnd(0.1, 0.5);
    this.adaptive = Math.random() < 0.5;
  }

  get curDr(): DirRoad { return this.path[this.pi]; }
}

export function pickKind(): VKind {
  const r = Math.random();
  return r < 0.82 ? 'car' : r < 0.91 ? 'van' : r < 0.96 ? 'truck' : 'bus';
}
