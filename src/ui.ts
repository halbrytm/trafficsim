// DOM user interface: toolbar, context panel (properties, signal phase editor), statistics.
import type { App, Tool } from './main';
import { NodeRT, mainPairs, Turn, Move, LANE_W } from './network';
import { genProgram, ProgramKind } from './signals';
import { websterPlan, applyWebster, waveDirections, wavePath, applyGreenWave, WaveResult } from './signalTiming';
import { SCENARIOS } from './scenarios';
import { heatColor } from './render';
import { openImportDialog } from './importDialog';
import { renderAdvisor } from './advisor';

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const svg = (body: string) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const TOOLS: { t: Tool; name: string; key: string; icon: string }[] = [
  { t: 'select', name: 'Zaznacz i edytuj', key: '1', icon: svg('<path d="M5 3l14 8-6 1.5L10 19z"/>') },
  { t: 'road', name: 'Rysuj drogę', key: '2', icon: svg('<path d="M7 21L10 3M17 21L14 3"/><path d="M12 6v2M12 11v2M12 16v2"/>') },
  { t: 'delete', name: 'Usuń', key: '3', icon: svg('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>') },
  { t: 'lights', name: 'Sygnalizacja świetlna', key: '4', icon: svg('<rect x="8" y="2" width="8" height="18" rx="3"/><circle cx="12" cy="6.5" r="1.3"/><circle cx="12" cy="11" r="1.3"/><circle cx="12" cy="15.5" r="1.3"/><path d="M12 20v2"/>') },
  { t: 'priority', name: 'Pierwszeństwo / znaki', key: '5', icon: svg('<path d="M12 3l9 9-9 9-9-9z"/><path d="M12 8l4 4-4 4-4-4z"/>') },
  { t: 'crosswalk', name: 'Przejście dla pieszych', key: '6', icon: svg('<path d="M4 4v16M9 4v16M14 4v16M19 4v16"/>') },
  { t: 'roundabout', name: 'Zamień skrzyżowanie w rondo', key: '7', icon: svg('<circle cx="12" cy="12" r="5"/><path d="M12 2v5M12 17v5M2 12h5M17 12h5"/><path d="M15.5 8.2l-1-.9.3 1.3"/>') },
];

const HINTS: Record<Tool, string> = {
  select: 'Kliknij skrzyżowanie, drogę, przejście lub pojazd, aby edytować. Przeciągaj węzły. Przeciągnij tło, by przesunąć widok.',
  road: 'Przeciągnij, aby narysować drogę. Przecięcie z inną drogą tworzy skrzyżowanie. Shift — bez siatki.',
  delete: 'Kliknij drogę, węzeł lub przejście, aby je usunąć.',
  lights: 'Kliknij skrzyżowanie, aby włączyć lub wyłączyć sygnalizację.',
  priority: 'Kliknij skrzyżowanie: równorzędne → droga z pierwszeństwem → STOP ze wszystkich stron.',
  crosswalk: 'Kliknij drogę przy skrzyżowaniu (przejście na wlocie) albo w środku odcinka (zebra). Kliknij przejście, aby je usunąć.',
  roundabout: 'Kliknij skrzyżowanie (min. 3 wloty), aby zamienić je w rondo.',
};

const COMPASS = ['Wsch.', 'Pd.-wsch.', 'Pd.', 'Pd.-zach.', 'Zach.', 'Pn.-zach.', 'Pn.', 'Pn.-wsch.'];
function compass(u: { x: number; y: number }): string {
  let a = Math.atan2(u.y, u.x);
  if (a < 0) a += Math.PI * 2;
  return COMPASS[Math.round(a / (Math.PI / 4)) % 8];
}
const ARROW: Record<Turn, string> = { L: '↰', S: '↑', R: '↱' };
const CTRL_DESC: Record<string, string> = {
  none: 'Skrzyżowanie równorzędne — obowiązuje zasada prawej ręki, skręcający w lewo ustępują jadącym z naprzeciwka.',
  priority: 'Droga z pierwszeństwem (żółte romby), pozostałe wloty ustępują (trójkąt). Działa dobrze przy małym ruchu podporządkowanym.',
  allstop: 'STOP ze wszystkich stron — każdy pojazd zatrzymuje się, potem wjeżdża w kolejności przybycia. Bezpieczne, ale wolne.',
  lights: 'Sygnalizacja świetlna — fazy, czasy zielonego i przesunięcie edytujesz poniżej.',
};
const WHY: Record<string, string> = {
  lead: 'jedzie za poprzedzającym', sib: 'za pojazdem skręcającym', ped: 'ustępuje pieszym', cwqueue: 'nie wjeżdża na przejście (korek dalej)',
  noconn: 'musi zmienić pas', red: 'czerwone światło', yield: 'ustępuje na skrzyżowaniu', gate2: 'zwalnia przed skrzyżowaniem',
  'gate:f1': 'czerwone światło', 'gate:f2': 'zatrzymanie przy STOP', 'gate:f3': 'brak miejsca za skrzyżowaniem', 'gate:f4': 'pojazd na kolizyjnym torze',
  'gate:f5': 'pojazd na kolizyjnym torze', 'gate:f6': 'ustępuje pierwszeństwa', 'gate:f7': 'pojazd na kolizyjnym torze', 'gate:f8': 'kolejność przy STOP',
};
const TYPE_NAME: Record<string, string> = { car: 'Samochód osobowy', van: 'Dostawczy', truck: 'Ciężarówka', bus: 'Autobus' };

function fmtTime(s: number): string {
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
}

