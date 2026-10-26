// Microscopic traffic simulation.
//  - longitudinal: Intelligent Driver Model (IDM) with look-ahead across lanes and intersection paths
//  - lateral: MOBIL lane changing (mandatory for route, discretionary for speed, keep-right bias)
//  - intersections: gap acceptance with right-of-way rules, signals, conflict zones, don't-block-the-box
//  - pedestrians on zebra / signalised crossings, Polish rule: drivers yield to pedestrians waiting at a zebra
import { Pose } from './geom';
import { Network, Track, Lane, Conn, NodeRT, CwZone, CrosswalkRT, DirRoad, LANE_W, Conflict } from './network';
import { Vehicle, pickKind } from './vehicle';
import { Router } from './router';

export const DT = 0.1;

export interface TripRec { t: number; travel: number; free: number; stops: number }
export interface Sample { t: number; veh: number; flow: number; delay: number; thr: number; speed: number }
export interface LiveStats {
  veh: number; stopped: number; speed: number; flow: number; backlog: number;
  thr: number; delay: number; stops: number; ratio: number; pedWait: number; removed: number; dropped: number; trips: number;
}

function insertSorted(arr: Vehicle[], v: Vehicle) {
  let i = arr.length;
  while (i > 0 && arr[i - 1].s < v.s) i--;
  arr.splice(i, 0, v);
}
function removeFrom(arr: Vehicle[], v: Vehicle) {
  const i = arr.indexOf(v);
  if (i >= 0) arr.splice(i, 1);
}

export class Sim {
  vehicles: Vehicle[] = [];
  time = 0;
  stepN = 0;
  seq = 0;
  router: Router;
  demandMul = 1;
  pedMul = 1;
  trips: TripRec[] = [];
  samples: Sample[] = [];
  flowEma = 1;
  speedEma = 0;
  removedGrid = 0;
  dropped = 0;
  pedWaitEma = 0;
  pedCount = 0;
  totalTrips = 0;
  live: LiveStats = { veh: 0, stopped: 0, speed: 0, flow: 100, backlog: 0, thr: 0, delay: 0, stops: 0, ratio: 1, pedWait: 0, removed: 0, dropped: 0, trips: 0 };
  /** Vehicles that entered each movement, keyed `${nodeId}:${move}`, since `countStart` (sim time). */
  moveCounts = new Map<string, number>();
  countStart = 0;
  /** Callbacks run once per simulated second, after statistics are updated. */
  onSecond: (() => void)[] = [];
  private P: Pose = { x: 0, y: 0, a: 0 };
  why = '';
  private lastSample = 0;

  constructor(public net: Network) {
    this.router = new Router(net);
    this.onRebuild();
  }

  // ------------------------------------------------------------------ lifecycle
  reset() {
    for (const v of this.vehicles) removeFrom(v.track.vehicles, v);
    this.vehicles = [];
    for (const cw of this.net.crosswalks) { cw.peds = []; cw.sig = 'G'; cw.sigT = 0; }
    for (const g of this.net.gateways) g.pending = [];
    for (const dr of this.net.drs) dr.ema = dr.speed;
    this.trips = []; this.samples = []; this.time = 0; this.stepN = 0; this.lastSample = 0;
    this.moveCounts.clear(); this.countStart = 0;
    this.flowEma = 1; this.removedGrid = 0; this.dropped = 0; this.pedWaitEma = 0; this.pedCount = 0; this.totalTrips = 0;
    this.syncSignals();
    this.router.recompute();
  }

  syncSignals() {
    for (const n of this.net.nn.values()) if (n.signal && n.d.program?.mode === 'fixed') n.signal.sync(this.time);
  }

  /** Re-link vehicles to freshly rebuilt network geometry. */
  onRebuild() {
    const net = this.net;
    const drByKey = new Map<string, DirRoad>();
    for (const dr of net.drs) drByKey.set(dr.key, dr);
    const keep: Vehicle[] = [];
    for (const v of this.vehicles) {
      const t = net.tracks.get(v.track.key);
      const dest = net.nn.get(v.dest.d.id);
      if (!t || !dest || !dest.gateway) continue;
      const path: DirRoad[] = [];
      for (let i = 0; i < v.path.length; i++) {
        const d = drByKey.get(v.path[i].key);
        if (!d) break;
        if (i > 0 && !path[i - 1].succ.includes(d)) break;
        path.push(d);
      }
      if (t.isLane) {
        const lane = t as Lane;
        if (path[v.pi] !== lane.dr) { v.path = [lane.dr]; v.pi = 0; } else { v.path = path.slice(0, v.pi + 2); }
      } else {
        const c = t as Conn;
        if (path[v.pi] !== c.from.dr || path[v.pi + 1] !== c.to.dr) { v.path = [c.from.dr, c.to.dr]; v.pi = 0; } else v.path = path.slice(0, v.pi + 2);
      }
      v.track = t;
      v.s = Math.min(v.s, t.length);
      v.dest = dest;
      v.nextConn = null; v.committed = false; v.commitConn = null;
      keep.push(v);
    }
    for (const v of this.vehicles) if (!keep.includes(v)) removeFrom(v.track.vehicles, v);
    this.vehicles = keep;
    for (const t of net.tracks.values()) t.vehicles = [];
    for (const v of keep) insertSorted(v.track.vehicles, v);
    this.router.recompute();
    for (const v of keep) this.extendPath(v);
    this.syncSignals();
  }

