/** Navigation data as GeoJSON for the map. */
import type { Feature, FeatureCollection } from 'geojson';
import { airports, chains, fixAt, fixCount, fixesInBox, fixLat, fixLon, type AirportData, type LegRow, type Procedure } from '../nav/db.ts';
import { lineCoords, type LatLon } from '../nav/geo.ts';
import type { PathLeg } from '../nav/plan.ts';
import type { RouteOption } from '../nav/router.ts';

export const fc = (features: Feature[]): FeatureCollection => ({ type: 'FeatureCollection', features });
const point = (lon: number, lat: number, properties: object): Feature => ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates: [lon, lat] } });
const line = (coordinates: [number, number][], properties: object): Feature => ({ type: 'Feature', properties, geometry: { type: 'LineString', coordinates } });

/** `z`: the zoom from which it shows. */
export const airportFeatures = () => fc(airports.map((a) => {
  const z = a.flags & 3 && a.iata ? (a.length >= 9000 ? 4 : a.length >= 6500 ? 6 : 7) : a.flags ? 8 : a.length >= 4000 ? 9 : 10;
  return point(a.lon, a.lat, { id: a.ident, z, len: a.length });
}));

export const airwayFeatures = (level: 1 | 2) => fc(chains.filter((c) => c.level & level).map((c) => line(lineCoords(c.fixes.map((i) => ({ lat: fixLat(i), lon: fixLon(i) }))), { name: c.name })));

/** Waypoints or navaids of the visible area. */
export function fixFeatures(box: [number, number, number, number], zoom: number): { waypoints: FeatureCollection; navaids: FeatureCollection } {
  const [s, w, n, e] = box;
  const wp: Feature[] = [], nav: Feature[] = [];
  if (zoom < 5) return { waypoints: fc(wp), navaids: fc(nav) };
  for (const i of fixesInBox(s, w, n, e)) {
    const f = fixAt(i);
    let lon = f.lon;
    while (lon < w - 1) lon += 360;
    while (lon > e + 1) lon -= 360;
    if (f.kind === 'wpt') {
      if (zoom < 7 || (i >= fixCount && zoom < 9)) continue;
      // Plain numbered points are clutter until zoomed in.
      const named = /^[A-Z]{5}$/.test(f.ident);
      if (!named && zoom < 9) continue;
      wp.push(point(lon, f.lat, { i, id: f.ident, k: named ? 0 : 1 }));
    } else if (f.kind === 'vor' || zoom >= 7.5) nav.push(point(lon, f.lat, { i, id: f.ident, k: f.kind }));
  }
  return { waypoints: fc(wp), navaids: fc(nav) };
}

export function procFeatures(list: { ident: string; at: LatLon; data: AirportData }[], kind: 'sid' | 'star'): FeatureCollection {
  const out: Feature[] = [];
  const dots = new Set<string>();
  for (const { ident, at, data } of list) for (const p of kind === 'sid' ? data.sids : data.stars) {
    const seen = new Set<string>();
    const piece = (rows: LegRow[], before: LegRow | null, trans: string) => {
      let run: LatLon[] = before ? [{ lat: before[1], lon: before[2] }] : [];
      const flush = () => {
        if (run.length > 1) out.push(line(lineCoords(run, at.lon), { ap: ident, n: p.n, t: trans, label: trans ? `${p.n}.${trans}` : p.n }));
        run = run.slice(-1);
      };
      for (const r of rows) {
        const q = { lat: r[1], lon: r[2] };
        const prev = run.at(-1);
        if ((r[5] ?? 0) & 2) { flush(); run = [q]; }
        else if (prev) {
          const key = `${prev.lat},${prev.lon},${q.lat},${q.lon}`;
          if (seen.has(key)) { flush(); run = [q]; } else { seen.add(key); run.push(q); }
        } else run.push(q);
        const id = `${r[0]}${r[1]}`;
        if (!((r[5] ?? 0) & 1) && !r[0].startsWith('RW') && !dots.has(id)) {
          dots.add(id);
          out.push(point(r[2] + Math.round((at.lon - r[2]) / 360) * 360, r[1], { id: r[0], ap: ident }));
        }
      }
      flush();
    };
    const lastOf = (rows: LegRow[][]): LegRow | null => rows.flat().at(-1) ?? null;
    const rwyParts = Object.entries(p.rwy);
    if (kind === 'sid') {
      for (const [r, l] of rwyParts) {
        const rw = data.rwys.find((x) => x[0] === r);
        piece(l, rw ? [r, rw[2], rw[3]] : null, '');
        if (p.c.length) piece(p.c.slice(0, 1), l.at(-1) ?? null, '');
      }
      piece(p.c, null, '');
      const ends = p.c.length ? [p.c.at(-1)!] : rwyParts.map(([, l]) => l.at(-1)).filter((x) => !!x);
      for (const t of p.t) {
        for (const e of ends) piece(t.l.slice(0, 1), e, t.n);
        piece(t.l, null, t.n);
      }
    } else {
      const next = p.c[0] ? [p.c[0]] : rwyParts.map(([, l]) => l[0]).filter((x) => !!x);
      for (const t of p.t) {
        piece(t.l, null, t.n);
        for (const e of next) piece([e], t.l.at(-1) ?? null, t.n);
      }
      piece(p.c, null, '');
      for (const [, l] of rwyParts) piece(l, lastOf([p.c]), '');
    }
  }
  return fc(out);
}
export type { Procedure };

export function routeFeatures(path: PathLeg[], chosen: boolean): FeatureCollection {
  const out: Feature[] = [];
  let lon = path[0]?.lon;
  path.forEach((l, i) => {
    if (i) {
      const c = lineCoords([path[i - 1], l], lon);
      lon = c.at(-1)![0];
      out.push(line(c, { phase: chosen ? l.phase : 'draft', gap: l.gap ? 1 : 0 }));
    }
    if (!l.pseudo) out.push(point(lon, l.lat, { i, id: l.point?.label ?? (l.point?.kind === 'user' && l.ident.length > 8 ? 'Your spot' : l.ident), phase: l.phase, stop: l.point?.stop ? 1 : 0, end: i === 0 || i === path.length - 1 ? 1 : 0 }));
  });
  return fc(out);
}
export const optionFeatures = (options: RouteOption[]) => fc(options.map((o) => line(lineCoords(o.path), { id: o.id })));

export function bounds(pts: LatLon[]): [[number, number], [number, number]] | null {
  if (!pts.length) return null;
  const c = lineCoords(pts);
  const x = c.map((p) => p[0]), y = c.map((p) => p[1]);
  return [[Math.min(...x), Math.min(...y)], [Math.max(...x), Math.max(...y)]];
}
