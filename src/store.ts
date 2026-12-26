import { create } from 'zustand';
import { airportByIdent, loadAirport, loadNavData, type AirportData, type Fix } from './nav/db.ts';
import { bearing, coordIdent, dist, pathLength, wrapLon, type LatLon } from './nav/geo.ts';
import { aircraftById, suggestCruise } from './nav/perf.ts';
import { parseRoute } from './nav/parse.ts';
import { allStops, bestRunway, buildPath, EMPTY_PLAN, findApp, findProc, passes, routeText, sidExit, sidLegs, splitStops, starEntry, starLegs, type PathLeg, type Plan, type RoutePoint } from './nav/plan.ts';
import { airwayBetween, connect, findRoutes, matchFix, type FindRequest, type RouteOption } from './nav/router.ts';

export type LayerId = 'airports' | 'sids' | 'stars' | 'waypoints' | 'navaids' | 'low' | 'high';
export type Role = 'dep' | 'arr' | 'altn';
export interface Place extends LatLon { name: string; detail: string }
export interface Notice { text: string; action?: { label: string; run: () => void } }

interface State {
  status: 'loading' | 'ready' | 'error';
  plan: Plan;
  /** The plan is a route the user picked or built, not just two airports. */
  chosen: boolean;
  past: { plan: Plan; chosen: boolean }[];
  depData: AirportData | null; arrData: AirportData | null;
  aircraft: string; cruise: number; cruiseSet: boolean;
  mode: 'suggested' | 'manual';
  airways: boolean;
  options: RouteOption[];
  hover: string;
  /** Airport clicked on the map: its procedures are drawn too. */
  focus: string;
  place: Place | null;
  layers: Record<LayerId, boolean>;
  theme: 'light' | 'dark';
  notice: Notice | null;
}

const stored = <T,>(k: string, d: T): T => {
  try { const v = localStorage.getItem(`flight-map.${k}`); return v ? { ...(d as object), ...JSON.parse(v) } as T : d; } catch { return d; }
};
const store = (k: string, v: unknown) => { try { localStorage.setItem(`flight-map.${k}`, JSON.stringify(v)); } catch { /* private window */ } };

