// Congestion advisor core (no DOM): samples where and why vehicles stand, keeps exponentially decaying
// totals per junction and cause, and turns them into hotspots with a plain-Polish suggestion each.
import type { Network, NodeRT, Lane, Conn, DirRoad } from './network';
import type { Sim } from './sim';
import type { Vehicle } from './vehicle';

export type Cause = 'red' | 'yield' | 'room' | 'ped' | 'lane' | 'stop' | 'other';

export const CAUSE_NAME: Record<Cause, string> = {
  red: 'czerwone światło',
  yield: 'ustępowanie pierwszeństwa',
  room: 'brak miejsca za skrzyżowaniem',
  ped: 'piesi',
  lane: 'zły pas',
  stop: 'STOP',
  other: 'gęsty ruch',
};

/** Totals halve every 5 simulated minutes. */
export const HALF_LIFE = 300;
/** A standing vehicle counts towards the junction at the end of its lane when it is this close to it. */
export const NEAR = 100;
/** A hotspot is listed when on average at least this many vehicles stand there. */
export const MIN_WAITING = 1;
const STANDING = 0.5;

/** Direct cause of a vehicle's braking (`Vehicle.why`); `null` = it is queued behind another vehicle. */
const WHY_CAUSE: Record<string, Cause | null> = {
  red: 'red', 'gate:f1': 'red',
  yield: 'yield', gate2: 'yield', 'gate:f4': 'yield', 'gate:f5': 'yield', 'gate:f6': 'yield', 'gate:f7': 'yield',
  'gate:f3': 'room',
  ped: 'ped',
  noconn: 'lane',
  'gate:f2': 'stop', 'gate:f8': 'stop',
  lead: null, sib: null, cwqueue: null, '': null,
};

/** Decaying waiting seconds at one junction: total, per cause, and details the suggestion rules use. */
export interface NodeStats {
  total: number;
  causes: Record<Cause, number>;
  /** Keyed `red:<road>`, `lane:<road>`, `left:<road>` (held by a left-turner from a shared lane),
   *  `down:<node>` (where the queue blocking the exit comes from), `zebra:<road>` / `pedsig:<road>`
   *  (mid-block crossings), `pednode` (crossings on the junction's own approaches). */
  detail: Map<string, number>;
}

export interface Hotspot {
  id: number;
  name: string;
  /** Exponentially weighted mean number of vehicles standing at the junction (~5 min window). */
  waiting: number;
  cause: Cause;
  share: number;
  causes: Record<Cause, number>;
  tip: string;
  x: number; y: number;
}

const emptyCauses = (): Record<Cause, number> => ({ red: 0, yield: 0, room: 0, ped: 0, lane: 0, stop: 0, other: 0 });

interface Res { cause: Cause; head: Vehicle | null }

export class AdvisorCore {
  stats = new Map<number, NodeStats>();
  /** Decayed number of samples (so `total / weight` is a mean even before the window fills). */
  weight = 0;
  /** Sim time of the first and the latest sample. */
  start = -1;
  last = -1;
  /** Bumped on every sample; lets the UI skip work when nothing new was measured. */
  version = 0;
  private netVersion = -1;
  /** Cause each standing vehicle got in the previous sample. */
  private lastCause = new Map<Vehicle, Cause>();

  clear() {
    this.stats.clear();
    this.weight = 0;
    this.start = this.last = -1;
    this.lastCause.clear();
    this.version++;
  }

  /** Detects a traffic reset (sim time going backwards) and network rebuilds. */
  sync(sim: Sim) {
    if (sim.time < this.last) this.clear();
    const net = sim.net;
    if (net.version !== this.netVersion) {
      this.netVersion = net.version;
      for (const id of this.stats.keys()) {
        const n = net.nn.get(id);
        if (!n || n.degree < 3) this.stats.delete(id);
      }
      this.version++;
    }
  }

