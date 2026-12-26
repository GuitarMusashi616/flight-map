/**
 * Route finding over the real airways: A* from the ends of the SIDs to the starts of the STARs. The
 * cost is the distance flown plus penalties for changing airway, flying direct and using airways of
 * the other level, so that the result reads like a filed route. Airways are flown both ways: the data
 * says nothing about one-way ones. Where the airways end (oceans) the search may jump between the
 * coasts, and the jump is then filled with real waypoints near the great circle.
 */
import { chains, chainsByName, fixAt, fixCount, fixesNear, fixIdent, fixLat, fixLon, lookup, type Airport, type AirportData, type Procedure } from './db.ts';
import { along, dist, pathLength, RAD, type LatLon } from './geo.ts';
import { bestRunway, buildPath, EMPTY_PLAN, passes, routeText, sidExit, sidLegs, splitStops, starEntry, starLegs, type Plan, type RoutePoint } from './plan.ts';

const CHANGE_NM = 12;
const DCT_FACTOR = 1.2;
const DCT_NM = 12;
const JOIN_NM = 90;
const WRONG_LEVEL = 1.35;

interface Graph {
  lat: Float64Array; lon: Float64Array;
  start: Int32Array; to: Int32Array; awy: Int32Array; level: Uint8Array;
  names: string[];
  grid: Map<number, number[]>;
}
let graph: Graph | null = null;
const cell = (lat: number, lon: number) => Math.floor(lat + 90) * 360 + ((Math.floor(lon + 180) % 360) + 360) % 360;

function build(): Graph {
  const n = fixCount;
  const names: string[] = [];
  const idx = new Map<string, number>();
  const deg = new Int32Array(n + 1);
  const e: number[] = [];
  for (const c of chains) {
    let k = idx.get(c.name);
    if (k === undefined) idx.set(c.name, (k = names.push(c.name) - 1));
    for (let i = 1; i < c.fixes.length; i++) {
      const a = c.fixes[i - 1], b = c.fixes[i];
      e.push(a, b, k, c.level, b, a, k, c.level);
      deg[a]++;
      deg[b]++;
    }
  }
  const start = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) start[i + 1] = start[i] + deg[i];
  const fill = start.slice(0, n);
  const m = e.length / 4;
  const g: Graph = { lat: new Float64Array(n), lon: new Float64Array(n), start, to: new Int32Array(m), awy: new Int32Array(m), level: new Uint8Array(m), names, grid: new Map() };
  for (let i = 0; i < e.length; i += 4) {
    const p = fill[e[i]]++;
    g.to[p] = e[i + 1];
    g.awy[p] = e[i + 2];
    g.level[p] = e[i + 3];
  }
  for (let i = 0; i < n; i++) {
    if (!deg[i]) continue;
    g.lat[i] = fixLat(i);
    g.lon[i] = fixLon(i);
    const c = cell(g.lat[i], g.lon[i]);
    const l = g.grid.get(c);
    if (l) l.push(i);
    else g.grid.set(c, [i]);
  }
  return g;
}
const getGraph = () => (graph ??= build());
const onAirway = (g: Graph, i: number) => g.start[i + 1] > g.start[i];

const R2 = 2 * 3440.065;
function d4(la1: number, lo1: number, la2: number, lo2: number) {
  const s = Math.sin(((la2 - la1) * RAD) / 2), t = Math.sin(((lo2 - lo1) * RAD) / 2);
  return R2 * Math.asin(Math.min(1, Math.sqrt(s * s + Math.cos(la1 * RAD) * Math.cos(la2 * RAD) * t * t)));
}

function near(g: Graph, p: LatLon, nm: number): number[] {
  const out: number[] = [];
  const dLat = Math.ceil(nm / 60);
  const dLon = Math.min(179, Math.ceil(nm / (60 * Math.max(0.05, Math.cos(p.lat * RAD)))));
  for (let a = -dLat; a <= dLat; a++)
    for (let b = -dLon; b <= dLon; b++)
      for (const i of g.grid.get(cell(p.lat + a, p.lon + b)) ?? []) if (d4(p.lat, p.lon, g.lat[i], g.lon[i]) <= nm) out.push(i);
  return out;
}

