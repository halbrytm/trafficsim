// Congestion advisor ("Doradca"): finds where and why vehicles wait and suggests changes in plain Polish.
// Measuring and the suggestion rules live in `advisorCore.ts` (no DOM); this file is the panel.
import './advisor.css';
import type { App } from './main';
import { AdvisorCore, CAUSE_NAME, Cause, Hotspot, vehiclesPl } from './advisorCore';

const cores = new WeakMap<App, AdvisorCore>();
function coreOf(app: App): AdvisorCore {
  let c = cores.get(app);
  if (!c) { c = new AdvisorCore(); cores.set(app, c); }
  return c;
}

/** Called once per simulated second (via `Sim.onSecond`). */
export function sampleAdvisor(app: App): void {
  coreOf(app).sample(app.sim);
}

const CAUSE_ORDER: Cause[] = ['red', 'yield', 'room', 'ped', 'lane', 'stop', 'other'];
const WARMUP = 60;

interface Row { id: number; name: string; wait: string; cause: Cause; pct: string; bar: number[]; tip: string }
interface View { version: number; list: Hotspot[]; ids: string; rows: Row[]; empty: string; sel: number; body: HTMLElement }
const views = new WeakMap<HTMLElement, View>();

/** Renders the advisor panel into `el` (the `#advisor` section); called by the UI ~4×/s. */
export function renderAdvisor(app: App, el: HTMLElement): void {
  const core = coreOf(app);
  core.sync(app.sim);
  let view = views.get(el);
  if (!view) {
    el.innerHTML = `<h3>Doradca</h3><div class="sub">Gdzie pojazdy tracą najwięcej czasu i co z tym zrobić</div><div class="adv-body"></div>`;
    view = { version: -1, list: [], ids: '', rows: [], empty: '', sel: -2, body: el.querySelector('.adv-body') as HTMLElement };
    views.set(el, view);
    bind(app, el);
  }
  if (view.version !== core.version) {
    view.version = core.version;
    view.list = core.hotspots(app.net);
  }
  // equal displayed numbers keep their previous order, so the list does not jump around
  const prev = view.ids.split(',');
  const rank = (h: Hotspot) => { const i = prev.indexOf(String(h.id)); return i < 0 ? 99 : i; };
  const list = [...view.list].sort((a, b) => Math.round(b.waiting) - Math.round(a.waiting) || rank(a) - rank(b));
  const rows: Row[] = list.map((h) => ({
    id: h.id, name: h.name, wait: `≈ ${vehiclesPl(Math.max(1, Math.round(h.waiting)))} czeka`, cause: h.cause,
    pct: `${Math.round(h.share * 100)}%`, bar: bar(h), tip: h.tip,
  }));
  const sel = app.sel?.kind === 'node' ? app.sel.id : -1;

  if (!rows.length) {
    const empty = core.span() < WARMUP ? 'Zbieram dane…' : 'Ruch płynie — brak wyraźnych korków.';
    if (view.empty !== empty || view.ids) {
      view.body.innerHTML = `<div class="adv-empty">${empty}</div>`;
      view.empty = empty; view.ids = ''; view.rows = [];
    }
    return;
  }
  // Rebuild only when the set or order of hotspots changes; otherwise patch what changed in place,
  // so an item under the mouse is never replaced between press and release.
  const ids = rows.map((r) => r.id).join(',');
  if (ids !== view.ids) {
    view.body.innerHTML = `<ol class="adv-list">${rows.map((r, i) => `<li class="adv-item" data-node="${r.id}" title="Pokaż na mapie">
        <div class="adv-head"><span class="adv-rank">${i + 1}</span><span class="adv-name"></span><span class="adv-wait"></span></div>
        <div class="adv-bar">${CAUSE_ORDER.map((c) => `<i class="adv-c-${c}"></i>`).join('')}</div>
        <div class="adv-cause"><span class="adv-dot"></span><span class="adv-cn"></span><span class="adv-pct"></span></div>
        <div class="adv-tip"></div>
      </li>`).join('')}</ol>
      <p class="adv-note">Liczba = ile pojazdów średnio stoi przy skrzyżowaniu (ostatnie ~5 min). Kliknij pozycję, aby pokazać ją na mapie.</p>`;
    view.ids = ids; view.empty = ''; view.sel = -2;
    view.rows = [];
  }
  const items = view.body.querySelectorAll<HTMLElement>('.adv-item');
  rows.forEach((r, i) => {
    const li = items[i];
    const old = view!.rows[i];
    const q = (c: string) => li.querySelector(c) as HTMLElement;
    if (old?.name !== r.name) q('.adv-name').textContent = r.name;
    if (old?.wait !== r.wait) q('.adv-wait').textContent = r.wait;
    if (old?.cause !== r.cause) {
      q('.adv-dot').className = `adv-dot adv-c-${r.cause}`;
      q('.adv-cn').textContent = CAUSE_NAME[r.cause];
    }
    if (old?.pct !== r.pct) q('.adv-pct').textContent = r.pct;
    if (old?.tip !== r.tip) q('.adv-tip').textContent = r.tip;
    if (old?.bar.join() !== r.bar.join()) {
      li.querySelectorAll<HTMLElement>('.adv-bar > i').forEach((b, j) => { b.style.width = `${r.bar[j]}%`; });
    }
  });
  view.rows = rows;
  if (view.sel !== sel) {
    view.sel = sel;
    items.forEach((li) => li.classList.toggle('on', Number(li.dataset.node) === sel));
  }
}

/** Cause shares in 5% steps, in `CAUSE_ORDER`. */
function bar(h: Hotspot): number[] {
  let total = 0;
  for (const c of CAUSE_ORDER) total += h.causes[c];
  return CAUSE_ORDER.map((c) => (total > 0 ? Math.round((h.causes[c] / total) * 20) * 5 : 0));
}

function bind(app: App, el: HTMLElement) {
  const nodeOf = (e: Event) => {
    const li = (e.target as HTMLElement).closest('[data-node]') as HTMLElement | null;
    return li ? Number(li.dataset.node) : undefined;
  };
  el.addEventListener('click', (e) => {
    const id = nodeOf(e);
    const n = id !== undefined ? app.net.nn.get(id) : undefined;
    if (!n) return;
    app.select({ kind: 'node', id: n.d.id });
    app.cam.x = n.pos.x;
    app.cam.y = n.pos.y;
    if (app.cam.z < 1.5) app.cam.z = 1.5;
    app.save();
  });
  el.addEventListener('mouseover', (e) => {
    const id = nodeOf(e);
    app.hover = id !== undefined ? { kind: 'node', id } : undefined;
  });
  el.addEventListener('mouseleave', () => { app.hover = undefined; });
}