  /** Measured flow of a movement in vehicles/hour (0 until at least a minute has been observed). */
  moveRate(nodeId: number, move: string): number {
    const span = this.time - this.countStart;
    if (span < 60) return 0;
    return ((this.moveCounts.get(`${nodeId}:${move}`) ?? 0) / span) * 3600;
  }

  // ------------------------------------------------------------------ main step
  step(dt: number) {
    this.time += dt;
    this.stepN++;
    const net = this.net;
    if (this.router.version !== net.version || this.stepN % 30 === 0) this.router.recompute();

    for (const node of net.nn.values()) {
      if (node.signal) node.signal.step(dt, (i) => this.phaseDemand(node, i, 90), (i) => this.phaseDemand(node, i, 35));
    }
    this.stepPeds(dt);

    const vs = this.vehicles;
    for (const v of vs) {
      if (v.track.isLane) {
        const lane = v.track as Lane;
        const nx = v.path[v.pi + 1];
        v.nextConn = nx ? lane.connByOut.get(nx) ?? null : null;
        if (v.committed && v.commitConn !== v.nextConn) { v.committed = false; v.commitConn = null; }
      }
    }
    for (const v of vs) v.acc = this.computeAcc(v, dt);
    for (const v of vs) if (v.track.isLane && (v.id + this.stepN) % 5 === 0) this.tryLaneChange(v);
    for (const v of vs) this.integrate(v, dt);
    if (vs.some((v) => v.dead)) this.vehicles = vs.filter((v) => !v.dead);
    this.spawn(dt);
    for (const v of this.vehicles) this.updatePose(v, false);
    if (this.stepN % 10 === 0) {
      this.secondly();
      for (const f of this.onSecond) f();
    }
  }

  // ------------------------------------------------------------------ longitudinal model
  private idm(v: Vehicle, gap: number, vl: number, v0: number): number {
    const ss = v.s0 + Math.max(0, v.v * v.T + (v.v * (v.v - vl)) / (2 * Math.sqrt(v.aMax * v.b)));
    const r = ss / Math.max(gap, 0.05);
    let free = 1 - Math.pow(v.v / Math.max(v0, 0.1), 4);
    if (free < -v.b / v.aMax) free = -v.b / v.aMax;
    return v.aMax * (free - r * r);
  }
  private idmFree(v: Vehicle, v0: number): number {
    let free = 1 - Math.pow(v.v / Math.max(v0, 0.1), 4);
    if (free < -v.b / v.aMax) free = -v.b / v.aMax;
    return v.aMax * free;
  }