  /** One sample; call once per simulated second. O(vehicles). */
  sample(sim: Sim) {
    this.sync(sim);
    const dt = this.last < 0 ? 1 : Math.max(0, sim.time - this.last);
    if (this.start < 0) this.start = sim.time;
    this.last = sim.time;
    this.version++;
    const k = Math.pow(0.5, dt / HALF_LIFE);
    this.weight = this.weight * k + 1;
    for (const [id, st] of this.stats) {
      st.total *= k;
      if (st.total < 0.02) { this.stats.delete(id); continue; }
      for (const c in st.causes) st.causes[c as Cause] *= k;
      for (const [key, x] of st.detail) if (x * k < 0.01) st.detail.delete(key); else st.detail.set(key, x * k);
    }

    // walk forward along the queue to the vehicle that holds it; tracks list vehicles front first
    const memo = new Map<Vehicle, Res>();
    const resolve = (v: Vehicle): Res => {
      const chain: Vehicle[] = [];
      let cur = v;
      let vs = v.track.vehicles;
      let i = vs.indexOf(v);
      let res: Res = { cause: 'other', head: null };
      for (let guard = 0; guard < 400; guard++) {
        const m = memo.get(cur);
        if (m) { res = m; break; }
        chain.push(cur);
        const direct = WHY_CAUSE[cur.why];
        if (direct) { res = { cause: direct, head: cur }; break; }
        let next: Vehicle | undefined;
        if (i > 0) next = vs[--i];
        else if (cur.track.isLane) {
          const c: Conn | null = cur.nextConn;
          next = (c && lastOf(c)) || lastOfAny((cur.track as Lane).conns);
        } else if (lastOf((cur.track as Conn).to)) {
          // first in the junction, held by the queue on its exit lane: no room behind the junction
          res = { cause: 'room', head: cur };
          break;
        }
        if (!next || (next.v >= STANDING && !WHY_CAUSE[next.why])) break;
        if (next.track !== cur.track) { vs = next.track.vehicles; i = vs.length - 1; }
        cur = next;
      }
      for (const c of chain) memo.set(c, res);
      return res;
    };

    const lastCause = new Map<Vehicle, Cause>();
    for (const v of sim.vehicles) {
      if (v.v >= STANDING) continue;
      const node = junctionOf(v);
      if (!node) continue;
      let { cause, head } = resolve(v);
      // a queue that is just starting to move keeps the blame of what formed it
      if (cause === 'other') cause = this.lastCause.get(v) ?? 'other';
      lastCause.set(v, cause);
      const id = node.d.id;
      let st = this.stats.get(id);
      if (!st) { st = { total: 0, causes: emptyCauses(), detail: new Map() }; this.stats.set(id, st); }
      st.total += 1;
      st.causes[cause] += 1;
      const add = (key: string) => st!.detail.set(key, (st!.detail.get(key) ?? 0) + 1);
      const conn = head ? headConn(head) : null;
      switch (cause) {
        case 'red': case 'lane': add(`${cause}:${approachOf(v)}`); break;
        case 'yield':
          if (conn && conn.turn === 'L' && conn.from.conns.some((c) => c.turn !== 'L')) add(`left:${conn.from.dr.road.d.id}`);
          break;
        case 'room': {
          const down = conn ? downstream(conn.to.dr) : null;
          if (down && down !== node) add(`down:${down.d.id}`);
          break;
        }
        case 'ped': {
          const cw = head ? crossingAhead(head) : null;
          if (cw) add(cw);
          break;
        }
      }
    }
    this.lastCause = lastCause;
  }

  /** Up to `n` junctions with the most waiting, worst first. The nodes of one roundabout make one hotspot. */
  hotspots(net: Network, n = 5): Hotspot[] {
    const out: Hotspot[] = [];
    if (this.weight <= 0) return out;
    const groups = new Map<string, { nodes: NodeRT[]; st: NodeStats }>();
    for (const [id, st] of this.stats) {
      const node = net.nn.get(id);
      if (!node || node.degree < 3) continue;
      const isl = islandOf(net, node);
      const key = isl >= 0 ? `i${isl}` : `n${id}`;
      let g = groups.get(key);
      if (!g) { g = { nodes: [], st: { total: 0, causes: emptyCauses(), detail: new Map() } }; groups.set(key, g); }
      g.nodes.push(node);
      g.st.total += st.total;
      for (const c in st.causes) g.st.causes[c as Cause] += st.causes[c as Cause];
      for (const [k, x] of st.detail) {
        // a queue from one node of the roundabout to the next is the roundabout itself
        if (isl >= 0 && k.startsWith('down:') && islandOf(net, net.nn.get(Number(k.slice(5)))) === isl) continue;
        g.st.detail.set(k, (g.st.detail.get(k) ?? 0) + x);
      }
    }
    for (const { nodes, st } of groups.values()) {
      const waiting = st.total / this.weight;
      if (waiting < MIN_WAITING) continue;
      let cause: Cause = 'other';
      for (const c of Object.keys(st.causes) as Cause[]) {
        if (c !== 'other' && st.causes[c] > (cause === 'other' ? 0 : st.causes[cause])) cause = c;
      }
      // a junction where nothing nameable dominates still says so
      if (st.causes.other > st.causes[cause] * 2) cause = 'other';
      let node = nodes[0];
      for (const x of nodes) if (this.stats.get(x.d.id)!.total > this.stats.get(node.d.id)!.total) node = x;
      out.push({
        id: node.d.id, name: placeName(net, node), waiting, cause, share: st.causes[cause] / st.total, causes: st.causes,
        tip: suggest(net, node, st, cause), x: node.pos.x, y: node.pos.y,
      });
    }
    out.sort((a, b) => b.waiting - a.waiting);
    return out.slice(0, n);
  }

