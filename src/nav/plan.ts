/** The flight plan: what the user chose, and the path that follows from it. */
import type { Airport, AirportData, Approach, LegRow, Procedure } from './db.ts';
import { dist, type LatLon } from './geo.ts';

export interface RoutePoint extends LatLon {
  ident: string;
  /** Airway flown to get here, or DCT. */
  via: string;
  kind: 'vor' | 'ndb' | 'wpt' | 'user' | 'airport';
  region?: string;
  airport?: string;
  /** En-route fix number, for airway lookups. */
  index?: number;
  /** Chosen by the user: suggested routes must pass here. */
  stop?: boolean;
  /** Name shown for places added from the search box. */
  label?: string;
}

export interface Plan {
  dep: string; arr: string; altn: string;
  depRwy: string; sid: string; sidTrans: string;
  points: RoutePoint[];
  star: string; starTrans: string; arrRwy: string;
  app: string; appTrans: string;
  /** The user's stops that the SID or the STAR already flies over, so they are not in `points`. */
  flown: { dep: RoutePoint[]; arr: RoutePoint[] };
}
export const EMPTY_PLAN: Plan = { dep: '', arr: '', altn: '', depRwy: '', sid: '', sidTrans: '', points: [], star: '', starTrans: '', arrRwy: '', app: '', appTrans: '', flown: { dep: [], arr: [] } };

export type Phase = 'dep' | 'enr' | 'arr' | 'app';
export interface PathLeg extends LatLon {
  ident: string;
  via: string;
  phase: Phase;
  alt?: string;
  spd?: number;
  /** Heading or course leg: a computed place, not a real waypoint. */
  pseudo?: boolean;
  /** Radar vectors before this point. */
  gap?: boolean;
  point?: RoutePoint;
}

export const findProc = (list: Procedure[] | undefined, name: string) => list?.find((p) => p.n === name);
export const findApp = (d: AirportData | null, name: string): Approach | undefined => d?.apps.find((a) => a.n === name);

/** The longest runway a procedure serves. */
export function bestRunway(d: AirportData | null, served?: string[]): string {
  const rows = (d?.rwys ?? []).filter((r) => !served || served.includes(r[0]));
  return rows.reduce((a, b) => (b[4] > (a?.[4] ?? 0) ? b : a), rows[0])?.[0] ?? '';
}

export function sidLegs(p: Procedure, rwy: string, trans: string): LegRow[] {
  return [...(p.rwy[rwy] ?? Object.values(p.rwy)[0] ?? []), ...p.c, ...(p.t.find((t) => t.n === trans)?.l ?? [])];
}
export function starLegs(p: Procedure, rwy: string, trans: string): LegRow[] {
  return [...(p.t.find((t) => t.n === trans)?.l ?? []), ...p.c, ...(p.rwy[rwy] ?? Object.values(p.rwy)[0] ?? [])];
}

/** Where a SID hands over to the route; null when it ends in radar vectors with no fix. */
export function sidExit(p: Procedure, rwy: string, trans: string): LegRow | null {
  const last = sidLegs(p, rwy, trans).at(-1);
  return last && !((last[5] ?? 0) & 1) && !last[0].startsWith('RW') ? last : null;
}
export const starEntry = (p: Procedure, rwy: string, trans: string): LegRow | null => starLegs(p, rwy, trans).find((l) => !((l[5] ?? 0) & 1)) ?? null;

export const passes = (legs: LegRow[], p: RoutePoint) => legs.some((l) => l[0] === p.ident && dist({ lat: l[1], lon: l[2] }, p) < 1);

/** Takes the stops at the start that the SID flies over, and those at the end on the STAR, out of the list. */
export function splitStops(stops: RoutePoint[], sid: LegRow[], star: LegRow[]): { flown: Plan['flown']; rest: RoutePoint[] } {
  let a = 0, b = stops.length;
  while (a < b && passes(sid, stops[a])) a++;
  while (b > a && passes(star, stops[b - 1])) b--;
  return { flown: { dep: stops.slice(0, a), arr: stops.slice(b) }, rest: stops.slice(a, b) };
}
export const allStops = (p: Plan) => [...p.flown.dep, ...p.points.filter((x) => x.stop), ...p.flown.arr];