  private computeAcc(v: Vehicle, dt: number): number {
    const look = Math.max(55, v.v * 6 + 30);
    const sq = 2 * Math.sqrt(v.aMax * v.b);
    let v0 = v.track.speed * (v.track.isLane ? v.vf : Math.min(1, v.vf));
    let inter = 0;
    let why = '';
    const follow = (gap: number, vl: number, w = 'lead') => {
      const ss = v.s0 + Math.max(0, v.v * v.T + (v.v * (v.v - vl)) / sq);
      const r = ss / Math.max(gap, 0.05);
      if (r * r > inter) { inter = r * r; why = w; }
    };
    const stop = (d: number, w: string) => follow(d + v.s0 - 0.3, 0, w);

    let t: Track = v.track;
    let base = -v.s;
    let pi = v.pi;
    let first = true;
    let leaderFound = false;
    let firstLead: Vehicle | undefined;
    let atLine = false;

    for (let guard = 0; guard < 8; guard++) {
      if (!leaderFound) {
        let lead: Vehicle | undefined;
        if (first) {
          const idx = t.vehicles.indexOf(v);
          lead = idx > 0 ? t.vehicles[idx - 1] : undefined;
          firstLead = lead;
        } else lead = t.vehicles[t.vehicles.length - 1];
        if (lead) { follow(base + lead.s - lead.len, lead.v); leaderFound = true; }
      }
      if (!t.isLane) {
        for (const sib of (t as Conn).siblings) {
          const w = sib.vehicles[sib.vehicles.length - 1];
          if (w && w !== v && w.s - w.len < 3 && base + w.s > 0) follow(base + w.s - w.len, w.v, 'sib');
        }
      }
      if (!first) {
        if (base > look) break;
        const vt = t.speed * (t.isLane ? v.vf : Math.min(1, v.vf));
        const va = Math.sqrt(vt * vt + 2 * v.b * 0.55 * Math.max(0, base));
        if (va < v0) v0 = va;
      }

      if (t.isLane) {
        const lane = t as Lane;
        for (const z of lane.cwZones) {
          const dz = base + z.s0;
          if (dz < 0) continue;
          if (dz > look) break;
          if (this.cwBlocks(z, v, dz)) stop(dz - 0.5, 'ped');
          else if (first && firstLead && firstLead.v < 2) {
            const rear = firstLead.s - firstLead.len;
            if (rear > z.s0 && rear < z.s1 + v.len + 1.5) stop(dz - 0.5, 'cwqueue');
          }
        }
        if (lane.dr.to.gateway) break;
        const nx = v.path[pi + 1];
        const conn = first ? v.nextConn : nx ? lane.connByOut.get(nx) ?? null : null;
        if (!conn) {
          if (first) stop(base + lane.length - 0.5, 'noconn');
          break;
        }
        const node = lane.dr.to;
        const dStop = base + lane.stopS;
        const dConn = base + lane.length;
        const decide = (v.v * v.v) / (2 * 1.6) + 14;
        if (first) {
          if (node.d.control === 'allstop') {
            if (v.v < 0.3 && dStop < 4 && !v.committed) { if (v.stopT === 0) v.stopT = this.time; }
            else if (v.v > 2) v.stopT = 0;
          }
          if (!v.committed) {
            if (dStop < decide) {
              if (!node.gated && !node.signal) this.commit(v, conn);
              else if (this.canGo(v, conn, dStop, dConn)) this.commit(v, conn);
              else { stop(Math.max(dStop, 0), 'gate:' + this.why); atLine = true; break; }
            }
          } else if (node.signal && dStop > 0.5) {
            const st = node.signal.stateOf(conn.move);
            if (st !== 'G' && (v.v * v.v) / (2 * dStop) < 3.0) {
              v.committed = false; v.commitConn = null;
              stop(dStop, 'red'); atLine = true; break;
            }
          }
        } else if (node.gated && dStop > 0 && dStop < decide) {
          if (!this.canGo(v, conn, dStop, dConn)) { stop(dStop, 'gate2'); break; }
        }
        base += lane.length;
        t = conn;
        first = false;
        continue;
      }

      const c = t as Conn;
      if (!v.ghost && (first || (v.committed && v.commitConn === c))) {
        for (const cf of c.conflicts) {
          const dz = base + cf.s0;
          if (dz < 0.2 || dz > look) continue;
          if (this.mustYield(v, cf, dz, c)) stop(dz - 0.8, 'yield');
        }
      }
      base += c.length;
      t = c.to;
      pi += 1;
      first = false;
    }

    // waiting bookkeeping (used by gap acceptance of others)
    if (atLine && v.v < 0.3) {
      const st = v.nextConn && v.nextConn.node.signal ? v.nextConn.node.signal.stateOf(v.nextConn.move) : 'G';
      v.blockedT = st === 'G' ? v.blockedT + dt : 0;
    } else v.blockedT = 0;

    v.why = why;
    let free = 1 - Math.pow(v.v / Math.max(v0, 0.1), 4);
    if (free < -v.b / v.aMax) free = -v.b / v.aMax;
    const a = v.aMax * (free - inter);
    return a < -9 ? -9 : a;
  }

  private commit(v: Vehicle, conn: Conn) {
    v.committed = true;
    v.commitConn = conn;
    v.commitSeq = ++this.seq;
  }

  private tReach(w: Vehicle, d: number, vmax: number): number {
    if (d <= 0) return 0;
    const v0 = w.v, a = Math.max(0.5, w.aMax * 0.85);
    if (v0 >= vmax) return d / Math.max(v0, 0.1);
    const t1 = (vmax - v0) / a, d1 = v0 * t1 + 0.5 * a * t1 * t1;
    if (d1 >= d) return (-v0 + Math.sqrt(v0 * v0 + 2 * a * d)) / a;
    return t1 + (d - d1) / vmax;
  }

  /** Free road behind the exit of `conn`, following the vehicle's planned path across short segments. */
  private spaceAhead(v: Vehicle, conn: Conn): number {
    const need = v.len + 2;
    let lane = conn.to;
    let base = 0;
    let pi = v.pi + 2;
    let reserved = 0;
    for (const c of lane.inConns) for (const w of c.vehicles) reserved += w.len + 2;
    for (let guard = 0; guard < 4; guard++) {
      const last = lane.vehicles[lane.vehicles.length - 1];
      if (last) return base + last.s - last.len + (last.v > 3 ? last.v * 1.5 : 0) - reserved;
      base += lane.length;
      if (base - reserved >= need || lane.dr.to.gateway) return base + 50 - reserved;
      const nx = v.path[pi];
      const c2 = nx ? lane.connByOut.get(nx) : undefined;
      if (!c2) return base + 50 - reserved;
      const w = c2.vehicles[c2.vehicles.length - 1];
      if (w) return base + w.s - w.len - reserved;
      base += c2.length;
      lane = c2.to;
      pi++;
    }
    return base - reserved;
  }

