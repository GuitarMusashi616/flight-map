/** Reads a typed or pasted route, such as "KMCO JEEMY4 PAINN Q103 CYNTA DCT WHYYT GRNCH5 KATL". */
import { airportByIdent, chainsByName, loadAirport, lookup, type AirportData, type Procedure } from './db.ts';
import { dist, parseCoord, type LatLon } from './geo.ts';
import { bestRunway, EMPTY_PLAN, sidExit, starEntry, type Plan, type RoutePoint } from './plan.ts';
import { expandAirway, matchFix, toPoint } from './router.ts';

export interface Parsed { plan: Plan; warnings: string[] }

/** The sim shortens "ALESO1H" to "ALES1H" (six characters). */
function matchProc(list: Procedure[], token: string): Procedure | undefined {
  const m = /^([A-Z]+)(\d[A-Z]?)$/.exec(token);
  return list.find((p) => p.n === token) ?? (m ? list.find((p) => p.n === m[1].slice(0, 6 - m[2].length) + m[2]) : undefined);
}

export async function parseRoute(text: string, current: Plan): Promise<Parsed> {
  const warnings: string[] = [];
  let tokens = text.toUpperCase().replace(/\.+/g, ' ').split(/\s+/).filter(Boolean)
    .filter((t) => !/^[NKM]\d{3,4}[FAS]\d{3,4}$/.test(t));
  const airportToken = (t?: string) => {
    const [id, rwy = ''] = (t ?? '').split('/');
    return /^[A-Z0-9]{3,4}$/.test(id) && airportByIdent.has(id) ? { id, rwy: rwy.replace(/^RW/, '') } : null;
  };
  const four = (t?: string) => (t ?? '').split('/')[0].length === 4;
  let dep = current.dep, arr = current.arr, depRwy = '', arrRwy = '';
  const first = airportToken(tokens[0]);
  if (first && (four(tokens[0]) || !dep || first.id === dep)) { dep = first.id; depRwy = first.rwy; tokens = tokens.slice(1); }
  const end = airportToken(tokens.at(-1));
  if (end && (four(tokens.at(-1)) || !arr || end.id === arr)) { arr = end.id; arrRwy = end.rwy; tokens = tokens.slice(0, -1); }
  if (!dep || !arr) throw new Error('Start the route with the departure airport and end it with the arrival airport.');
  if (dep === current.dep) depRwy ||= current.depRwy;
  if (arr === current.arr) arrRwy ||= current.arrRwy;
  const [depData, arrData]: AirportData[] = await Promise.all([loadAirport(dep), loadAirport(arr)]);
  const plan: Plan = { ...EMPTY_PLAN, dep, arr, altn: current.altn, points: [] };
  tokens = tokens.map((t) => t.split('/')[0]).filter((t) => t && t !== 'SID' && t !== 'STAR');

  let at: LatLon = airportByIdent.get(dep)!;
  let atIndex: number | undefined;
  const move = (p: RoutePoint) => { at = p; atIndex = p.index; };

  const sid = tokens[0] && matchProc(depData.sids, tokens[0]);
  if (sid) {
    tokens.shift();
    plan.sid = sid.n;
    plan.depRwy = sid.r.includes(depRwy) ? depRwy : bestRunway(depData, sid.r);
    const t = sid.t.find((x) => x.n === tokens[0]) ?? sid.t.find((x) => x.l.at(-1)?.[0] === tokens[0]);
    if (t) plan.sidTrans = t.n;
    const exit = sidExit(sid, plan.depRwy, plan.sidTrans);
    if (exit) {
      move(matchFix(exit[0], exit[1], exit[2]));
      if (tokens[0] === exit[0] || t) tokens.shift();
    }
  } else plan.depRwy = depRwy;

  const star = tokens.length ? matchProc(arrData.stars, tokens.at(-1)!) : undefined;
  if (star) {
    tokens.pop();
    plan.star = star.n;
    plan.arrRwy = star.r.includes(arrRwy) ? arrRwy : bestRunway(arrData, star.r);
    const before = tokens.at(-1);
    plan.starTrans = (star.t.find((x) => x.n === before) ?? star.t.find((x) => x.l[0]?.[0] === before))?.n ?? '';
  } else plan.arrRwy = arrRwy;

  let airway = '';
  for (const t of tokens) {
    if (t === 'DCT') { airway = ''; continue; }
    if (airway) {
      const name = airway;
      airway = '';
      const run = atIndex === undefined ? null : expandAirway(name, atIndex, t);
      if (run) {
        plan.points.push(...run.map((i) => toPoint(i, name)));
        move(plan.points.at(-1)!);
        continue;
      }
      warnings.push(`${name} does not lead to ${t}: flying direct.`);
    }
    const coord = parseCoord(t);
    let p: RoutePoint | null = null;
    if (coord) p = { ident: t, ...coord, kind: 'user', via: 'DCT' };
    else {
      const found = lookup(t).sort((a, b) => dist(a, at) - dist(b, at))[0];
      if (chainsByName.has(t) && (!found || dist(found, at) > 1500 || /\d/.test(t))) { airway = t; continue; }
      if (found) p = { ident: found.ident, lat: found.lat, lon: found.lon, region: found.region, kind: found.kind, via: 'DCT', ...(found.index !== undefined ? { index: found.index } : { airport: found.airport }) };
      else if (airportByIdent.has(t)) {
        const a = airportByIdent.get(t)!;
        p = { ident: t, lat: a.lat, lon: a.lon, kind: 'airport', via: 'DCT' };
      }
    }
    if (!p) { warnings.push(`${t} is not in the navigation data: skipped.`); continue; }
    plan.points.push(p);
    move(p);
  }
  if (airway) warnings.push(`${airway} has no exit fix: skipped.`);
  if (star) {
    const entry = starEntry(star, plan.arrRwy, plan.starTrans);
    if (entry && plan.points.length && plan.points.at(-1)!.ident !== entry[0] && star.t.length && !plan.starTrans) warnings.push(`No ${star.n} transition matches the route: joining at ${entry[0]}.`);
  }
  return { plan, warnings };
}