export class UI {
  props = $('#props');
  stats = $('#stats');
  private lastTick = 0;
  private toastTimer = 0;

  constructor(public app: App) {}

  init() {
    this.buildTop();
    this.buildTools();
    this.buildStats();
    this.bindProps();
    this.refreshTools();
    this.refreshTop();
    this.refreshProps();
    let seen = false;
    try { seen = !!localStorage.getItem('ruch-miejski.help'); } catch { /* ignore */ }
    if (!seen) this.showHelp(true);
  }

  // ---------------------------------------------------------------- top bar
  private buildTop() {
    const app = this.app;
    const sc = $<HTMLSelectElement>('#scenario');
    sc.innerHTML = SCENARIOS.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
    $('#btn-load-scn').onclick = () => app.loadScenario(sc.value);
    $('#btn-undo').onclick = () => app.undo();
    $('#btn-redo').onclick = () => app.redo();
    $('#btn-play').onclick = () => app.togglePlay();
    $('#btn-reset').onclick = () => app.resetTraffic();
    $('#speeds').innerHTML = [1, 2, 4, 8, 16].map((s) => `<button data-s="${s}">×${s}</button>`).join('');
    $('#speeds').onclick = (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (b) app.setSpeed(Number(b.dataset.s));
    };
    $<HTMLInputElement>('#chk-heat').onchange = (e) => { app.heat = (e.target as HTMLInputElement).checked; };
    $('#btn-import-map').onclick = () => openImportDialog(app);
    $<HTMLInputElement>('#chk-underlay').onchange = (e) => { app.renderer.underlay.enabled = (e.target as HTMLInputElement).checked; };
    $('#btn-help').onclick = () => this.showHelp(true);
    $('#btn-help-close').onclick = () => this.showHelp(false);
    $('#btn-export').onclick = () => {
      const blob = new Blob([JSON.stringify(app.net.toData(), null, 1)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `uklad-drog-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    };
    const fi = $<HTMLInputElement>('#file-import');
    $('#btn-import').onclick = () => fi.click();
    fi.onchange = async () => {
      const f = fi.files?.[0];
      if (!f) return;
      try {
        const d = JSON.parse(await f.text());
        if (!Array.isArray(d.nodes) || !Array.isArray(d.roads)) throw new Error('format');
        app.loadData(d);
        this.toast('Wczytano układ', true);
      } catch {
        this.toast('Nieprawidłowy plik układu');
      }
      fi.value = '';
    };
  }

  refreshTop() {
    const app = this.app;
    const play = $('#btn-play');
    play.textContent = app.running ? '❚❚' : '▶';
    play.classList.toggle('paused', !app.running);
    for (const b of $('#speeds').querySelectorAll('button')) b.classList.toggle('on', Number((b as HTMLElement).dataset.s) === app.speed);
    $<HTMLInputElement>('#chk-heat').checked = app.heat;
    $('#lbl-underlay').classList.toggle('hidden', !app.net.geo);
    $<HTMLInputElement>('#chk-underlay').checked = app.renderer.underlay.enabled;
  }

  private showHelp(show: boolean) {
    $('#help').classList.toggle('hidden', !show);
    if (!show) try { localStorage.setItem('ruch-miejski.help', '1'); } catch { /* ignore */ }
  }

  toast(msg: string, info = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'show' + (info ? ' info' : '');
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => { t.className = info ? 'info' : ''; }, 2600);
  }

  // ---------------------------------------------------------------- tools
  private buildTools() {
    const nav = $('#tools');
    nav.innerHTML = TOOLS.map((t, i) => `${i === 2 ? '<div class="sep"></div>' : ''}<button data-t="${t.t}" title="${t.name} (${t.key})">${t.icon}<span class="k">${t.key}</span></button>`).join('');
    nav.onclick = (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (b) this.app.setTool(b.dataset.t as Tool);
    };
    $('#toolopts').onclick = (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (!b) return;
      if (b.dataset.lanes) {
        const [ab, ba] = b.dataset.lanes.split(',').map(Number);
        this.app.lanesAB = ab; this.app.lanesBA = ba;
      }
      if (b.dataset.speed) this.app.roadSpeed = Number(b.dataset.speed);
      this.refreshTools();
    };
  }

  refreshTools() {
    const app = this.app;
    for (const b of $('#tools').querySelectorAll('button')) b.classList.toggle('on', (b as HTMLElement).dataset.t === app.tool);
    $('#hint').textContent = HINTS[app.tool];
    const opts = $('#toolopts');
    if (app.tool === 'road') {
      const lanes = [[1, 1, '1+1'], [2, 2, '2+2'], [3, 3, '3+3'], [2, 1, '2+1'], [1, 0, '1 →'], [2, 0, '2 →'], [3, 0, '3 →']] as const;
      const cur = `${app.lanesAB},${app.lanesBA}`;
      opts.innerHTML = `<span class="lbl">Pasy</span><div class="seg">${lanes.map(([a, b, n]) => `<button data-lanes="${a},${b}" class="${cur === `${a},${b}` ? 'on' : ''}">${n}</button>`).join('')}</div>
        <span class="lbl">km/h</span><div class="seg">${[30, 40, 50, 60, 70, 90].map((s) => `<button data-speed="${s}" class="${app.roadSpeed === s ? 'on' : ''}">${s}</button>`).join('')}</div>`;
    } else opts.innerHTML = '';
    this.refreshProps();
  }

  // ---------------------------------------------------------------- properties panel
  private bindProps() {
    const p = this.props;
    p.addEventListener('click', (e) => {
      const el = (e.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
      if (el && (el.tagName === 'BUTTON' || el.classList.contains('cell'))) this.act(el.dataset.act!, el);
    });
    p.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement;
      if (el.dataset.act) this.act(el.dataset.act, el);
    });
    p.addEventListener('input', (e) => {
      const el = e.target as HTMLInputElement;
      const out = el.dataset.out ? document.getElementById(el.dataset.out) : null;
      if (out) out.textContent = this.fmt(el.dataset.fmt, Number(el.value));
    });
    p.addEventListener('mouseover', (e) => {
      const th = (e.target as HTMLElement).closest('[data-ph]') as HTMLElement | null;
      this.app.hoverPhase = th ? Number(th.dataset.ph) : undefined;
    });
    p.addEventListener('mouseleave', () => { this.app.hoverPhase = undefined; });
  }

  private fmt(f: string | undefined, v: number) {
    if (f === 'rate') return `${v} poj/h`;
    if (f === 'ped') return `${v} os/h`;
    if (f === 'mul') return `×${v.toFixed(2)}`;
    if (f === 's') return `${v} s`;
    return String(v);
  }

  private act(act: string, el: HTMLElement) {
    const app = this.app;
    const net = app.net;
    const sel = app.sel;
    const val = (el as HTMLInputElement).value;
    const nodeD = sel?.kind === 'node' ? net.nodes.get(sel.id) : undefined;
    const nodeRT = sel?.kind === 'node' ? net.nn.get(sel.id) : undefined;
    const roadD = sel?.kind === 'road' ? net.roads.get(sel.id) : undefined;
    const cw = sel?.kind === 'cw' ? net.crosswalks.find((c) => c.key === sel.id) : undefined;
    const prog = nodeD?.program;
    const sig = nodeRT?.signal;
    const ph = Number(el.dataset.ph);
    const reprog = () => { sig?.refresh(); app.sim.syncSignals(); this.refreshProps(); };

    switch (act) {
      // ---- node
      case 'ctrl': if (nodeD) app.edit(() => { nodeD.control = el.dataset.v as 'none'; nodeD.main = []; }); break;
      case 'mainNext': {
        if (!nodeD || !nodeRT) break;
        const pairs = mainPairs(nodeRT);
        const key = [...nodeD.main].sort().join(',');
        const i = pairs.findIndex((p) => [...p].sort().join(',') === key);
        app.edit(() => { nodeD.main = pairs[(i + 1) % pairs.length]; });
        break;
      }
      case 'cwToggle': if (nodeD) app.edit(() => net.toggleNodeCrosswalk(nodeD.id, Number(el.dataset.road))); break;
      case 'turnLanes': if (nodeD) app.edit(() => { nodeD.turnLanes = { ...(nodeD.turnLanes ?? {}), [el.dataset.road!]: val as 'auto' }; }); break;
      case 'pedRate': if (nodeD) app.edit(() => { nodeD.pedRate = Number(val); }); break;
      case 'rate': if (nodeD) { app.editData(() => { nodeD.rate = Number(val); }); } break;
      case 'delNode': if (nodeD) { app.edit(() => net.removeNode(nodeD.id)); app.select(null); } break;
      case 'roundabout': {
        if (!nodeD) break;
        let err: string | null = null;
        app.edit(() => { err = net.makeRoundabout(nodeD.id); return err === null; });
        if (err) this.toast(err); else app.select(null);
        break;
      }
      // ---- signals
      case 'mode': if (prog) app.editData(() => { prog.mode = el.dataset.v as 'fixed'; }); reprog(); break;
      case 'preset':
        if (nodeD && nodeRT) {
          app.editData(() => { const np = genProgram(nodeRT, el.dataset.v as ProgramKind); np.mode = prog?.mode ?? 'fixed'; np.offset = prog?.offset ?? 0; nodeD.program = np; });
          sig?.refresh(); reprog();
        }
        break;
      case 'cell':
        if (prog) {
          const mv = el.dataset.mv!;
          app.editData(() => {
            const m = prog.phases[ph].moves;
            const i = m.indexOf(mv);
            if (i >= 0) m.splice(i, 1); else m.push(mv);
          });
          reprog();
        }
        break;
      case 'green': if (prog) { app.editData(() => { prog.phases[ph].green = clampNum(val, 3, 180); }); reprog(); } break;
      case 'minG': if (prog) { app.editData(() => { prog.phases[ph].minGreen = clampNum(val, 2, 120); }); reprog(); } break;
      case 'maxG': if (prog) { app.editData(() => { prog.phases[ph].maxGreen = clampNum(val, 5, 240); }); reprog(); } break;
      case 'yellow': if (prog) { app.editData(() => { prog.yellow = clampNum(val, 2, 6); }); reprog(); } break;
      case 'allRed': if (prog) { app.editData(() => { prog.allRed = clampNum(val, 0, 8); }); reprog(); } break;
      case 'offset': if (prog) { app.editData(() => { prog.offset = Number(val); }); reprog(); } break;
      case 'addPhase': if (prog) { app.editData(() => { prog.phases.push({ moves: [], green: 15, minGreen: 6, maxGreen: 30 }); }); reprog(); } break;
      case 'delPhase': if (prog && prog.phases.length > 1) { app.editData(() => { prog.phases.splice(ph, 1); }); reprog(); } break;
      case 'autoTime': {
        if (!prog || !nodeRT) break;
        const plan = websterPlan(nodeRT, app.sim);
        if (typeof plan === 'string') {
          this.toast(plan === 'noData'
            ? 'Za mało danych — puść ruch na co najmniej 2 minuty, potem dobierz czasy'
            : 'Brak zmierzonego ruchu na tym skrzyżowaniu — puść ruch i spróbuj ponownie');
          break;
        }
        app.editData(() => applyWebster(prog, plan));
        reprog();
        this.toast(`Cykl ${plan.cycle} s · ${plan.greens.map((g, i) => `F${i + 1} ${g} s`).join(' · ')}`, true);
        break;
      }
      case 'wave': {
        if (!prog || !nodeRT || prog.mode !== 'fixed') break;
        const mv = el.dataset.mv!;
        const stops = wavePath(nodeRT, mv);
        const where = el.dataset.dirName ?? '';
        if (!stops.length) { this.toast(`Brak kolejnych sygnalizacji w kierunku ${where}`); break; }
        let r = null as WaveResult | null;
        app.editData(() => { r = applyGreenWave(nodeRT, mv, stops); });
        reprog();
        if (!r) { this.toast('Ta relacja na wprost nie ma zielonego w żadnej fazie'); break; }
        const extra: string[] = [];
        if (r.skippedActuated.length) extra.push(`pominięto ${r.skippedActuated.length} akomodacyjne`);
        if (r.skippedNoGreen.length) extra.push(`pominięto ${r.skippedNoGreen.length} bez zielonego na wprost`);
        this.toast(`Zielona fala → ${where}: zgrano ${r.applied.length + 1} sygnalizacji, cykl ${r.cycle.toFixed(0)} s${extra.length ? ' · ' + extra.join(' · ') : ''}`, true);
        break;
      }
      // ---- road
      case 'lanes': {
        if (!roadD) break;
        const d = Number(el.dataset.d);
        const key = el.dataset.dir === 'AB' ? 'lanesAB' : 'lanesBA';
        const nv = Math.max(0, Math.min(4, roadD[key] + d));
        const other = key === 'lanesAB' ? roadD.lanesBA : roadD.lanesAB;
        if (nv === 0 && other === 0) break;
        app.edit(() => { roadD[key] = nv; });
        break;
      }
      case 'speed': if (roadD) app.edit(() => { roadD.speed = Number(val); }); break;
      case 'reverse': if (roadD) app.edit(() => { [roadD.lanesAB, roadD.lanesBA] = [roadD.lanesBA, roadD.lanesAB]; }); break;
      case 'delRoad': if (roadD) { app.edit(() => net.removeRoad(roadD.id)); app.select(null); } break;
      // ---- crosswalk
      case 'cwKind': if (cw?.d) { const d = cw.d; app.edit(() => { d.kind = el.dataset.v as 'zebra'; }); } break;
      case 'cwRate':
        if (cw?.d) { const d = cw.d; app.editData(() => { d.pedRate = Number(val); cw.pedRate = d.pedRate; }); }
        else if (cw?.node) { const nd = cw.node.d; app.edit(() => { nd.pedRate = Number(val); }); }
        break;
      case 'cwMin': if (cw?.d) { const d = cw.d; app.editData(() => { d.minGreen = Number(val); cw.minGreen = d.minGreen; }); } break;
      case 'delCw': if (cw) { app.removeCrosswalk(cw.key); app.select(null); } break;
      // ---- misc
      case 'follow': app.follow = (el as HTMLInputElement).checked; break;
      case 'tool': app.setTool(el.dataset.v as Tool); break;
      case 'demand': app.sim.demandMul = Number(val); app.save(); break;
    }
  }

  refreshProps() {
    const app = this.app;
    const s = app.sel;
    let html: string;
    if (!s) html = this.emptyHtml();
    else if (s.kind === 'node') html = this.nodeHtml(s.id);
    else if (s.kind === 'road') html = this.roadHtml(s.id);
    else if (s.kind === 'cw') html = this.cwHtml(s.id);
    else html = this.vehHtml();
    this.props.innerHTML = html;
    this.updateLive();
  }

  private emptyHtml() {
    const t = TOOLS.find((x) => x.t === this.app.tool)!;
    return `<h3>${t.name}</h3><div class="sub">${HINTS[this.app.tool]}</div>
      <div class="empty">Nic nie jest zaznaczone. Wybierz narzędzie <b>Zaznacz</b> (1) i kliknij element mapy.<br><br>
      Wskazówki:<br>• wloty na brzegach mapy (okrągłe znaczniki) generują ruch — kliknij je, by zmienić natężenie,<br>
      • kolorowa <b>mapa korków</b> (H) pokazuje, gdzie ruch zwalnia,<br>
      • przy sygnalizacji spróbuj zmienić długość faz albo tryb akomodacyjny.</div>`;
  }

  private approachName(node: NodeRT, roadId: number): string {
    const e = node.endOf(roadId);
    return e ? compass(e.u) : '?';
  }

  private moveLabel(node: NodeRT, m: Move): string {
    const u = m.inRoad === m.outRoad ? '↶' : ARROW[m.turn];
    return `${this.approachName(node, m.inRoad)} <span class="mv">${u}</span> ${this.approachName(node, m.outRoad)}`;
  }

  private nodeHtml(id: number): string {
    const app = this.app;
    const nd = app.net.nn.get(id);
    if (!nd) return this.emptyHtml();
    const d = nd.d;
    if (nd.gateway) {
      const out = nd.outgoing.length > 0;
      return `<h3>Wlot / wyjazd</h3><div class="sub">Brzeg mapy — tu pojazdy wjeżdżają i ją opuszczają. Natężenie określa też, jak często jest celem podróży.</div>
        <div class="row"><span>Natężenie</span><span><input type="range" min="0" max="2000" step="25" value="${d.rate}" data-act="rate" data-out="o-rate" data-fmt="rate"> <b id="o-rate">${d.rate} poj/h</b></span></div>
        ${out ? '' : '<div class="muted">Droga jednokierunkowa — tylko wyjazd z mapy.</div>'}
        <div class="row"><span>Pojazdy czekające na wjazd</span><b id="lv-pending">0</b></div>
        <div class="btns"><button class="danger" data-act="delNode">Usuń wlot i drogę</button></div>`;
    }
    if (nd.degree < 3) {
      return `<h3>Węzeł drogi</h3><div class="sub">Załamanie lub zmiana parametrów drogi. Przeciągnij, aby przesunąć.</div>
        <div class="btns"><button class="danger" data-act="delNode">Usuń węzeł</button></div>`;
    }
    const ctrls: [string, string][] = [['none', 'Równorzędne'], ['priority', 'Pierwszeństwo'], ['allstop', 'STOP ×4'], ['lights', 'Światła']];
    let h = `<h3>Skrzyżowanie #${d.id}</h3><div class="sub">${nd.degree} wloty · ${nd.moves.size} relacji skrętnych</div>
      <h4>Organizacja ruchu</h4>
      <div class="seg">${ctrls.map(([v, n]) => `<button data-act="ctrl" data-v="${v}" class="${d.control === v ? 'on' : ''}">${n}</button>`).join('')}</div>
      <p class="muted">${CTRL_DESC[d.control]}</p>`;
    if (d.control === 'priority') {
      h += `<div class="row"><span>Droga z pierwszeństwem</span><span><b>${d.main.map((r) => this.approachName(nd, r)).join(' ↔ ')}</b> <button data-act="mainNext">Zmień</button></span></div>`;
    }
    if (d.control === 'lights' && d.program) h += this.signalHtml(nd);
    const multi = nd.incoming.filter((dr) => dr.lanes.length >= 2);
    if (multi.length) {
      h += `<h4>Pasy ruchu na wlotach</h4>`;
      for (const dr of multi) {
        const rid = dr.road.d.id;
        const cur = d.turnLanes?.[rid] ?? 'auto';
        const opts: [string, string][] = [['auto', 'wspólne ↰↑ | ↑↱'], ['L', 'osobny lewoskręt ↰'], ['R', 'osobny prawoskręt ↱']];
        if (dr.lanes.length >= 3) opts.push(['LR', 'osobne ↰ i ↱']);
        h += `<div class="row"><span>Wlot ${this.approachName(nd, rid)} (${dr.lanes.length} pasy)</span><select data-act="turnLanes" data-road="${rid}">${opts.map(([v, n]) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${n}</option>`).join('')}</select></div>`;
      }
    }
    h += `<h4>Przejścia dla pieszych na wlotach</h4>`;
    for (const e of nd.ends) {
      const rid = e.road.d.id;
      h += `<label class="chk"><input type="checkbox" data-act="cwToggle" data-road="${rid}" ${d.cw.includes(rid) ? 'checked' : ''}> Wlot ${compass(e.u)}</label>`;
    }
    if (d.cw.length) {
      h += `<div class="row"><span>Piesi na każdym przejściu</span><span><input type="range" min="0" max="800" step="10" value="${d.pedRate}" data-act="pedRate" data-out="o-ped" data-fmt="ped"> <b id="o-ped">${d.pedRate} os/h</b></span></div>`;
    }
    h += `<div class="btns"><button data-act="roundabout">Zamień w rondo</button><button class="danger" data-act="delNode">Usuń skrzyżowanie</button></div>`;
    return h;
  }

  private signalHtml(nd: NodeRT): string {
    const p = nd.d.program!;
    const sig = nd.signal!;
    const moves = [...nd.moves.values()].sort((a, b) => {
      const ea = nd.endOf(a.inRoad)!, eb = nd.endOf(b.inRoad)!;
      return ea.ang - eb.ang || 'LSR'.indexOf(a.turn) - 'LSR'.indexOf(b.turn);
    });
    const act = p.mode === 'actuated';
    const cyc = sig.cycleLength();
    let h = `<h4>Program sygnalizacji</h4>
      <div class="row"><span>Tryb</span><div class="seg"><button data-act="mode" data-v="fixed" class="${!act ? 'on' : ''}">Stałoczasowy</button><button data-act="mode" data-v="actuated" class="${act ? 'on' : ''}">Akomodacyjny</button></div></div>
      <div class="row"><span>Szablon</span><div class="seg"><button data-act="preset" data-v="2">2 fazy</button><button data-act="preset" data-v="prot">Chronione lewe</button><button data-act="preset" data-v="split">Wlotami</button></div></div>
      <table class="phases"><thead><tr><th>Relacja</th>${p.phases.map((_, i) => `<th data-ph="${i}" id="ph-h${i}">F${i + 1}</th>`).join('')}</tr></thead><tbody>`;
    for (const m of moves) {
      h += `<tr><td>${this.moveLabel(nd, m)}</td>${p.phases.map((ph, i) => `<td class="cell" data-act="cell" data-ph="${i}" data-mv="${m.key}"><span class="dot ${ph.moves.includes(m.key) ? 'on' : ''}"></span></td>`).join('')}</tr>`;
    }
    h += `<tr><td>${act ? 'Zielone (typowe)' : 'Zielone [s]'}</td>${p.phases.map((ph, i) => `<td data-ph="${i}"><input type="number" min="3" max="180" value="${ph.green}" data-act="green" data-ph="${i}"></td>`).join('')}</tr>`;
    if (act) {
      h += `<tr><td>Min. zielone</td>${p.phases.map((ph, i) => `<td data-ph="${i}"><input type="number" min="2" max="120" value="${ph.minGreen}" data-act="minG" data-ph="${i}"></td>`).join('')}</tr>`;
      h += `<tr><td>Maks. zielone</td>${p.phases.map((ph, i) => `<td data-ph="${i}"><input type="number" min="5" max="240" value="${ph.maxGreen}" data-act="maxG" data-ph="${i}"></td>`).join('')}</tr>`;
    }
    h += `<tr><td></td>${p.phases.map((_, i) => `<td><button class="icon" style="width:24px;padding:1px 0" title="Usuń fazę" data-act="delPhase" data-ph="${i}">×</button></td>`).join('')}</tr>`;
    h += `</tbody></table>
      <div class="row"><span>Żółte / wszystkie czerwone</span><span><input type="number" value="${p.yellow}" data-act="yellow"> / <input type="number" value="${p.allRed}" data-act="allRed"></span></div>
      <div class="row"><span>Długość cyklu</span><b>${cyc.toFixed(0)} s</b></div>`;
    if (!act) {
      h += `<div class="row"><span>Przesunięcie (offset)</span><span><input type="range" min="0" max="${Math.max(1, Math.floor(cyc) - 1)}" step="1" value="${Math.min(p.offset, cyc)}" data-act="offset" data-out="o-off" data-fmt="s"> <b id="o-off">${p.offset} s</b></span></div>`;
    }
    h += `<div class="btns"><button data-act="addPhase">+ Dodaj fazę</button></div>
      <h4>Automatyczne czasy</h4>
      <div class="btns"><button data-act="autoTime">Dobierz czasy</button></div>
      <p class="muted">Długość cyklu i zielone metodą Webstera z natężeń zmierzonych na relacjach (po co najmniej 2 min ruchu). Fazy i relacje zostają bez zmian.</p>`;
    if (!act) {
      const waves = waveDirections(nd);
      if (waves.length) {
        h += `<div class="btns">${waves.map((w) => `<button data-act="wave" data-mv="${w.move}" data-dir-name="${compass(w.dir)}">Zielona fala → ${compass(w.dir)}</button>`).join('')}</div>
      <p class="muted">Zgrywa sygnalizacje stałoczasowe dalej wzdłuż ulicy (do 2 km, 10 skrzyżowań): wspólny cykl tego skrzyżowania i przesunięcia tak, by jadący ok. 90% limitu prędkości trafiał na zielone. Akomodacyjne zostają bez zmian.</p>`;
      }
    }
    h += `<p class="muted">Kliknij kropkę, by dać relacji zielone w danej fazie. Najedź na nagłówek fazy, aby zobaczyć ją na mapie. Relacje kolizyjne w jednej fazie jadą „warunkowo” — skręcający ustępują.${act ? ' W trybie akomodacyjnym faza kończy się, gdy detektory nie widzą pojazdów przez 3 s (min–maks).' : ' Przesunięcie pozwala zgrać sąsiednie sygnalizacje w zieloną falę.'}</p>`;
    return h;
  }

  private roadHtml(id: number): string {
    const app = this.app;
    const d = app.net.roads.get(id);
    const rt = app.net.rn.get(id);
    if (!d || !rt) return this.emptyHtml();
    const fw = compass(rt.dir), bw = compass({ x: -rt.dir.x, y: -rt.dir.y });
    const stepper = (dir: 'AB' | 'BA', n: number) => `<span class="stepper"><button data-act="lanes" data-dir="${dir}" data-d="-1">−</button><b>${n}</b><button data-act="lanes" data-dir="${dir}" data-d="1">+</button></span>`;
    const speeds = [20, 30, 40, 50, 60, 70, 80, 90, 100];
    return `<h3>Droga #${d.id}</h3><div class="sub">${rt.len.toFixed(0)} m · ${rt.oneWay ? 'jednokierunkowa' : 'dwukierunkowa'} · szer. jezdni ${((rt.hwL + rt.hwR)).toFixed(1)} m</div>
      <div class="row"><span>Pasy w kierunku ${fw}</span>${stepper('AB', d.lanesAB)}</div>
      <div class="row"><span>Pasy w kierunku ${bw}</span>${stepper('BA', d.lanesBA)}</div>
      <div class="row"><span>Ograniczenie prędkości</span><select data-act="speed">${speeds.map((s) => `<option value="${s}" ${s === d.speed ? 'selected' : ''}>${s} km/h</option>`).join('')}</select></div>
      <h4>Na żywo</h4>
      <div class="row"><span>Śr. prędkość → ${fw}</span><b id="lv-sab">–</b></div>
      <div class="row"><span>Śr. prędkość → ${bw}</span><b id="lv-sba">–</b></div>
      <div class="row"><span>Pojazdy na odcinku</span><b id="lv-cnt">0</b></div>
      <div class="btns"><button data-act="reverse">Odwróć kierunki</button><button data-act="tool" data-v="crosswalk">Dodaj przejście…</button><button class="danger" data-act="delRoad">Usuń drogę</button></div>
      <p class="muted">Szerokość pasa ${LANE_W} m. Liczba pasów zmienia przepustowość i przydział relacji skrętnych na wlotach.</p>`;
  }

  private cwHtml(key: string): string {
    const cw = this.app.net.crosswalks.find((c) => c.key === key);
    if (!cw) return this.emptyHtml();
    if (cw.d) {
      const d = cw.d;
      return `<h3>Przejście dla pieszych</h3><div class="sub">Przejście w środku odcinka · długość ${cw.crossLen.toFixed(0)} m</div>
        <div class="seg"><button data-act="cwKind" data-v="zebra" class="${d.kind === 'zebra' ? 'on' : ''}">Zebra</button><button data-act="cwKind" data-v="signal" class="${d.kind === 'signal' ? 'on' : ''}">Światła na przycisk</button></div>
        <p class="muted">${d.kind === 'zebra' ? 'Kierowcy muszą ustąpić pieszym wchodzącym na przejście — przy dużym ruchu pieszym zebra potrafi zatkać arterię.' : 'Pieszy naciska przycisk; światło zmienia się dopiero po minimalnym czasie zielonego dla aut — ruch jest grupowany.'}</p>
        <div class="row"><span>Natężenie pieszych</span><span><input type="range" min="0" max="1200" step="10" value="${d.pedRate}" data-act="cwRate" data-out="o-cw" data-fmt="ped"> <b id="o-cw">${d.pedRate} os/h</b></span></div>
        ${d.kind === 'signal' ? `<div class="row"><span>Min. zielone dla aut</span><span><input type="range" min="5" max="120" step="1" value="${d.minGreen}" data-act="cwMin" data-out="o-cwm" data-fmt="s"> <b id="o-cwm">${d.minGreen} s</b></span></div>` : ''}
        <h4>Na żywo</h4>
        <div class="row"><span>Piesi czekający</span><b id="lv-pw">0</b></div>
        <div class="btns"><button class="danger" data-act="delCw">Usuń przejście</button></div>`;
    }
    const nd = cw.node!;
    return `<h3>Przejście na wlocie</h3><div class="sub">Wlot ${this.approachName(nd, cw.road.d.id)} skrzyżowania #${nd.d.id}</div>
      <p class="muted">${nd.signal ? 'Piesi dostają zielone, gdy pojazdy z tego wlotu mają czerwone. Skręcający w tę ulicę ustępują pieszym.' : 'Brak sygnalizacji — działa jak zebra: kierowcy ustępują pieszym.'}</p>
      <div class="row"><span>Piesi (na każdym przejściu węzła)</span><span><input type="range" min="0" max="800" step="10" value="${nd.d.pedRate}" data-act="cwRate" data-out="o-cw" data-fmt="ped"> <b id="o-cw">${nd.d.pedRate} os/h</b></span></div>
      <div class="row"><span>Piesi czekający</span><b id="lv-pw">0</b></div>
      <div class="btns"><button class="danger" data-act="delCw">Usuń przejście</button></div>`;
  }

  private vehHtml(): string {
    const s = this.app.sel;
    if (s?.kind !== 'veh') return '';
    const v = s.v;
    return `<h3>${TYPE_NAME[v.kind]} #${v.id}</h3><div class="sub">Długość ${v.len.toFixed(1)} m · przysp. ${v.aMax.toFixed(1)} m/s² · odstęp czasowy ${v.T.toFixed(1)} s · ${v.adaptive ? 'korzysta z nawigacji' : 'jeździ utartą trasą'}</div>
      <div class="row"><span>Prędkość</span><b id="lv-vs">–</b></div>
      <div class="row"><span>Cel podróży</span><b id="lv-vd">–</b></div>
      <div class="row"><span>Czas w podróży</span><b id="lv-vt">–</b></div>
      <div class="row"><span>Strata czasu</span><b id="lv-vdel">–</b></div>
      <div class="row"><span>Zatrzymania</span><b id="lv-vst">–</b></div>
      <div class="row"><span>Co robi</span><b id="lv-vwhy">–</b></div>
      <label class="chk"><input type="checkbox" data-act="follow" ${this.app.follow ? 'checked' : ''}> Śledź kamerą</label>`;
  }

  private setText(id: string, t: string) {
    const el = document.getElementById(id);
    if (el && el.textContent !== t) el.textContent = t;
  }

  private updateLive() {
    const app = this.app;
    const s = app.sel;
    if (!s) return;
    if (s.kind === 'node') {
      const nd = app.net.nn.get(s.id);
      if (!nd) return;
      if (nd.gateway) this.setText('lv-pending', String(nd.pending.length));
      if (nd.signal) {
        const cur = nd.signal.phase;
        nd.signal.sets.forEach((_, i) => document.getElementById(`ph-h${i}`)?.classList.toggle('cur', i === cur));
      }
    } else if (s.kind === 'road') {
      const rt = app.net.rn.get(s.id);
      if (!rt) return;
      let cnt = 0;
      rt.drs.forEach((dr, i) => {
        if (!dr) { this.setText(i === 0 ? 'lv-sab' : 'lv-sba', '—'); return; }
        for (const l of dr.lanes) cnt += l.vehicles.length;
        this.setText(i === 0 ? 'lv-sab' : 'lv-sba', `${(dr.ema * 3.6).toFixed(0)} km/h`);
      });
      this.setText('lv-cnt', String(cnt));
    } else if (s.kind === 'cw') {
      const cw = app.net.crosswalks.find((c) => c.key === s.id);
      if (cw) this.setText('lv-pw', String(cw.peds.filter((p) => p.state === 0).length));
    } else {
      const v = s.v;
      const t = app.sim.time - v.t0;
      this.setText('lv-vs', `${(v.v * 3.6).toFixed(0)} km/h`);
      const de = v.dest.ends[0];
      this.setText('lv-vd', de ? `wyjazd ${compass({ x: -de.u.x, y: -de.u.y })}` : '—');
      this.setText('lv-vt', `${t.toFixed(0)} s`);
      this.setText('lv-vdel', `${Math.max(0, t - v.free).toFixed(0)} s`);
      this.setText('lv-vst', String(v.stops));
      this.setText('lv-vwhy', v.v > 0.5 && v.acc > -0.5 ? 'jedzie' : WHY[v.why] ?? (v.why || 'jedzie'));
    }
  }

  // ---------------------------------------------------------------- statistics
  private buildStats() {
    const app = this.app;
    this.stats.innerHTML = `<h3>Statystyki ruchu</h3><div class="sub">Ostatnie 10 minut symulacji</div>
      <div class="kpis">
        <div class="kpi big"><div><div class="v" id="k-flow">100%</div><div class="l">Płynność ruchu</div></div><div class="bar"><i id="k-flowbar"></i></div></div>
        <div class="kpi"><div class="v" id="k-veh">0</div><div class="l">Pojazdy w sieci</div></div>
        <div class="kpi"><div class="v" id="k-speed">0</div><div class="l">Śr. prędkość [km/h]</div></div>
        <div class="kpi"><div class="v" id="k-delay">0 s</div><div class="l">Strata czasu / przejazd</div></div>
        <div class="kpi"><div class="v" id="k-thr">0</div><div class="l">Przepustowość [poj/h]</div></div>
        <div class="kpi"><div class="v" id="k-stops">0</div><div class="l">Zatrzymania / przejazd</div></div>
        <div class="kpi"><div class="v" id="k-back">0</div><div class="l">Czeka na wjazd</div></div>
        <div class="kpi"><div class="v" id="k-ped">0 s</div><div class="l">Śr. czekanie pieszych</div></div>
        <div class="kpi"><div class="v" id="k-trips">0</div><div class="l">Ukończone przejazdy</div></div>
      </div>
      <canvas id="chart"></canvas>
      <div class="legend"><span><i style="background:#4fd18b"></i>Płynność %</span><span><i style="background:#5aa9ff"></i>Pojazdy</span><span><i style="background:#ffb020"></i>Strata czasu</span></div>
      <h4>Popyt</h4>
      <div class="row"><span>Natężenie ruchu</span><span><input type="range" id="demand" min="0.1" max="3" step="0.05" value="${app.sim.demandMul}"> <b id="o-dem">×${app.sim.demandMul.toFixed(2)}</b></span></div>
      <div class="row"><span>Ruch pieszy</span><span><input type="range" id="pedmul" min="0" max="3" step="0.05" value="${app.sim.pedMul}"> <b id="o-pm">×${app.sim.pedMul.toFixed(2)}</b></span></div>
      <div class="muted" id="k-removed"></div>`;
    $<HTMLInputElement>('#demand').oninput = (e) => {
      const v = Number((e.target as HTMLInputElement).value);
      app.sim.demandMul = v;
      this.setText('o-dem', `×${v.toFixed(2)}`);
      app.save();
    };
    $<HTMLInputElement>('#pedmul').oninput = (e) => {
      const v = Number((e.target as HTMLInputElement).value);
      app.sim.pedMul = v;
      this.setText('o-pm', `×${v.toFixed(2)}`);
    };
  }

  frame() {
    const now = performance.now();
    if (now - this.lastTick < 250) return;
    this.lastTick = now;
    const sim = this.app.sim;
    this.setText('clock', fmtTime(sim.time));
    const L = sim.live;
    this.setText('k-flow', `${L.flow.toFixed(0)}%`);
    const bar = document.getElementById('k-flowbar');
    if (bar) { bar.style.width = `${Math.max(2, L.flow)}%`; bar.style.background = heatColor(Math.max(0, (L.flow - 30) / 70)); }
    this.setText('k-veh', String(L.veh));
    this.setText('k-speed', L.speed.toFixed(0));
    this.setText('k-delay', `${L.delay.toFixed(0)} s`);
    this.setText('k-thr', L.thr.toFixed(0));
    this.setText('k-stops', L.stops.toFixed(1));
    this.setText('k-back', String(L.backlog));
    this.setText('k-ped', `${L.pedWait.toFixed(0)} s`);
    this.setText('k-trips', String(L.trips));
    this.setText('k-removed', L.removed || L.dropped ? `Usunięte z zakleszczeń: ${L.removed} · nieobsłużone wjazdy: ${L.dropped}` : '');
    this.updateLive();
    this.drawChart();
    renderAdvisor(this.app, $('#advisor'));
  }

  private drawChart() {
    const c = document.getElementById('chart') as HTMLCanvasElement | null;
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = c.clientWidth, h = c.clientHeight;
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const S = this.app.sim.samples;
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) { ctx.beginPath(); ctx.moveTo(0, (h * i) / 4); ctx.lineTo(w, (h * i) / 4); ctx.stroke(); }
    if (S.length < 2) {
      ctx.fillStyle = '#5e6471';
      ctx.font = '11px Inter, system-ui';
      ctx.textAlign = 'center';
      ctx.fillText('wykres pojawi się po ~30 s symulacji', w / 2, h / 2);
      return;
    }
    const n = S.length;
    const maxV = Math.max(10, ...S.map((s) => s.veh));
    const maxD = Math.max(30, ...S.map((s) => s.delay));
    const series: [string, (s: (typeof S)[0]) => number][] = [
      ['#ffb020', (s) => s.delay / maxD],
      ['#5aa9ff', (s) => s.veh / maxV],
      ['#4fd18b', (s) => s.flow / 100],
    ];
    for (const [col, f] of series) {
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      S.forEach((s, i) => {
        const x = (i / (n - 1)) * (w - 4) + 2;
        const y = h - 4 - f(s) * (h - 10);
        if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      });
      ctx.stroke();
    }
  }
}

function clampNum(v: string, a: number, b: number) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(a, Math.min(b, n)) : a;
}