  /** Gap acceptance when approaching an intersection. */
  private canGo(v: Vehicle, conn: Conn, dStop: number, dConn: number): boolean {
    const node = conn.node;
    const sig = node.signal;
    if (sig) {
      const st = sig.stateOf(conn.move);
      if (st === 'R') { this.why = 'f1'; return false; }
      if (st === 'Y') return dStop < 1 || (v.v * v.v) / (2 * Math.max(dStop, 0.1)) > 3.2;
    }
    const allstop = node.d.control === 'allstop';
    if (allstop && (v.stopT === 0 || this.time - v.stopT < 1.2)) { this.why = 'f2'; return false; }
    const mainFlow = node.d.control === 'priority' && node.d.main.includes(conn.from.dr.road.d.id) && node.d.main.includes(conn.to.dr.road.d.id);
    if (node.gated && !mainFlow && this.spaceAhead(v, conn) < v.len + 1.5) { this.why = 'f3'; return false; }
    // permissive left on green: pull forward into the junction and wait there (one vehicle at a time)
    const pullForward = !!sig && conn.turn === 'L' && conn.vehicles.length === 0;
    for (const cf of conn.conflicts) {
      const o = cf.other;
      const myIn = this.tReach(v, dConn + cf.s0, conn.speed);
      const myOut = this.tReach(v, dConn + cf.s1 + v.len, conn.speed);
      const clear = (wIn: number, wOut: number) => myOut + 0.8 < wIn || wOut + 0.3 < myIn;
      for (const w of o.vehicles) {
        if (w.s - w.len > cf.os1) continue;
        const wv = Math.max(w.v, 0.8);
        const wIn = w.s >= cf.os0 ? 0 : (cf.os0 - w.s) / wv;
        const wOut = (cf.os1 + w.len - w.s) / wv;
        if (cf.prio > 0 && w.s < cf.os0 - 0.5 && !this.cannotStop(w, cf.os0 - w.s)) continue; // it will yield to us
        if (pullForward && cf.prio < 0 && cf.s0 > 5) continue;
        if (!clear(wIn, wOut)) { this.why = 'f4'; return false; }
      }
      const ol = o.from;
      for (let k = 0, n = Math.min(ol.vehicles.length, 5); k < n; k++) {
        const w = ol.vehicles[k];
        const dw = ol.length - w.s;
        if (dw > 110) break;
        const wCommitted = w.committed && w.commitConn === o;
        // a stopped vehicle at the head of the lane holds back everything behind it
        if (w.v < 0.5 && !wCommitted && (w.blockedT > 0.5 || w.nextConn !== o || dw > 4)) break;
        if (w.nextConn !== o) continue;
        if (cf.prio > 0) {
          // we have right of way: only a committed vehicle that can no longer stop matters
          if (wCommitted && this.cannotStop(w, dw + cf.os0)) {
            if (!clear(this.tReach(w, dw + cf.os0, o.speed), this.tReach(w, dw + cf.os1 + w.len, o.speed))) { this.why = 'f5'; return false; }
          }
          continue;
        }
        if (cf.prio < 0) {
          if (sig && sig.stateOf(o.move) === 'R') continue;
          if (w.blockedT > 2.5) continue;
          if (pullForward && cf.s0 > 5) continue;
          const wIn = w.v > 1 ? (dw + cf.os0) / w.v : this.tReach(w, dw + cf.os0, o.speed);
          if (wIn < myOut + 1.8) { this.why = 'f6'; return false; }
          continue;
        }
        if (wCommitted) {
          if (!clear(this.tReach(w, dw + cf.os0, o.speed), this.tReach(w, dw + cf.os1 + w.len, o.speed))) { this.why = 'f7'; return false; }
        } else if (allstop && w.stopT > 0 && w.stopT < v.stopT) { this.why = 'f8'; return false; }
      }
    }
    return true;
  }

  private cannotStop(w: Vehicle, d: number): boolean {
    return d < (w.v * w.v) / (2 * 4) + 1;
  }

  /** Inside the junction: yield at a conflict zone according to right of way, occupancy and arrival order. */
  private mustYield(v: Vehicle, cf: Conflict, dz: number, c: Conn): boolean {
    const o = cf.other;
    const myOut = this.tReach(v, dz + (cf.s1 - cf.s0) + v.len, c.speed);
    for (const w of o.vehicles) {
      if (w === v || w.s - w.len > cf.os1) continue;
      if (w.s > cf.os0 - 0.3) return true;
      if (w.v < 0.5 && w.stuck > 2) continue;
      const wIn = this.tReach(w, cf.os0 - w.s, o.speed);
      if (cf.prio < 0 || w.ghost || (cf.prio === 0 && w.commitSeq < v.commitSeq)) {
        if (wIn < myOut + 0.6) return true;
      } else if (this.cannotStop(w, cf.os0 - w.s) && wIn < myOut) return true;
    }
    const ol = o.from;
    const sig = c.node.signal;
    for (let k = 0, n = Math.min(ol.vehicles.length, 4); k < n; k++) {
      const w = ol.vehicles[k];
      const dw = ol.length - w.s + cf.os0;
      if (dw > 120) break;
      const wCommitted = w.committed && w.commitConn === o;
      if (w.v < 0.5 && !wCommitted && (w.blockedT > 0.5 || w.nextConn !== o || dw - cf.os0 > 4)) break;
      if (w.nextConn !== o) continue;
      if (w.v < 0.5 && w.stuck > 2) continue;
      if (cf.prio < 0) {
        if (sig && sig.stateOf(o.move) === 'R' && !wCommitted) continue;
        if (w.blockedT > 2.5) continue;
        const wIn = w.v > 1 ? dw / w.v : this.tReach(w, dw, o.speed);
        if (wIn < myOut + 1.0) return true;
      } else if (wCommitted && ((cf.prio === 0 && w.commitSeq < v.commitSeq) || this.cannotStop(w, dw))) {
        if (this.tReach(w, dw, o.speed) < myOut + 0.6) return true;
      }
    }
    return false;
  }