class Heap {
  ids: number[] = [];
  keys: number[] = [];
  get size() { return this.ids.length; }
  push(id: number, key: number) {
    const { ids, keys } = this;
    let i = ids.push(id) - 1;
    keys.push(key);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      ids[i] = ids[p]; keys[i] = keys[p];
      i = p;
    }
    ids[i] = id; keys[i] = key;
  }
  pop(): number {
    const { ids, keys } = this;
    const top = ids[0], id = ids.pop()!, key = keys.pop()!;
    if (ids.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= ids.length) break;
        if (c + 1 < ids.length && keys[c + 1] < keys[c]) c++;
        if (keys[c] >= key) break;
        ids[i] = ids[c]; keys[i] = keys[c];
        i = c;
      }
      ids[i] = id; keys[i] = key;
    }
    return top;
  }
}

interface End { p: RoutePoint; cost: number; proc?: Procedure; trans?: string; rwy?: string }
interface Found { from: End; to: End; points: RoutePoint[]; cost: number }

const toPoint = (i: number, via: string): RoutePoint => {
  const f = fixAt(i);
  return { ident: f.ident, lat: f.lat, lon: f.lon, region: f.region, kind: f.kind, via, ...(i < fixCount ? { index: i } : { airport: f.airport }) };
};
const pairKey = (a: number, b: number) => (a < b ? a * 1e6 + b : b * 1e6 + a);

/** Jumps across stretches of the great circle that have no airways around. */
function jumps(g: Graph, a: LatLon, b: LatLon): Map<number, number[]> {
  const out = new Map<number, number[]>();
  const n = Math.ceil(dist(a, b) / 60);
  let last: LatLon | null = a, gap = 0;
  for (let k = 1; k <= n; k++) {
    const p = along(a, b, k / n);
    const empty = k < n && near(g, p, 90).length < 3;
    if (empty) { gap++; continue; }
    if (gap >= 4 && last) {
      const pick = (c: LatLon) => near(g, c, 240).sort((x, y) => dist(c, { lat: g.lat[x], lon: g.lon[x] }) - dist(c, { lat: g.lat[y], lon: g.lon[y] })).filter((_, i) => i % 3 === 0).slice(0, 40);
      const exits = pick(p);
      for (const i of pick(last)) out.set(i, [...(out.get(i) ?? []), ...exits]);
    }
    gap = 0;
    last = p;
  }
  return out;
}

