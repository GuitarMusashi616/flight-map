/** The navigation database: files made by scripts/setup-navdata.mjs, which documents their formats. */
import { dist, RAD, type LatLon } from './geo.ts';

export type FixKind = 'vor' | 'ndb' | 'wpt' | 'user';
export interface Fix extends LatLon {
  ident: string;
  region: string;
  kind: FixKind;
  /** Index of an en-route fix (the airways refer to it). */
  index?: number;
  /** VOR MHz, NDB kHz. */
  freq?: number;
  name?: string;
  /** Terminal waypoints: the airport they belong to. */
  airport?: string;
  /** East positive. */
  magvar?: number;
}

export interface Airport extends LatLon {
  ident: string; name: string; city: string; place: string; iata: string;
  elev: number; length: number;
  /** 1 has SIDs, 2 has STARs, 4 has approaches. */
  flags: number;
  magvar: number;
}

/** [ident, lat, lon, altitude ("5000", "5000A" at or above, "5000B" at or below, "5000-7000"), speed, flags (1 pseudo point, 2 vectors before it)] */
export type LegRow = [string, number, number, (string | 0)?, number?, number?];
export interface Transition { n: string; l: LegRow[] }
export interface Procedure { n: string; r: string[]; rwy: Record<string, LegRow[]>; c: LegRow[]; t: Transition[]; v?: 1 }
export interface Approach { n: string; r: string; l: LegRow[]; t: Transition[] }
/** [ident, true heading, lat, lon, length ft, elevation ft, "ILS ident freq"] */
export type RunwayRow = [string, number, number, number, number, number, string?];
export interface AirportData {
  rwys: RunwayRow[];
  fixes: [string, number, number, string][];
  sids: Procedure[]; stars: Procedure[]; apps: Approach[];
}
export interface AirwayChain { name: string; level: number; fixes: number[] }

type Reader = (file: string) => Promise<ArrayBuffer>;
let read: Reader = async (file) => {
  const res = await fetch(`${import.meta.env.BASE_URL}navdata/${file}`);
  if (!res.ok) throw new Error(`navdata/${file}: ${res.status}`);
  return res.arrayBuffer();
};
/** The tests read from disk. */
export const setReader = (r: Reader) => void (read = r);
const json = async (f: string) => JSON.parse(new TextDecoder().decode(await read(f)));

const EMPTY = new DataView(new ArrayBuffer(8));
let fv = EMPTY, tv = EMPTY;
export let fixCount = 0;
let termCount = 0;
let navaidNames: Record<string, string> = {};
export let airports: Airport[] = [];
export const airportByIdent = new Map<string, Airport>();
export let chains: AirwayChain[] = [];
export const chainsByName = new Map<string, AirwayChain[]>();
export let source = '';

/** 1° cells → fix numbers; terminal waypoints count on from fixCount. */
const grid = new Map<number, number[]>();
const cellOf = (lat: number, lon: number) => Math.floor(lat + 90) * 360 + ((Math.floor(lon + 180) % 360) + 360) % 360;

const ascii = (v: DataView, o: number, n: number) => {
  let s = '';
  for (let i = 0; i < n; i++) {
    const c = v.getUint8(o + i);
    if (!c) break;
    s += String.fromCharCode(c);
  }
  return s;
};

const offset = (i: number): [DataView, number] => (i < fixCount ? [fv, 8 + i * 24] : [tv, 8 + (i - fixCount) * 20]);
export const fixLat = (i: number) => { const [v, o] = offset(i); return v.getInt32(o + 8, true) / 1e7; };
export const fixLon = (i: number) => { const [v, o] = offset(i); return v.getInt32(o + 12, true) / 1e7; };
export const fixIdent = (i: number) => { const [v, o] = offset(i); return ascii(v, o, 5); };

export function fixAt(i: number): Fix {
  const [v, o] = offset(i);
  const base = { ident: ascii(v, o, 5), region: ascii(v, o + 5, 2), lat: fixLat(i), lon: fixLon(i) };
  if (i >= fixCount) return { ...base, kind: 'wpt', airport: ascii(v, o + 16, 4) };
  const k = v.getUint8(o + 7);
  const f = v.getUint32(o + 16, true) / 100;
  const kind = k === 2 ? 'vor' : k === 3 ? 'ndb' : 'wpt';
  return {
    ...base, kind, index: i, magvar: v.getInt16(o + 20, true) / 10,
    ...(f ? { freq: kind === 'vor' ? f / 1000 : f } : {}),
    ...(navaidNames[i] ? { name: navaidNames[i] } : {}),
  };
}