  // ------------------------------------------------------------------ crosswalks
  private zebraLike(cw: CrosswalkRT) {
    return cw.kind === 'zebra' || (cw.kind === 'node' && !cw.node?.signal);
  }

  private cwBlocks(z: CwZone, v: Vehicle, dz: number): boolean {
    const cw = z.cw;
    const cs = cw.carSignal();
    if (cs === 'R') return true;
    if (cs === 'Y' && dz > 1 && (v.v * v.v) / (2 * dz) < 3.2) return true;
    const lo = z.off - LANE_W / 2, hi = z.off + LANE_W / 2;
    const zebra = this.zebraLike(cw);
    for (const p of cw.peds) {
      if (p.state === 1) {
        if (p.dir > 0 ? p.u > lo - 3.5 && p.u < hi + 0.8 : p.u < hi + 3.5 && p.u > lo - 0.8) return true;
      } else if (zebra) {
        // pedestrian waiting at the kerb: yield if we can stop comfortably
        const limit = v.acc < -0.3 ? 5 : 2.2;
        if (dz > 0.5 && (v.v * v.v) / (2 * dz) < limit) return true;
      }
    }
    return false;
  }

  private zoneSafe(z: CwZone): boolean {
    const lane = z.lane;
    for (const w of lane.vehicles) {
      if (w.s - w.len > z.s1) continue;
      if (w.s >= z.s0 - 0.2) return false;
      const d = z.s0 - w.s;
      return !(w.v > 0.5 && d < (w.v * w.v) / 6 + w.v * 0.8 + 2);
    }
    for (const c of lane.inConns) {
      for (const w of c.vehicles) {
        const d = c.length - w.s + z.s0;
        if (w.v > 0.5 && d < (w.v * w.v) / 6 + w.v * 0.8 + 2) return false;
      }
    }
    return true;
  }

  private pedCanStart(cw: CrosswalkRT): boolean {
    if (cw.kind === 'signal') return cw.sig === 'W';
    if (cw.kind === 'node' && cw.node?.signal) return cw.node.signal.redTimeForRoad(cw.road.d.id) > cw.crossLen / 1.25 + 1;
    for (const z of cw.zones) if (!this.zoneSafe(z)) return false;
    return true;
  }

  private stepPeds(dt: number) {
    for (const cw of this.net.crosswalks) {
      const rate = (cw.pedRate * this.pedMul) / 3600;
      if (rate > 0 && Math.random() < rate * dt) {
        const side = Math.random() < 0.5;
        const waiting = cw.peds.filter((p) => p.state === 0 && p.dir === (side ? -1 : 1)).length;
        if (waiting < 10) {
          cw.peds.push({
            u: side ? cw.uMax + 0.3 : cw.uMin - 0.3, dir: side ? -1 : 1, spd: 1.05 + Math.random() * 0.55,
            state: 0, along: (Math.random() - 0.5) * 2.8, t0: this.time, delay: 0.4 + Math.random() * 1.2,
          });
        }
      }
      if (cw.kind === 'signal') this.stepCwSignal(cw, dt);
      if (!cw.peds.length) continue;
      const can = cw.peds.some((p) => p.state === 0) ? this.pedCanStart(cw) : false;
      for (let i = cw.peds.length - 1; i >= 0; i--) {
        const p = cw.peds[i];
        if (p.state === 0) {
          if (can) {
            p.delay -= dt;
            if (p.delay <= 0) {
              p.state = 1;
              this.pedWaitEma = this.pedCount === 0 ? this.time - p.t0 : this.pedWaitEma * 0.95 + (this.time - p.t0) * 0.05;
              this.pedCount++;
            }
          }
        } else {
          p.u += p.dir * p.spd * dt;
          if (p.dir > 0 ? p.u > cw.uMax + 0.4 : p.u < cw.uMin - 0.4) cw.peds.splice(i, 1);
        }
      }
    }
  }