function search(g: Graph, from: End[], to: End[], high: boolean, used: Map<number, number>): Found | null {
  const wanted = high ? 2 : 1;
  const G = new Map<number, number>(), prev = new Map<number, number>(), via = new Map<number, number>(), src = new Map<number, number>();
  const exit = new Map<number, { cost: number; t: number }>();
  let best = Infinity, bestNode = -1, bestDirect: [number, number] | null = null;
  const link = (p: RoutePoint, fn: (i: number, cost: number) => void) => {
    if (p.index !== undefined && onAirway(g, p.index)) fn(p.index, 0);
    for (const i of near(g, p, JOIN_NM)) if (i !== p.index) fn(i, d4(p.lat, p.lon, g.lat[i], g.lon[i]) * DCT_FACTOR + DCT_NM);
  };
  to.forEach((t, k) => link(t.p, (i, c) => {
    const cost = c + t.cost;
    if (cost < (exit.get(i)?.cost ?? Infinity)) exit.set(i, { cost, t: k });
  }));
  const targets = to.map((t) => t.p);
  const minEnd = Math.min(...to.map((t) => t.cost));
  const h = (i: number) => {
    let m = Infinity;
    for (const t of targets) m = Math.min(m, d4(g.lat[i], g.lon[i], t.lat, t.lon));
    return m + minEnd;
  };
  const open = new Heap();
  from.forEach((s, k) => {
    link(s.p, (i, c) => {
      const cost = c + s.cost;
      if (cost < (G.get(i) ?? Infinity)) {
        G.set(i, cost); prev.set(i, -1); via.set(i, -1); src.set(i, k);
        open.push(i, cost + h(i));
      }
    });
    to.forEach((t, j) => {
      const d = dist(s.p, t.p);
      const cost = s.cost + t.cost + (d < 1 ? 0 : d * (d < 250 ? 1.12 : 1.3) + DCT_NM);
      if (cost < best) (best = cost), (bestDirect = [k, j]);
    });
  });
  let mid: LatLon[] = [from[0].p, to[0].p];
  for (const s of from) if (dist(s.p, to[0].p) < dist(mid[0], mid[1])) mid = [s.p, to[0].p];
  const jump = jumps(g, mid[0], mid[1]);
  const closed = new Set<number>();
  while (open.size && open.keys[0] < best) {
    const i = open.pop();
    if (closed.has(i)) continue;
    closed.add(i);
    const gi = G.get(i)!;
    const x = exit.get(i);
    if (x && gi + x.cost < best) (best = gi + x.cost), (bestNode = i), (bestDirect = null);
    const inAwy = via.get(i)!;
    const relax = (j: number, cost: number, awy: number) => {
      if (closed.has(j) || cost >= (G.get(j) ?? Infinity)) return;
      G.set(j, cost); prev.set(j, i); via.set(j, awy); src.set(j, src.get(i)!);
      open.push(j, cost + h(j));
    };
    for (let e = g.start[i]; e < g.start[i + 1]; e++) {
      const j = g.to[e];
      let c = d4(g.lat[i], g.lon[i], g.lat[j], g.lon[j]);
      if (!(g.level[e] & wanted)) c *= WRONG_LEVEL;
      const u = used.get(pairKey(i, j));
      if (u) c *= 1 + 0.12 * u;
      if (inAwy >= 0 && inAwy !== g.awy[e]) c += CHANGE_NM;
      relax(j, gi + c, g.awy[e]);
    }
    for (const j of jump.get(i) ?? []) relax(j, gi + d4(g.lat[i], g.lon[i], g.lat[j], g.lon[j]) * 1.03 + DCT_NM, -1);
  }
  if (bestDirect) {
    const [k, j] = bestDirect as [number, number];
    return { from: from[k], to: to[j], points: [{ ...to[j].p, via: 'DCT' }], cost: best };
  }
  if (bestNode < 0) return null;
  const nodes: number[] = [];
  for (let i = bestNode; i >= 0; i = prev.get(i)!) nodes.unshift(i);
  const f = from[src.get(bestNode)!], t = to[exit.get(bestNode)!.t];
  const points = nodes.map((i) => toPoint(i, via.get(i)! < 0 ? 'DCT' : g.names[via.get(i)!]));
  if (f.p.index === nodes[0]) points.shift();
  if (t.p.index !== nodes.at(-1)) points.push({ ...t.p, via: 'DCT' });
  return { from: f, to: t, points, cost: best };
}

/** Real waypoints close to the great circle from a to b, about `step` NM apart (coordinates over empty ocean). */
export function directPoints(a: LatLon, b: LatLon, step = 220): RoutePoint[] {
  const total = dist(a, b);
  const n = Math.round(total / step);
  const out: RoutePoint[] = [];
  for (let k = 1; k < n; k++) {
    const p = along(a, b, k / n);
    const c = fixesNear(p, 45).filter((x) => x.fix.index !== undefined && x.fix.ident.length >= 3 && (x.fix.kind !== 'wpt' || /^[A-Z]{5}$/.test(x.fix.ident)));
    let best = -1, score = 45;
    for (const { fix, d } of c) {
      const off = dist(a, fix) + dist(fix, b) - total;
      const s = off * 4 + d * 0.3 - (fix.kind === 'vor' ? 3 : 0);
      if (s < score) (score = s), (best = fix.index!);
    }
    if (best >= 0) out.push(toPoint(best, 'DCT'));
    else if (total > 600) {
      const lat = Math.round(p.lat), lon = Math.round(p.lon);
      const ident = `${String(Math.abs(lat)).padStart(2, '0')}${lat < 0 ? 'S' : 'N'}${String(Math.abs(lon)).padStart(3, '0')}${lon < 0 ? 'W' : 'E'}`;
      out.push({ ident, lat, lon, kind: 'user', via: 'DCT' });
    }
  }
  return out;
}

/** Fills direct legs longer than 500 NM with waypoints. */
function fillLong(from: LatLon, pts: RoutePoint[]): RoutePoint[] {
  const out: RoutePoint[] = [];
  let prev = from;
  for (const p of pts) {
    if (p.via === 'DCT' && dist(prev, p) > 500) out.push(...directPoints(prev, p, 300));
    out.push(p);
    prev = p;
  }
  return out;
}

function matchFix(ident: string, lat: number, lon: number): RoutePoint {
  for (const f of lookup(ident)) if (dist(f, { lat, lon }) < 1) return { ident, lat, lon, kind: f.kind, region: f.region, via: 'DCT', ...(f.index !== undefined ? { index: f.index } : { airport: f.airport }) };
  return { ident, lat, lon, kind: 'wpt', via: 'DCT' };
}