const same = (a: PathLeg, b: PathLeg) => a.ident === b.ident && dist(a, b) < 1;

export function buildPath(plan: Plan, dep: Airport | undefined, arr: Airport | undefined, depData: AirportData | null, arrData: AirportData | null): PathLeg[] {
  const out: PathLeg[] = [];
  const add = (l: PathLeg) => {
    const prev = out.at(-1);
    if (prev && same(prev, l)) {
      // The hand-over fix is in both parts: keep the constraints of either.
      prev.alt ??= l.alt;
      prev.spd ??= l.spd;
      prev.point ??= l.point;
    } else out.push(l);
  };
  const rows = (legs: LegRow[], via: string, phase: Phase) => {
    for (const [ident, lat, lon, alt, spd, flags = 0] of legs)
      add({ ident, lat, lon, via, phase, ...(alt ? { alt } : {}), ...(spd ? { spd } : {}), ...(flags & 1 ? { pseudo: true } : {}), ...(flags & 2 ? { gap: true } : {}) });
  };
  const sid = findProc(depData?.sids, plan.sid);
  if (dep) {
    const rw = depData?.rwys.find((r) => r[0] === (plan.depRwy || (sid ? bestRunway(depData, sid.r) : '')));
    add({ ident: dep.ident, lat: rw?.[2] ?? dep.lat, lon: rw?.[3] ?? dep.lon, via: '', phase: 'dep' });
    if (sid) rows(sidLegs(sid, plan.depRwy || bestRunway(depData, sid.r), plan.sidTrans).filter((l) => !l[0].startsWith('RW')), sid.n, 'dep');
  }
  for (const p of plan.points) add({ ident: p.ident, lat: p.lat, lon: p.lon, via: p.via, phase: 'enr', point: p });
  const star = findProc(arrData?.stars, plan.star);
  const app = findApp(arrData, plan.app);
  if (star) rows(starLegs(star, plan.arrRwy || bestRunway(arrData, star.r), plan.starTrans), star.n, 'arr');
  if (app) {
    const legs = [...(app.t.find((t) => t.n === plan.appTrans)?.l ?? []), ...app.l];
    // Join the approach where the arrival already meets it.
    const at = legs.findIndex((l) => out.at(-1)?.ident === l[0]);
    rows(at > 0 ? legs.slice(at) : legs, app.n, 'app');
  }
  if (arr) add({ ident: arr.ident, lat: arr.lat, lon: arr.lon, via: app ? app.n : 'DCT', phase: app ? 'app' : star ? 'arr' : 'enr' });
  return out;
}

/** The route as filed: SID, exit, airways and fixes, entry, STAR. */
export function routeText(plan: Plan, depData: AirportData | null, arrData: AirportData | null): string {
  const w: string[] = [];
  let at = '';
  const sid = findProc(depData?.sids, plan.sid);
  const star = findProc(arrData?.stars, plan.star);
  if (sid) {
    w.push(sid.n);
    at = sidExit(sid, plan.depRwy || bestRunway(depData, sid.r), plan.sidTrans)?.[0] ?? '';
    if (at) w.push(at);
  }
  const pts = plan.points.map((p) => ({ ident: p.ident, via: p.via }));
  const entry = star && starEntry(star, plan.arrRwy || bestRunway(arrData, star.r), plan.starTrans)?.[0];
  if (entry && (pts.at(-1)?.ident ?? at) !== entry) pts.push({ ident: entry, via: 'DCT' });
  pts.forEach((p, i) => {
    if (p.ident === at && i === 0) return;
    if (p.via !== 'DCT' && pts[i + 1]?.via === p.via) return; // passes through on the same airway
    w.push(p.via, p.ident);
  });
  if (star) w.push(star.n);
  return w.join(' ') || 'DCT';
}