  private stepCwSignal(cw: CrosswalkRT, dt: number) {
    cw.sigT += dt;
    const cross = cw.crossLen / 1.2;
    const go = (s: CrosswalkRT['sig']) => { cw.sig = s; cw.sigT = 0; };
    switch (cw.sig) {
      case 'G': if (cw.sigT >= cw.minGreen && cw.peds.some((p) => p.state === 0)) go('Y'); break;
      case 'Y': if (cw.sigT >= 3) go('AR'); break;
      case 'AR': if (cw.sigT >= 1.5) go('W'); break;
      case 'W': if (cw.sigT >= Math.max(7, cross * 0.6)) go('FL'); break;
      case 'FL': if (cw.sigT >= cross + 1 || (cw.sigT > 2 && !cw.peds.some((p) => p.state === 1))) go('G'); break;
    }
  }

  // ------------------------------------------------------------------ lane changes (MOBIL)
  private tryLaneChange(v: Vehicle) {
    const lane = v.track as Lane;
    const dr = lane.dr;
    const n = dr.lanes.length;
    if (n < 2 || v.lcCool > 0) return;
    const distEnd = lane.length - v.s;
    if (distEnd < 5 || v.s < v.len + 1) return;
    const nx = v.path[v.pi + 1];
    const desired = nx ? dr.lanesTo.get(nx) : undefined;
    let mand = 0;
    if (desired && !desired.includes(lane.index)) {
      let bj = desired[0];
      for (const j of desired) if (Math.abs(j - lane.index) < Math.abs(bj - lane.index)) bj = j;
      mand = bj > lane.index ? 1 : -1;
      v.wrongLaneT += 0.5;
    } else v.wrongLaneT = 0;
    const dirs = mand ? [mand] : distEnd > 45 ? [1, -1] : [];
    const relaxed = mand !== 0 && (v.wrongLaneT > 4 || distEnd < 30);
    for (const d of dirs) {
      const j = lane.index + d;
      if (j < 0 || j >= n) continue;
      if (!mand && desired && !desired.includes(j)) continue;
      const nl = dr.lanes[j];
      let lead: Vehicle | null = null, fol: Vehicle | null = null;
      for (const w of nl.vehicles) {
        if (w.s >= v.s) lead = w;
        else { fol = w; break; }
      }
      const gapL = lead ? lead.s - lead.len - v.s : Infinity;
      const gapF = fol ? v.s - v.len - fol.s : Infinity;
      const minGap = relaxed ? 0.6 : 1.2;
      if (gapL < minGap || gapF < minGap) continue;
      const v0n = nl.speed * v.vf;
      const aNew = lead ? this.idm(v, gapL, lead.v, v0n) : this.idmFree(v, v0n);
      const aFolNew = fol ? this.idm(fol, gapF, v.v, nl.speed * fol.vf) : 0;
      const bSafe = mand ? (relaxed ? 6 : 4) : 2.5;
      if (aFolNew < -bSafe || aNew < -bSafe) continue;
      if (!mand) {
        const idx = lane.vehicles.indexOf(v);
        const curLead = idx > 0 ? lane.vehicles[idx - 1] : null;
        const oldFol = lane.vehicles[idx + 1] ?? null;
        const v0 = lane.speed * v.vf;
        const aCur = curLead ? this.idm(v, curLead.s - curLead.len - v.s, curLead.v, v0) : this.idmFree(v, v0);
        const aFolOld = fol ? (lead ? this.idm(fol, lead.s - lead.len - fol.s, lead.v, nl.speed * fol.vf) : this.idmFree(fol, nl.speed * fol.vf)) : 0;
        const aOFold = oldFol ? this.idm(oldFol, v.s - v.len - oldFol.s, v.v, lane.speed * oldFol.vf) : 0;
        const aOFnew = oldFol ? (curLead ? this.idm(oldFol, curLead.s - curLead.len - oldFol.s, curLead.v, lane.speed * oldFol.vf) : this.idmFree(oldFol, lane.speed * oldFol.vf)) : 0;
        const inc = aNew - aCur + v.pol * (aFolNew - aFolOld + aOFnew - aOFold) + (d > 0 ? 0.12 : -0.12);
        if (inc < 0.4) continue;
      }
      removeFrom(lane.vehicles, v);
      insertSorted(nl.vehicles, v);
      v.track = nl;
      v.lat += lane.offset - nl.offset;
      v.lcCool = mand ? 1.5 : 6;
      v.committed = false; v.commitConn = null;
      v.blink = d;
      v.nextConn = nx ? nl.connByOut.get(nx) ?? null : null;
      return;
    }
  }