  /** Seconds of data behind the numbers. */
  span(): number { return this.start < 0 ? 0 : this.last - this.start; }
}

// ---------------------------------------------------------------- helpers

const lastOf = (t: { vehicles: Vehicle[] }): Vehicle | undefined => t.vehicles[t.vehicles.length - 1];
function lastOfAny(conns: Conn[]): Vehicle | undefined {
  let best: Vehicle | undefined;
  for (const c of conns) { const w = lastOf(c); if (w && (!best || w.s < best.s)) best = w; }
  return best;
}

/** The junction a standing vehicle waits at: the end of its lane (within `NEAR`) or the node it is crossing. */
export function junctionOf(v: Vehicle): NodeRT | null {
  if (v.track.isLane) {
    const lane = v.track as Lane;
    const node = lane.dr.to;
    return node.degree >= 3 && lane.length - v.s <= NEAR ? node : null;
  }
  const node = (v.track as Conn).node;
  return node.degree >= 3 ? node : null;
}

/** The connection the vehicle is on or is about to take. */
function headConn(v: Vehicle): Conn | null {
  return v.track.isLane ? v.nextConn : (v.track as Conn);
}

function approachOf(v: Vehicle): number {
  return v.track.isLane ? (v.track as Lane).dr.road.d.id : (v.track as Conn).from.dr.road.d.id;
}

/** The next real junction along a directed road, skipping bends and lane changes (degree-2 nodes). */
export function downstream(dr: DirRoad): NodeRT | null {
  let d: DirRoad | undefined = dr;
  for (let guard = 0; d && guard < 12; guard++) {
    if (d.to.degree !== 2) return d.to.degree >= 3 ? d.to : null;
    d = d.succ[0];
  }
  return null;
}

/** Detail key of the crossing a vehicle stopped for. */
function crossingAhead(v: Vehicle): string | null {
  if (!v.track.isLane) return 'pednode';
  for (const z of (v.track as Lane).cwZones) {
    if (z.s1 < v.s - 1) continue;
    const cw = z.cw;
    if (cw.node || !cw.d) return 'pednode';
    return `${cw.kind === 'signal' ? 'pedsig' : 'zebra'}:${cw.road.d.id}`;
  }
  return 'pednode';
}

/** Top-scoring detail entry with the given prefix: [id, value]. */
function topDetail(st: NodeStats, prefix: string): [number, number] | null {
  let best: [number, number] | null = null;
  for (const [key, x] of st.detail) {
    if (!key.startsWith(prefix)) continue;
    if (!best || x > best[1]) best = [Number(key.slice(prefix.length)), x];
  }
  return best;
}
function sumDetail(st: NodeStats, prefix: string): number {
  let s = 0;
  for (const [key, x] of st.detail) if (key.startsWith(prefix)) s += x;
  return s;
}

const COMPASS = ['Wsch.', 'Pd.-wsch.', 'Pd.', 'Pd.-zach.', 'Zach.', 'Pn.-zach.', 'Pn.', 'Pn.-wsch.'];
/** Approach name as the signal panel shows it ("Pn.", "Pd.-zach."), plus the street name when known. */
export function approachName(node: NodeRT, roadId: number): string {
  const e = node.endOf(roadId);
  if (!e) return '?';
  let a = Math.atan2(e.u.y, e.u.x);
  if (a < 0) a += Math.PI * 2;
  const dir = COMPASS[Math.round(a / (Math.PI / 4)) % 8];
  const name = e.road.d.name;
  return name ? `${dir} (${name})` : dir;
}