const prefs = stored('prefs', { aircraft: 'A20N', theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light', layers: {} as Partial<State['layers']> });

export const useStore = create<State>(() => ({
  status: 'loading', plan: EMPTY_PLAN, chosen: false, past: [], depData: null, arrData: null,
  aircraft: prefs.aircraft, cruise: 36000, cruiseSet: false, mode: 'suggested', airways: true, options: [], hover: '', focus: '', place: null,
  layers: { airports: true, sids: true, stars: true, waypoints: true, navaids: true, low: false, high: false, ...prefs.layers },
  theme: prefs.theme as 'light' | 'dark', notice: null,
}));
const set = useStore.setState, get = useStore.getState;
export const say = (text: string, action?: Notice['action']) => set({ notice: { text, action } });

const depOf = (p: Plan) => airportByIdent.get(p.dep);
const arrOf = (p: Plan) => airportByIdent.get(p.arr);

// ───────────── derived ─────────────

let memo: { plan: Plan; d: AirportData | null; a: AirportData | null; path: PathLeg[] } | null = null;
export function pathOf(s: State): PathLeg[] {
  if (!memo || memo.plan !== s.plan || memo.d !== s.depData || memo.a !== s.arrData) memo = { plan: s.plan, d: s.depData, a: s.arrData, path: buildPath(s.plan, depOf(s.plan), arrOf(s.plan), s.depData, s.arrData) };
  return memo.path;
}
export const textOf = (s: State) => routeText(s.plan, s.depData, s.arrData);

// ───────────── plan changes ─────────────

function commit(plan: Plan, extra: Partial<State> = {}) {
  const s = get();
  set({ past: [...s.past.slice(-40), { plan: s.plan, chosen: s.chosen }], plan, notice: null, ...extra });
}

export async function undo() {
  const last = get().past.at(-1);
  if (!last) return;
  const [depData, arrData] = await Promise.all([last.plan.dep ? loadAirport(last.plan.dep) : null, last.plan.arr ? loadAirport(last.plan.arr) : null]);
  set({ past: get().past.slice(0, -1), plan: last.plan, chosen: last.chosen, depData, arrData });
  find();
}

const stopsOf = allStops;

function request(plan: Plan): FindRequest | null {
  const s = get();
  const dep = depOf(plan), arr = arrOf(plan);
  if (!dep || !arr || !s.depData || !s.arrData) return null;
  return { dep, arr, depData: s.depData, arrData: s.arrData, depRwy: plan.depRwy, arrRwy: plan.arrRwy, altn: plan.altn, stops: stopsOf(plan), cruise: s.cruise };
}

/** Refreshes the suggested routes. */
function find() {
  const s = get();
  const dep = depOf(s.plan), arr = arrOf(s.plan);
  if (dep && arr && !s.cruiseSet) set({ cruise: suggestCruise(pathLength([dep, ...stopsOf(s.plan), arr]), bearing(dep, arr), aircraftById(s.aircraft)) });
  // A chosen route sets the runways: suggestions stay free to use others.
  const q = request(s.plan);
  set({ options: q && (dep !== arr || q.stops.length) ? findRoutes(s.chosen && s.mode === 'suggested' ? { ...q, depRwy: '', arrRwy: '' } : q) : [], hover: '' });
}

const request1 = { dep: 0, arr: 0 };
export async function setAirport(role: Role, ident: string) {
  if (role === 'altn') return commit({ ...get().plan, altn: ident });
  const n = ++request1[role];
  let data: AirportData | null = null;
  try { data = ident ? await loadAirport(ident) : null; } catch { return say(`Could not load the data of ${ident}. Check your connection and try again.`); }
  if (n !== request1[role]) return;
  const plan = get().plan;
  const base = { ...EMPTY_PLAN, dep: plan.dep, arr: plan.arr, altn: plan.altn, points: stopsOf(plan) };
  commit(role === 'dep' ? { ...base, dep: ident } : { ...base, arr: ident }, { chosen: false, focus: '', ...(role === 'dep' ? { depData: data } : { arrData: data }) });
  find();
  if (get().mode === 'manual') rebuild({});
}

export function swap() {
  const s = get();
  commit({ ...EMPTY_PLAN, dep: s.plan.arr, arr: s.plan.dep, altn: s.plan.altn, points: stopsOf(s.plan).reverse() }, { chosen: false, depData: s.arrData, arrData: s.depData });
  find();
  if (get().mode === 'manual') rebuild({});
}

export function choose(o: RouteOption) {
  commit({ ...o.plan, altn: get().plan.altn }, { chosen: true, hover: '' });
}

type Procs = Partial<Pick<Plan, 'depRwy' | 'sid' | 'sidTrans' | 'star' | 'starTrans' | 'arrRwy'>>;
/** Applies a choice of runway, SID, STAR or transition and routes between them again. */
export function rebuild(change: Procs) {
  const s = get();
  const plan = { ...s.plan, ...change };
  const sid = findProc(s.depData?.sids, plan.sid), star = findProc(s.arrData?.stars, plan.star);
  let lost = '';
  if (change.depRwy && sid && !sid.r.includes(change.depRwy)) { plan.sid = ''; lost = `${sid.n} does not serve runway ${change.depRwy}. Pick another SID.`; }
  if (change.arrRwy && star && !star.r.includes(change.arrRwy)) { plan.star = ''; lost = `${star.n} does not serve runway ${change.arrRwy}. Pick another STAR.`; }
  if (change.sid && sid && !sid.r.includes(plan.depRwy)) plan.depRwy = '';
  if (change.star && star && !star.r.includes(plan.arrRwy)) plan.arrRwy = '';
  const q = request(plan);
  if (!q) return commit(plan);
  const next = connect(q, {
    sid: plan.sid, sidTrans: 'sid' in change ? change.sidTrans : plan.sidTrans,
    star: plan.star, starTrans: 'star' in change ? change.starTrans : plan.starTrans,
  }, s.airways);
  const app = findApp(s.arrData, plan.app);
  commit({ ...next, ...(app && (!next.arrRwy || app.r === next.arrRwy) ? { app: plan.app, appTrans: plan.appTrans } : {}) }, { chosen: true });
  if (lost) say(lost);
}
export const reroute = () => rebuild({});

export function setApproach(name: string) {
  const s = get();
  const app = findApp(s.arrData, name);
  if (!app) return commit({ ...s.plan, app: '', appTrans: '' });
  if (app.r !== s.plan.arrRwy) rebuild({ arrRwy: app.r });
  const plan = get().plan;
  const star = findProc(s.arrData?.stars, plan.star);
  const ids = new Set(star ? starLegs(star, plan.arrRwy, plan.starTrans).map((l) => l[0]) : plan.points.map((p) => p.ident));
  // The transition that starts on the arrival.
  const t = app.t.find((x) => ids.has(x.l[0][0]));
  const from = plan.points.at(-1) ?? depOf(plan)!;
  const nearest = [...app.t].sort((a, b) => dist(from, { lat: a.l[0][1], lon: a.l[0][2] }) - dist(from, { lat: b.l[0][1], lon: b.l[0][2] }))[0];
  commit({ ...plan, app: name, appTrans: t?.n ?? (star ? '' : nearest?.n ?? '') });
}
export const setAppTrans = (appTrans: string) => commit({ ...get().plan, appTrans });

// ───────────── waypoints ─────────────

function anchors(s: State): { start?: LatLon; end?: LatLon } {
  const sid = findProc(s.depData?.sids, s.plan.sid), star = findProc(s.arrData?.stars, s.plan.star);
  const at = (l: ReturnType<typeof sidExit>) => (l ? { lat: l[1], lon: l[2] } : undefined);
  return {
    start: (sid && at(sidExit(sid, s.plan.depRwy || bestRunway(s.depData, sid.r), s.plan.sidTrans))) ?? depOf(s.plan),
    end: (star && at(starEntry(star, s.plan.arrRwy || bestRunway(s.arrData, star.r), s.plan.starTrans))) ?? arrOf(s.plan),
  };
}

/** Names the airway into each point again after an edit. */
function relink(points: RoutePoint[], from: number, to: number): RoutePoint[] {
  return points.map((p, i) => (i < from || i > to ? p : { ...p, via: (i && airwayBetween(points[i - 1].index, p.index, p.via)) || 'DCT' }));
}

export function addStop(f: Pick<Fix, 'ident' | 'lat' | 'lon' | 'kind' | 'region' | 'index' | 'airport'> | { ident: string; lat: number; lon: number; kind: 'airport' }, label?: string) {
  const s = get();
  const p: RoutePoint = { ...f, via: 'DCT', stop: true, ...(label ? { label } : {}) };
  const i = s.plan.points.findIndex((x) => x.ident === p.ident && dist(x, p) < 0.5);
  if (i >= 0) {
    commit({ ...s.plan, points: s.plan.points.map((x, k) => (k === i ? { ...x, stop: true, label } : x)) });
    return say(`${label ?? p.ident} is already on the route. It will now stay there when you re-route.`);
  }
  const sid = findProc(s.depData?.sids, s.plan.sid), star = findProc(s.arrData?.stars, s.plan.star);
  const side = sid && passes(sidLegs(sid, s.plan.depRwy, s.plan.sidTrans), p) ? 'dep' : star && passes(starLegs(star, s.plan.arrRwy, s.plan.starTrans), p) ? 'arr' : null;
  if (side) {
    if (!s.plan.flown[side].some((x) => x.ident === p.ident)) commit({ ...s.plan, flown: { ...s.plan.flown, [side]: [...s.plan.flown[side], p] } });
    find();
    return say(`${side === 'dep' ? sid!.n : star!.n} already flies over ${label ?? p.ident}.`);
  }
  const { start, end } = anchors(s);
  // Where it adds the least distance.
  const seq = [start, ...s.plan.points, end];
  let at = s.plan.points.length, least = Infinity;
  for (let k = 0; k <= s.plan.points.length; k++) {
    const a = seq[k], b = seq[k + 1];
    const extra = a && b ? dist(a, p) + dist(p, b) - dist(a, b) : a ? dist(a, p) : b ? dist(p, b) : 0;
    if (extra < least || (extra === least && !b)) (least = extra), (at = k);
  }
  const points = [...s.plan.points.slice(0, at), p, ...s.plan.points.slice(at)];
  commit({ ...s.plan, points: relink(points, at, at + 1) });
  find();
  const dep = depOf(s.plan), arr = arrOf(s.plan);
  const name = label ?? p.ident;
  // Close to an airport, the SID or STAR often flies away from the place first.
  const next = seq.slice(1).find((x) => x);
  const before = seq.slice(0, -1).findLast((x) => x);
  if (s.plan.sid && dep && next && at === 0 && least - (dist(dep, p) + dist(p, next) - dist(dep, next)) > 25)
    return say(`${name} added. It is close to ${dep.ident}, and ${s.plan.sid} flies past it first.`, { label: `Leave without ${s.plan.sid}`, run: () => rebuild({ sid: '', sidTrans: '' }) });
  if (s.plan.star && arr && before && least - (dist(before, p) + dist(p, arr) - dist(before, arr)) > 25)
    return say(`${name} added. It is close to ${arr.ident}, so you fly back out to join ${s.plan.star}.`, { label: `Arrive without ${s.plan.star}`, run: () => rebuild({ star: '', starTrans: '' }) });
  say(`${name} added to the route.`, { label: 'Undo', run: () => void undo() });
}

export const addSpot = (p: LatLon, label?: string) => {
  const q = { lat: p.lat, lon: wrapLon(p.lon) };
  addStop({ ident: coordIdent(q), ...q, kind: 'user', region: '' }, label);
};

export function removePoint(p: RoutePoint) {
  const plan = get().plan;
  const i = plan.points.indexOf(p);
  if (i < 0) return;
  commit({ ...plan, points: relink(plan.points.filter((x) => x !== p), i, i) });
  find();
}
export function movePoint(p: RoutePoint, by: -1 | 1) {
  const plan = get().plan;
  const i = plan.points.indexOf(p), j = i + by;
  if (i < 0 || j < 0 || j >= plan.points.length) return;
  const points = [...plan.points];
  [points[i], points[j]] = [points[j], points[i]];
  commit({ ...plan, points: relink(points, Math.min(i, j), Math.max(i, j) + 1) });
  find();
}

export async function applyText(text: string): Promise<string[]> {
  const s = get();
  const { plan, warnings } = await parseRoute(text, s.plan);
  const [depData, arrData] = await Promise.all([loadAirport(plan.dep), loadAirport(plan.arr)]);
  // Keep the user's own stops marked.
  const stops = stopsOf(s.plan);
  plan.points = plan.points.map((p) => {
    const o = stops.find((x) => x.ident === p.ident && dist(x, p) < 1);
    return o ? { ...p, stop: true, label: o.label } : p;
  });
  const sid = findProc(depData.sids, plan.sid), star = findProc(arrData.stars, plan.star);
  plan.flown = splitStops(stops, sid ? sidLegs(sid, plan.depRwy, plan.sidTrans) : [], star ? starLegs(star, plan.arrRwy, plan.starTrans) : []).flown;
  if (plan.arr === s.plan.arr && findApp(arrData, s.plan.app)?.r === plan.arrRwy) Object.assign(plan, { app: s.plan.app, appTrans: s.plan.appTrans });
  commit(plan, { depData, arrData, chosen: true });
  find();
  return warnings;
}

export function clearAll() {
  commit(EMPTY_PLAN, { chosen: false, depData: null, arrData: null, options: [], focus: '', cruiseSet: false, notice: null });
}

// ───────────── settings ─────────────

export function setAircraft(aircraft: string) { set({ aircraft, cruiseSet: false }); find(); }
export function setCruise(cruise: number) { set({ cruise, cruiseSet: true }); find(); }
export function setMode(mode: State['mode']) {
  set({ mode });
  if (mode === 'suggested') find();
}
export function setAirways(airways: boolean) { set({ airways }); rebuild({}); }
export const toggleLayer = (id: LayerId) => set((s) => ({ layers: { ...s.layers, [id]: !s.layers[id] } }));

// ───────────── link and last session ─────────────

export function shareHash(s: State): string {
  const q = new URLSearchParams();
  if (s.plan.dep) q.set('from', s.plan.dep);
  if (s.plan.arr) q.set('to', s.plan.arr);
  if (s.plan.altn) q.set('altn', s.plan.altn);
  if (s.chosen && s.plan.dep && s.plan.arr) {
    q.set('route', textOf(s));
    if (s.plan.depRwy) q.set('drwy', s.plan.depRwy);
    if (s.plan.arrRwy) q.set('arwy', s.plan.arrRwy);
    if (s.plan.app) q.set('app', s.plan.app);
    if (s.plan.appTrans) q.set('apptrans', s.plan.appTrans);
  }
  const stops = stopsOf(s.plan);
  if (stops.length) q.set('stops', stops.map((p) => [p.ident, p.lat.toFixed(4), p.lon.toFixed(4), p.label ?? ''].join('~')).join('|'));
  q.set('ac', s.aircraft);
  if (s.cruiseSet) q.set('alt', String(s.cruise));
  return q.toString();
}

async function restore(hash: string) {
  const q = new URLSearchParams(hash);
  const has = (k: string) => { const v = (q.get(k) ?? '').toUpperCase(); return airportByIdent.has(v) ? v : ''; };
  const alt = Number(q.get('alt'));
  set({ ...(q.get('ac') ? { aircraft: aircraftById(q.get('ac')!).id } : {}), ...(alt >= 1000 && alt <= 60000 ? { cruise: alt, cruiseSet: true } : {}) });
  const plan: Plan = { ...EMPTY_PLAN, dep: has('from'), arr: has('to'), altn: has('altn') };
  for (const row of (q.get('stops') ?? '').split('|').filter(Boolean)) {
    const [ident, la, lo, label] = row.split('~');
    const lat = Number(la), lon = Number(lo);
    if (!ident || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90) continue;
    const spot = ident.length > 5;
    plan.points.push({ ...(spot ? { ident: coordIdent({ lat, lon }), lat, lon, kind: 'user' as const, via: 'DCT' } : matchFix(ident, lat, lon)), stop: true, ...(label ? { label } : {}) });
  }
  const [depData, arrData] = await Promise.all([plan.dep ? loadAirport(plan.dep) : null, plan.arr ? loadAirport(plan.arr) : null]);
  set({ plan, depData, arrData });
  const route = q.get('route');
  if (route && plan.dep && plan.arr) {
    set({ plan: { ...plan, depRwy: q.get('drwy') ?? '', arrRwy: q.get('arwy') ?? '' } });
    await applyText(`${plan.dep} ${route} ${plan.arr}`);
    const app = findApp(arrData, q.get('app') ?? '');
    if (app) set({ plan: { ...get().plan, app: app.n, appTrans: app.t.some((t) => t.n === q.get('apptrans')) ? q.get('apptrans')! : '' } });
  } else find();
  set({ past: [] });
}

export async function start() {
  set({ status: 'loading' });
  try { await loadNavData(); } catch (e) { console.error(e); return set({ status: 'error' }); }
  try {
    const last = stored('last', { hash: '' }).hash;
    const hash = location.hash.slice(1) || last;
    if (hash) await restore(hash);
  } catch (e) { console.error(e); say('The saved route could not be opened.'); }
  set({ status: 'ready' });
  useStore.subscribe((s, p) => {
    if (s.aircraft !== p.aircraft || s.theme !== p.theme || s.layers !== p.layers) store('prefs', { aircraft: s.aircraft, theme: s.theme, layers: s.layers });
    if (s.plan === p.plan && s.chosen === p.chosen && s.aircraft === p.aircraft && s.cruise === p.cruise) return;
    const h = shareHash(s);
    store('last', { hash: h });
    history.replaceState(null, '', `#${h}`);
  });
}