let loading: Promise<void> | null = null;
export function loadNavData(): Promise<void> {
  loading ??= (async () => {
    const [f, a, t, ap, nn] = await Promise.all([read('fixes.bin'), read('airways.bin'), read('terminal.bin'), json('airports.json'), json('navaids.json')]);
    fv = new DataView(f);
    tv = new DataView(t);
    const av = new DataView(a);
    if (ascii(fv, 0, 4) !== 'FIX2' || ascii(av, 0, 4) !== 'AWY2' || ascii(tv, 0, 4) !== 'TRM1') throw new Error('Unknown nav data format. Run npm run setup-navdata again.');
    fixCount = fv.getUint32(4, true);
    termCount = tv.getUint32(4, true);
    navaidNames = nn;
    source = ap.source;
    airports = (ap.rows as [string, string, string, string, string, number, number, number, number, number, number][]).map(
      ([ident, name, city, place, iata, lat, lon, elev, length, flags, magvar]) => ({ ident, name, city, place, iata, lat, lon, elev, length, flags, magvar }),
    );
    for (const x of airports) airportByIdent.set(x.ident, x);
    const n = av.getUint32(4, true);
    for (let i = 0, p = 8; i < n; i++) {
      const count = av.getUint16(p + 10, true);
      const c: AirwayChain = { name: ascii(av, p, 8), level: av.getUint8(p + 8), fixes: [] };
      for (let k = 0; k < count; k++) c.fixes.push(av.getUint32(p + 12 + k * 4, true));
      p += 12 + count * 4;
      chains.push(c);
      const l = chainsByName.get(c.name);
      if (l) l.push(c);
      else chainsByName.set(c.name, [c]);
    }
    for (let i = 0; i < fixCount + termCount; i++) {
      const c = cellOf(fixLat(i), fixLon(i));
      const l = grid.get(c);
      if (l) l.push(i);
      else grid.set(c, [i]);
    }
  })();
  loading.catch(() => (loading = null));
  return loading;
}

// ───────────── airports with procedures ─────────────

const apCache = new Map<string, Promise<AirportData>>();
const rwyCache = new Map<string, Promise<Record<string, RunwayRow[]>>>();
export function loadAirport(ident: string): Promise<AirportData> {
  let p = apCache.get(ident);
  if (!p) {
    const a = airportByIdent.get(ident);
    if (!a) return Promise.reject(new Error(`Unknown airport ${ident}`));
    if (a.flags) p = json(`ap/${ident}.json`) as Promise<AirportData>;
    else {
      const k = ident.slice(0, 2);
      if (!rwyCache.has(k)) {
        const shard = json(`rwy/${k}.json`) as Promise<Record<string, RunwayRow[]>>;
        shard.catch(() => rwyCache.delete(k));
        rwyCache.set(k, shard);
      }
      p = rwyCache.get(k)!.then((s) => ({ rwys: s[ident] ?? [], fixes: [], sids: [], stars: [], apps: [] }));
    }
    p.catch(() => apCache.delete(ident));
    apCache.set(ident, p);
  }
  return p;
}

// ───────────── lookups ─────────────

/** First record at or after `ident` in one of the two sorted tables. */
function lowerBound(ident: string, lo: number, hi: number): number {
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (fixIdent(mid) < ident) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Fixes whose ident is `ident`, or starts with it. */
export function lookup(ident: string, prefix = false, limit = 200): Fix[] {
  const out: Fix[] = [];
  if (!ident || ident.length > 5) return out;
  for (const [lo, hi] of [[0, fixCount], [fixCount, fixCount + termCount]]) {
    let n = 0;
    for (let i = lowerBound(ident, lo, hi); i < hi && n < limit; i++, n++) {
      const s = fixIdent(i);
      if (prefix ? !s.startsWith(ident) : s !== ident) break;
      out.push(fixAt(i));
    }
  }
  return out;
}

export function nearestNamed(ident: string, near: LatLon): Fix | undefined {
  let best: Fix | undefined, bd = Infinity;
  for (const f of lookup(ident)) {
    const d = dist(f, near);
    if (d < bd) (bd = d), (best = f);
  }
  return best;
}

/** Fix numbers inside a box. West may be larger than east (date line). */
export function fixesInBox(south: number, west: number, north: number, east: number): number[] {
  const out: number[] = [];
  const span = Math.min(359, Math.floor(east) - Math.floor(west));
  for (let la = Math.max(-90, Math.floor(south)); la <= Math.min(89, Math.floor(north)); la++)
    for (let k = 0; k <= span; k++) for (const i of grid.get(cellOf(la, Math.floor(west) + k)) ?? []) out.push(i);
  return out;
}

export function fixesNear(p: LatLon, nm: number): { fix: Fix; d: number }[] {
  const dLon = nm / (60 * Math.max(0.05, Math.cos(p.lat * RAD)));
  return fixesInBox(p.lat - nm / 60, p.lon - dLon, p.lat + nm / 60, p.lon + dLon)
    .map((i) => ({ i, d: dist(p, { lat: fixLat(i), lon: fixLon(i) }) }))
    .filter((x) => x.d <= nm)
    .sort((a, b) => a.d - b.d)
    .map((x) => ({ fix: fixAt(x.i), d: x.d }));
}

/** Airports by ICAO, IATA, name or city, most likely first. */
export function searchAirports(q: string, limit = 8): Airport[] {
  const s = q.trim().toUpperCase();
  if (!s) return [];
  const words = s.split(/\s+/);
  const hits: [number, Airport][] = [];
  for (const a of airports) {
    let score = 0;
    if (a.ident === s) score = 1000;
    else if (a.iata === s) score = 900;
    else if (a.ident.startsWith(s)) score = 300 - a.ident.length * 10;
    else if (s.length >= 3) {
      const hay = ` ${a.name} ${a.city}`.toUpperCase();
      if (words.every((w) => hay.includes(` ${w}`))) score = 200;
      else if (words.every((w) => hay.includes(w))) score = 60;
    }
    if (score) hits.push([score + (a.iata ? 60 : 0) + (a.flags & 3 ? 60 : 0) + a.length / 150, a]);
  }
  return hits.sort((x, y) => y[0] - x[0]).slice(0, limit).map((x) => x[1]);
}