  // ------------------------------------------------------------------ movement
  private integrate(v: Vehicle, dt: number) {
    const a = v.acc;
    let nv = v.v + a * dt;
    let ds: number;
    if (nv < 0) { ds = v.v > 0 && a < 0 ? (-v.v * v.v) / (2 * a) : 0; nv = 0; }
    else ds = v.v * dt + 0.5 * a * dt * dt;
    v.v = nv;
    if (ds > 0) v.s += ds;
    if (v.lat !== 0) {
      const st = 1.25 * dt;
      v.lat = Math.abs(v.lat) <= st ? 0 : v.lat - Math.sign(v.lat) * st;
    }
    if (v.lcCool > 0) v.lcCool -= dt;
    if (v.v < 0.3) {
      v.stuck += dt;
      if (v.moving) { v.moving = false; v.stops++; }
    } else {
      v.stuck = 0;
      if (v.v > 3) v.moving = true;
    }

    while (v.s > v.track.length) {
      const t = v.track;
      if (t.isLane) {
        const lane = t as Lane;
        if (lane.dr.to.gateway) { this.finish(v); return; }
        const c = v.nextConn;
        if (!c) { v.s = lane.length; v.v = 0; break; }
        if (!v.committed) this.commit(v, c);
        this.moveTo(v, c, v.s - lane.length);
      } else {
        const c = t as Conn;
        this.moveTo(v, c.to, v.s - c.length);
        v.pi++;
        v.committed = false; v.commitConn = null; v.ghost = false; v.stopT = 0; v.blockedT = 0;
        this.onEnterLane(v);
      }
    }

    if (v.track.isLane) {
      const lane = v.track as Lane;
      if (!v.nextConn && !lane.dr.to.gateway && v.stuck > 4 && lane.length - v.s < 10) this.rerouteFromLane(v, lane);
    }
    // failsafe against circular waiting at conflict zones (e.g. a full median between two carriageways)
    if (v.stuck > 25 && (!v.track.isLane || v.why === 'yield')) v.ghost = true;
    if (v.stuck > 180) { this.remove(v); this.removedGrid++; }
  }

  private moveTo(v: Vehicle, t: Track, s: number) {
    if (!t.isLane) {
      const c = t as Conn;
      const key = `${c.node.d.id}:${c.move}`;
      this.moveCounts.set(key, (this.moveCounts.get(key) ?? 0) + 1);
    }
    removeFrom(v.track.vehicles, v);
    v.track = t;
    v.s = s;
    insertSorted(t.vehicles, v);
    v.free += t.length / t.speed;
  }

  private onEnterLane(v: Vehicle) {
    const cur = v.path[v.pi];
    v.wrongLaneT = 0;
    if (v.adaptive && cur.length > 60 && !cur.to.gateway) {
      const best = this.router.next(cur, v.dest, v.id);
      if (best && best !== v.path[v.pi + 1]) { v.path.length = v.pi + 1; v.path.push(best); }
    }
    v.path.length = Math.min(v.path.length, v.pi + 2);
    this.extendPath(v);
  }

  private rerouteFromLane(v: Vehicle, lane: Lane) {
    const cur = lane.dr;
    let nx = this.router.next(cur, v.dest, v.id, [lane.index]);
    if (!nx && lane.conns.length) nx = lane.conns[0].to.dr;
    if (!nx) { this.remove(v); this.removedGrid++; return; }
    v.path.length = v.pi + 1;
    v.path.push(nx);
    this.extendPath(v);
    v.stuck = 0;
  }

  private extendPath(v: Vehicle) {
    let guard = 0;
    while (v.path.length < v.pi + 3 && guard++ < 5) {
      const last = v.path[v.path.length - 1];
      if (last.to.gateway) break;
      let nx = this.router.next(last, v.dest, v.id);
      if (!nx) {
        const alt = this.net.gateways.filter((g) => g.incoming.length && this.router.costToGo(g, last) < Infinity);
        if (alt.length) {
          v.dest = alt[(Math.random() * alt.length) | 0];
          nx = this.router.next(last, v.dest, v.id);
        }
        if (!nx) nx = last.succ[0] ?? null;
      }
      if (!nx) break;
      v.path.push(nx);
    }
  }

  private finish(v: Vehicle) {
    const travel = this.time - v.t0;
    this.trips.push({ t: this.time, travel, free: v.free, stops: v.stops });
    this.totalTrips++;
    this.remove(v);
  }

  private remove(v: Vehicle) {
    removeFrom(v.track.vehicles, v);
    v.dead = true;
  }

  updatePose(v: Vehicle, init: boolean) {
    const P = this.P;
    v.track.path.pose(v.s - v.len / 2, P);
    let x = P.x, y = P.y;
    if (v.lat !== 0) { x += -Math.sin(P.a) * v.lat; y += Math.cos(P.a) * v.lat; }
    if (init) { v.px = x; v.py = y; v.pa = P.a; }
    else { v.px = v.x; v.py = v.y; v.pa = v.a; }
    v.x = x; v.y = y; v.a = P.a;
    // indicators
    if (v.lat !== 0) return;
    if (v.track.isLane) {
      const c = v.nextConn;
      v.blink = c && v.track.length - v.s < 45 ? (c.turn === 'L' ? -1 : c.turn === 'R' ? 1 : 0) : 0;
    } else {
      const c = v.track as Conn;
      v.blink = c.turn === 'L' ? -1 : c.turn === 'R' ? 1 : 0;
    }
  }

  // ------------------------------------------------------------------ demand
  private spawn(dt: number) {
    for (const g of this.net.gateways) {
      if (!g.outgoing.length) continue;
      const rate = (g.d.rate * this.demandMul) / 3600;
      if (rate > 0 && Math.random() < rate * dt) {
        const dest = this.pickDest(g);
        if (dest) {
          if (g.pending.length < 80) g.pending.push({ dest, t: this.time });
          else this.dropped++;
        }
      }
      if (g.pending.length) this.tryInsert(g);
    }
  }