/** Penalty (NM) for leaving out the SID or the STAR where there are some. */
const NO_PROC_NM = 70;
/** The same for a SID that is only radar vectors. */
const VECTORS_NM = 30;

function ends(kind: 'sid' | 'star', ap: Airport, data: AirportData, rwy: string, toward: LatLon, limit = 16): End[] {
  const out: End[] = [];
  const list = kind === 'sid' ? data.sids : data.stars;
  for (const proc of list) {
    if (rwy && !proc.r.includes(rwy)) continue;
    const r = rwy || bestRunway(data, proc.r);
    for (const trans of proc.t.length ? proc.t.map((t) => t.n) : ['']) {
      const fix = kind === 'sid' ? sidExit(proc, r, trans) : starEntry(proc, r, trans);
      if (!fix) continue;
      const legs = (kind === 'sid' ? sidLegs : starLegs)(proc, r, trans).map(([, lat, lon]) => ({ lat, lon }));
      const len = pathLength(kind === 'sid' ? [ap, ...legs] : [...legs, ap]);
      out.push({ p: matchFix(fix[0], fix[1], fix[2]), cost: len, proc, trans, rwy: r });
    }
  }
  const est = (e: End) => e.cost + dist(e.p, toward);
  out.sort((a, b) => est(a) - est(b));
  const none: End = { p: { ident: ap.ident, lat: ap.lat, lon: ap.lon, kind: 'airport', via: 'DCT' }, cost: list.length ? NO_PROC_NM : 0 };
  // A SID without an exit fix: radar vectors to the first fix of the route.
  const vectors = kind === 'sid' && list.find((p) => p.v && !p.t.length && (!rwy || p.r.includes(rwy)));
  if (vectors) Object.assign(none, { proc: vectors, trans: '', rwy: rwy || bestRunway(data, vectors.r), cost: VECTORS_NM });
  return [...out.slice(0, limit), none];
}

export interface RouteOption {
  id: string;
  title: string;
  plan: Plan;
  text: string;
  nm: number;
  path: ReturnType<typeof buildPath>;
}

export interface FindRequest {
  dep: Airport; arr: Airport; depData: AirportData; arrData: AirportData;
  /** Keep the user's runways. */
  depRwy: string; arrRwy: string;
  altn: string;
  stops: RoutePoint[];
  cruise: number;
}