/** "Władysława IV / 10 Lutego", or "Świętojańska (skrzyżowanie #12)", or "Skrzyżowanie #12". */
export function junctionName(node: NodeRT): string {
  const names: string[] = [];
  for (const e of node.ends) {
    const n = e.road.d.name?.trim();
    if (n && !names.includes(n)) names.push(n);
  }
  if (names.length >= 2) return names.slice(0, 3).join(' / ');
  if (names.length === 1) return `${names[0]} (skrzyżowanie #${node.d.id})`;
  return `Skrzyżowanie #${node.d.id}`;
}

/** "1 pojazd", "3 pojazdy", "14 pojazdów". */
export function vehiclesPl(n: number): string {
  const m10 = n % 10, m100 = n % 100;
  if (n === 1) return '1 pojazd';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return `${n} pojazdy`;
  return `${n} pojazdów`;
}

/** Index of the roundabout island the node lies on, or -1. */
function islandOf(net: Network, node: NodeRT | undefined): number {
  if (!node) return -1;
  return net.islands.findIndex((i) => Math.abs(Math.hypot(node.pos.x - i.x, node.pos.y - i.y) - i.r) < 2);
}

/** Junction name; a roundabout is named after the streets of all its arms. */
export function placeName(net: Network, node: NodeRT): string {
  const isl = islandOf(net, node);
  if (isl < 0) return junctionName(node);
  const names: string[] = [];
  for (const n of net.nn.values()) {
    if (n.degree < 3 || islandOf(net, n) !== isl) continue;
    for (const e of n.ends) {
      const s = e.road.d.name?.trim();
      if (s && !names.includes(s)) names.push(s);
    }
  }
  return names.length ? `Rondo ${names.slice(0, 3).join(' / ')}` : `Rondo #${node.d.id}`;
}

// ---------------------------------------------------------------- suggestion rules (one per cause)

function suggest(net: Network, node: NodeRT, st: NodeStats, cause: Cause): string {
  switch (cause) {
    case 'red': return tipRed(node, st);
    case 'yield': return tipYield(net, node, st);
    case 'room': return tipRoom(net, node, st);
    case 'ped': return tipPed(net, node, st);
    case 'lane': return tipLane(node, st);
    case 'stop': return 'STOP ze wszystkich stron przepuszcza po jednym aucie. Ustaw drogę z pierwszeństwem dla mocniejszego kierunku albo postaw sygnalizację.';
    default: return 'Kolejki nie mają jednej wyraźnej przyczyny — sprawdź sąsiednie skrzyżowania albo zmniejsz natężenie ruchu na wlotach.';
  }
}

/** Red light: give the approach with the longest queue more green, or let the lights react to traffic. */
function tipRed(node: NodeRT, st: NodeStats): string {
  const worst = topDetail(st, 'red:');
  const prog = node.d.program;
  if (!worst || !prog) return 'Wydłuż zielone dla najbardziej obciążonego wlotu albo włącz tryb akomodacyjny.';
  const appr = approachName(node, worst[0]);
  const ph = prog.phases.findIndex((p) => p.moves.some((m) => m.startsWith(`${worst[0]}>`)));
  const phase = ph >= 0 ? ` w fazie F${ph + 1}` : '';
  if (prog.mode === 'actuated') {
    return `Na wlocie ${appr} najwięcej aut stoi na czerwonym — zwiększ maks. zielone${phase} albo skróć min. zielone pozostałych faz.`;
  }
  return `Na wlocie ${appr} najwięcej aut stoi na czerwonym — wydłuż zielone${phase} o 5–10 s kosztem pustszych wlotów albo włącz tryb akomodacyjny.`;
}