  private pickDest(g: NodeRT): NodeRT | null {
    const start = g.outgoing[0];
    let total = 0;
    const cand: NodeRT[] = [];
    for (const x of this.net.gateways) {
      if (x === g || !x.incoming.length) continue;
      if (this.router.costToGo(x, start) === Infinity) continue;
      cand.push(x);
      total += Math.max(20, x.d.rate);
    }
    let r = Math.random() * total;
    for (const x of cand) {
      r -= Math.max(20, x.d.rate);
      if (r <= 0) return x;
    }
    return cand[cand.length - 1] ?? null;
  }

  private tryInsert(g: NodeRT) {
    const dr = g.outgoing[0];
    const trip = g.pending[0];
    const v = new Vehicle(pickKind());
    v.dest = trip.dest;
    v.path = [dr];
    v.pi = 0;
    this.extendPath(v);
    const nx = v.path[1];
    const pref = nx ? dr.lanesTo.get(nx) : undefined;
    let best: Lane | null = null, bs = -Infinity;
    for (const lane of dr.lanes) {
      const last = lane.vehicles[lane.vehicles.length - 1];
      let space = last ? last.s - last.len : lane.length + 30;
      if (pref && pref.includes(lane.index)) space += 8;
      if (space > bs) { bs = space; best = lane; }
    }
    if (!best) return;
    const last = best.vehicles[best.vehicles.length - 1];
    const space = last ? last.s - last.len : Infinity;
    if (space < v.len + v.s0 + 4) return;
    g.pending.shift();
    v.track = best;
    v.s = v.len;
    const vmax = dr.speed * 0.85;
    v.v = last ? Math.max(0, Math.min(vmax, last.v + 1, Math.sqrt(Math.max(0, 2 * v.b * (space - v.len - v.s0))))) : vmax;
    v.t0 = trip.t;
    v.free = best.length / best.speed;
    insertSorted(best.vehicles, v);
    this.vehicles.push(v);
    this.updatePose(v, true);
  }

  phaseDemand(node: NodeRT, i: number, range: number): boolean {
    const sig = node.signal;
    if (!sig) return false;
    const set = sig.sets[i];
    if (!set) return false;
    for (const key of set) {
      const mv = node.moves.get(key);
      if (!mv) continue;
      for (const lane of mv.din.lanes) {
        for (const w of lane.vehicles) {
          if (lane.length - w.s > range) break;
          if (w.nextConn && w.nextConn.move === key) return true;
        }
      }
    }
    return false;
  }

  // ------------------------------------------------------------------ statistics
  private secondly() {
    const net = this.net;
    const sums = new Float64Array(net.drs.length), cnt = new Uint16Array(net.drs.length);
    let flowSum = 0, speedSum = 0, stopped = 0;
    for (const v of this.vehicles) {
      const lane = v.track.isLane ? (v.track as Lane) : null;
      if (lane) { sums[lane.dr.idx] += v.v; cnt[lane.dr.idx]++; }
      flowSum += Math.min(1, v.v / Math.max(1, v.track.speed * Math.min(1, v.vf)));
      speedSum += v.v;
      if (v.v < 0.5) stopped++;
    }
    for (const dr of net.drs) {
      if (cnt[dr.idx]) dr.ema = dr.ema * 0.85 + (sums[dr.idx] / cnt[dr.idx]) * 0.15;
      else dr.ema += (dr.speed - dr.ema) * 0.08;
    }
    let backlog = 0;
    for (const g of net.gateways) backlog += g.pending.length;
    const n = this.vehicles.length;
    const flowNow = n + backlog > 0 ? flowSum / (n + backlog) : 1;
    this.flowEma = this.flowEma * 0.9 + flowNow * 0.1;
    this.speedEma = n ? speedSum / n : 0;

    const horizon = 600;
    while (this.trips.length && this.trips[0].t < this.time - horizon) this.trips.shift();
    let travel = 0, free = 0, stops = 0;
    for (const t of this.trips) { travel += t.travel; free += t.free; stops += t.stops; }
    const nt = this.trips.length;
    const span = Math.min(horizon, Math.max(60, this.time));
    this.live = {
      veh: n, stopped, speed: this.speedEma * 3.6, flow: this.flowEma * 100, backlog,
      thr: (nt / span) * 3600,
      delay: nt ? (travel - free) / nt : 0,
      stops: nt ? stops / nt : 0,
      ratio: nt ? free / travel : 1,
      pedWait: this.pedWaitEma,
      removed: this.removedGrid, dropped: this.dropped, trips: this.totalTrips,
    };
    if (this.time - this.lastSample >= 15) {
      this.lastSample = this.time;
      this.samples.push({ t: this.time, veh: n, flow: this.live.flow, delay: this.live.delay, thr: this.live.thr, speed: this.live.speed });
      if (this.samples.length > 480) this.samples.shift();
    }
  }
}