/** A handful of different routes, the best first. */
export function findRoutes(q: FindRequest): RouteOption[] {
  const g = getGraph();
  const first = q.stops[0] ?? q.arr;
  const last = q.stops.at(-1) ?? q.dep;
  const from = ends('sid', q.dep, q.depData, q.depRwy, first);
  const to = ends('star', q.arr, q.arrData, q.arrRwy, last);
  const direct = pathLength([q.dep, ...q.stops, q.arr]);
  const used = new Map<number, number>();
  const procUse = new Map<string, number>();
  const options: RouteOption[] = [];

  const add = (title: string, a: End, b: End, points: RoutePoint[], flown: Plan['flown'] = EMPTY_PLAN.flown) => {
    // The path of the STAR and the airport itself supply the last point.
    const pts = points.filter((p, i) => !(i === points.length - 1 && p.kind === 'airport' && !p.stop));
    const plan: Plan = {
      ...EMPTY_PLAN, dep: q.dep.ident, arr: q.arr.ident, altn: q.altn, points: pts, flown,
      depRwy: q.depRwy || a.rwy || bestRunway(q.depData), sid: a.proc?.n ?? '', sidTrans: a.trans ?? '',
      arrRwy: q.arrRwy || b.rwy || bestRunway(q.arrData), star: b.proc?.n ?? '', starTrans: b.trans ?? '',
    };
    const text = routeText(plan, q.depData, q.arrData);
    if (options.some((o) => o.text === text)) return;
    const path = buildPath(plan, q.dep, q.arr, q.depData, q.arrData);
    options.push({ id: text, title, plan, text, path, nm: pathLength(path) });
  };

  const penal = (list: End[]) => list.map((e) => ({ ...e, cost: e.cost + (procUse.get(e.proc?.n ?? '') ?? 0) * Math.max(10, direct * 0.04) }));
  const run = (title: string, start: End[], stops: RoutePoint[], finish: End[], flown: Plan['flown'] = EMPTY_PLAN.flown) => {
    let a: End | null = null, b: End | null = null;
    const points: RoutePoint[] = [];
    for (const t of [...stops.map((s): End[] => [{ p: { ...s }, cost: 0 }]), finish]) {
      const r = search(g, start, t, q.cruise >= 18000, used);
      if (!r) return false;
      a ??= r.from;
      b = r.to;
      const pts = fillLong(r.from.p, r.points);
      let p0: RoutePoint = r.from.p;
      for (const p of pts) {
        if (p0.index !== undefined && p.index !== undefined) used.set(pairKey(p0.index, p.index), (used.get(pairKey(p0.index, p.index)) ?? 0) + 1);
        p0 = p;
      }
      points.push(...pts);
      start = [{ p: r.to.p, cost: 0 }];
    }
    for (const e of [a!, b!]) if (e.proc) procUse.set(e.proc.n, (procUse.get(e.proc.n) ?? 0) + 1);
    add(title, a!, b!, points, flown);
    return true;
  };
  // A SID or STAR that flies over the user's stops by itself.
  if (q.stops.length) {
    const legs = (e: End, k: 'sid' | 'star') => (e.proc ? (k === 'sid' ? sidLegs : starLegs)(e.proc, e.rwy!, e.trans!) : []);
    const over = (list: End[], k: 'sid' | 'star', p: RoutePoint) => list.filter((e) => passes(legs(e, k), p));
    const byDep = over(ends('sid', q.dep, q.depData, q.depRwy, first, 999), 'sid', first as RoutePoint);
    const byArr = over(ends('star', q.arr, q.arrData, q.arrRwy, last, 999), 'star', last as RoutePoint);
    for (const e of [...byDep].sort((x, y) => x.cost + dist(x.p, q.arr) - y.cost - dist(y.p, q.arr)).slice(0, 1)) {
      const { flown, rest } = splitStops(q.stops, legs(e, 'sid'), []);
      run(`${e.proc!.n} flies over ${(first as RoutePoint).label ?? (first as RoutePoint).ident}`, [e], rest, to, flown);
    }
    for (const e of [...byArr].sort((x, y) => x.cost + dist(x.p, q.dep) - y.cost - dist(y.p, q.dep)).slice(0, 1)) {
      const { flown, rest } = splitStops(q.stops, [], legs(e, 'star'));
      run(`${e.proc!.n} flies over ${(last as RoutePoint).label ?? (last as RoutePoint).ident}`, from, rest, [e], flown);
    }
  }
  const max = options.length + 4;
  for (let n = 0; n < 7 && options.length < max; n++) if (!run('', penal(from), q.stops, penal(to))) break;
  // Published procedures come before a slightly shorter route without them.
  const rank = (o: RouteOption) => o.nm + (!o.plan.sid && q.depData.sids.length ? 40 : 0) + (!o.plan.star && q.arrData.stars.length ? 40 : 0);
  options.sort((x, y) => rank(x) - rank(y));

  // And one that ignores the airways.
  const cheapest = (list: End[], p: LatLon) => list.reduce((m, e) => (e.cost + dist(e.p, p) < m.cost + dist(m.p, p) ? e : m));
  const a = cheapest(from, first), b = cheapest(to, last);
  const pts: RoutePoint[] = [];
  let at: LatLon = a.p;
  for (const p of [...q.stops, { ...b.p, via: 'DCT' }]) {
    pts.push(...directPoints(at, p, 250), { ...p, via: 'DCT' });
    at = p;
  }
  // Same place twice when the SID ends where the STAR starts.
  add('Direct', a, b, pts.filter((p, i) => i || dist(p, a.p) > 0.5));

  options.filter((o) => !o.title).forEach((o, i) => (o.title = i === 0 ? 'Recommended' : 'Alternative'));
  return options;
}