/** Giving way: left-turners blocking a shared lane, a weak priority junction, or a busy roundabout. */
function tipYield(net: Network, node: NodeRT, st: NodeStats): string {
  const left = topDetail(st, 'left:');
  if (left && sumDetail(st, 'left:') > st.causes.yield * 0.5) {
    const appr = approachName(node, left[0]);
    const dr = node.incoming.find((d) => d.road.d.id === left[0]);
    if (node.signal) return `Kolejki stoją za lewoskrętami czekającymi na lukę (wlot ${appr}). Użyj szablonu „Chronione lewe”, żeby lewoskręty miały własne zielone.`;
    if (dr && dr.lanes.length >= 2) return `Kolejki stoją za lewoskrętami na wspólnym pasie (wlot ${appr}). Ustaw na tym wlocie „osobny lewoskręt”.`;
    return `Kolejki stoją za lewoskrętami na jedynym pasie (wlot ${appr}). Dodaj drugi pas na tym wlocie i ustaw „osobny lewoskręt” — albo postaw sygnalizację.`;
  }
  if (node.signal) return 'Na zielonym skręcający długo ustępują pojazdom z kolizyjnych kierunków. Spróbuj szablonu „Chronione lewe” albo „Wlotami”.';
  if (islandOf(net, node) >= 0) return 'Wjazd na rondo długo czeka na lukę w ruchu na rondzie. Dodaj drugi pas na rondzie i wlotach albo rozłóż ruch na inne trasy.';
  if (node.d.control === 'priority') return 'Pojazdy z drogi podporządkowanej nie mogą znaleźć luki. Postaw sygnalizację albo zamień skrzyżowanie w rondo.';
  return 'Skrzyżowanie równorzędne nie radzi sobie z tym ruchem. Ustaw drogę z pierwszeństwem dla głównego kierunku, postaw sygnalizację albo zbuduj rondo.';
}

/** No room behind the junction: the cause is downstream, name where the queue comes from. */
function tipRoom(net: Network, node: NodeRT, st: NodeStats): string {
  const down = topDetail(st, 'down:');
  const dn = down ? net.nn.get(down[0]) : undefined;
  if (dn) return `To nie to skrzyżowanie jest problemem: korek cofa się od „${placeName(net, dn)}”. Zacznij od niego — przyspiesz tam wyjazd w tę stronę.`;
  if (islandOf(net, node) >= 0) return 'Rondo się zapycha: pojazdy na rondzie nie mają gdzie zjechać. Zamień zebry na wylotach na światła na przycisk lub odsuń je od ronda, albo dodaj drugi pas na rondzie.';
  return 'Za skrzyżowaniem stoi korek, więc pojazdy nie mają gdzie wjechać. Przyczyna jest dalej na trasie — usprawnij następne skrzyżowanie.';
}

/** Pedestrians: a push-button signal instead of a zebra, or fewer crossings. */
function tipPed(net: Network, node: NodeRT, st: NodeStats): string {
  const zebra = topDetail(st, 'zebra:');
  const sig = topDetail(st, 'pedsig:');
  const nodeCw = st.detail.get('pednode') ?? 0;
  const roadName = (id: number) => net.roads.get(id)?.name;
  if (zebra && zebra[1] >= Math.max(nodeCw, sig?.[1] ?? 0)) {
    const n = roadName(zebra[0]);
    return `Zebra${n ? ` na ul. ${n}` : ' przed skrzyżowaniem'} co chwilę zatrzymuje ruch. Zamień ją na światła na przycisk (kliknij przejście → „Światła na przycisk”).`;
  }
  if (sig && sig[1] >= nodeCw) {
    const n = roadName(sig[0]);
    return `Przejście ze światłami${n ? ` na ul. ${n}` : ''} zatrzymuje ruch zbyt często. Zwiększ „Min. zielone dla aut” albo przenieś przejście bliżej skrzyżowania.`;
  }
  if (node.signal) return 'Skręcający ustępują pieszym na przejściach w trakcie zielonego. Zostaw przejścia tylko na wlotach, gdzie są potrzebne.';
  return 'Piesi na przejściach przy skrzyżowaniu blokują wjazdy i wyjazdy. Postaw sygnalizację (piesi przejdą w swojej fazie) albo zostaw mniej przejść.';
}

/** Wrong lane: vehicles cannot change lanes in time before the junction. */
function tipLane(node: NodeRT, st: NodeStats): string {
  const worst = topDetail(st, 'lane:');
  const appr = worst ? `wlot ${approachName(node, worst[0])}` : 'jeden z wlotów';
  return `Pojazdy nie zdążają zmienić pasa przed skrzyżowaniem (${appr}). Odcinek przed nim jest za krótki albo przydział pasów nie pasuje do ruchu — zmień „Pasy ruchu na wlotach” lub wydłuż odcinek.`;
}