/** Joins the chosen SID and STAR (an undefined transition means: pick the best one) by way of the stops. */
export function connect(q: FindRequest, pick: { sid: string; sidTrans?: string; star: string; starTrans?: string }, airways: boolean): Plan {
  const g = getGraph();
  const one = (kind: 'sid' | 'star', ap: Airport, data: AirportData, rwy: string, name: string, trans: string | undefined, toward: LatLon): End[] => {
    const none: End = { p: { ident: ap.ident, lat: ap.lat, lon: ap.lon, kind: 'airport', via: 'DCT' }, cost: 0 };
    const proc = (kind === 'sid' ? data.sids : data.stars).find((p) => p.n === name);
    if (!proc) return [none];
    const only: AirportData = { ...data, sids: [proc], stars: [proc] };
    const list = ends(kind, ap, only, rwy && proc.r.includes(rwy) ? rwy : '', toward).filter((e) => e.proc && (trans === undefined || e.trans === trans));
    // A SID that ends in radar vectors has no exit fix: go on from the airport.
    return list.length ? list : [{ ...none, proc, trans: trans ?? '', rwy: rwy || bestRunway(data, proc.r) }];
  };
  let start = one('sid', q.dep, q.depData, q.depRwy, pick.sid, pick.sidTrans, q.stops[0] ?? q.arr);
  const finish = one('star', q.arr, q.arrData, q.arrRwy, pick.star, pick.starTrans, q.stops.at(-1) ?? q.dep);
  if (!airways) {
    const near = (l: End[], p: LatLon) => [l.reduce((m, e) => (e.cost + dist(e.p, p) < m.cost + dist(m.p, p) ? e : m))];
    start = near(start, q.stops[0] ?? q.arr);
    finish.splice(0, finish.length, ...near(finish, q.stops.at(-1) ?? q.dep));
  }
  let a: End | undefined, b: End | undefined;
  const points: RoutePoint[] = [];
  // Stops on the parts that every transition shares need no detour.
  const s0 = start[0], f0 = finish[0];
  const { flown, rest } = splitStops(q.stops,
    s0?.proc ? sidLegs(s0.proc, s0.rwy ?? '', start.length === 1 ? s0.trans ?? '' : '') : [],
    f0?.proc ? starLegs(f0.proc, f0.rwy ?? '', finish.length === 1 ? f0.trans ?? '' : '') : []);
  for (const t of [...rest.map((s): End[] => [{ p: s, cost: 0 }]), finish]) {
    const r: Found = (airways ? search(g, start, t, q.cruise >= 18000, new Map()) : null) ?? { from: start[0], to: t[0], points: [{ ...t[0].p, via: 'DCT' }], cost: 0 };
    a ??= r.from;
    b = r.to;
    points.push(...(airways ? fillLong(r.from.p, r.points) : r.points));
    start = [{ p: r.to.p, cost: 0 }];
  }
  if (b && !q.stops.includes(b.p) && b.p.kind === 'airport') points.pop();
  return {
    ...EMPTY_PLAN, dep: q.dep.ident, arr: q.arr.ident, altn: q.altn, points, flown,
    depRwy: a?.proc ? a.rwy ?? q.depRwy : q.depRwy, sid: a?.proc?.n ?? '', sidTrans: a?.trans ?? '',
    arrRwy: b?.proc ? b.rwy ?? q.arrRwy : q.arrRwy, star: b?.proc?.n ?? '', starTrans: b?.trans ?? '',
  };
}

// ───────────── airways between two fixes ─────────────

/** The airway that links two neighbouring fixes, if any; `prefer` wins when it is one of several. */
export function airwayBetween(a: number | undefined, b: number | undefined, prefer?: string): string | null {
  if (a === undefined || b === undefined) return null;
  const g = getGraph();
  let found: string | null = null;
  for (let e = g.start[a]; e < g.start[a + 1]; e++) if (g.to[e] === b) {
    const name = g.names[g.awy[e]];
    if (name === prefer) return name;
    found ??= name;
  }
  return found;
}

/** Fix numbers along airway `name` from fix `a` to a fix called `to`, without `a`; null when it does not go there. */
export function expandAirway(name: string, a: number, to: string): number[] | null {
  if (!chainsByName.has(name)) return null;
  const g = getGraph();
  const k = g.names.indexOf(name);
  const prev = new Map<number, number>([[a, -1]]);
  const queue = [a];
  for (let q = 0; q < queue.length; q++) {
    const i = queue[q];
    if (i !== a && fixIdent(i) === to) {
      const out: number[] = [];
      for (let j = i; j !== a; j = prev.get(j)!) out.unshift(j);
      return out;
    }
    for (let e = g.start[i]; e < g.start[i + 1]; e++) if (g.awy[e] === k && !prev.has(g.to[e])) {
      prev.set(g.to[e], i);
      queue.push(g.to[e]);
    }
  }
  return null;
}
export { toPoint, matchFix };
