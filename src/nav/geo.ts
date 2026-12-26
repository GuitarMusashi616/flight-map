export interface LatLon { lat: number; lon: number }

const R_NM = 3440.065;
export const RAD = Math.PI / 180;

export function dist(a: LatLon, b: LatLon): number {
  const h = Math.sin(((b.lat - a.lat) * RAD) / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(((b.lon - a.lon) * RAD) / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial true course from a to b, 0–360. */
export function bearing(a: LatLon, b: LatLon): number {
  const dl = (b.lon - a.lon) * RAD;
  const y = Math.sin(dl) * Math.cos(b.lat * RAD);
  const x = Math.cos(a.lat * RAD) * Math.sin(b.lat * RAD) - Math.sin(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.cos(dl);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

export const wrapLon = (l: number) => ((((l + 180) % 360) + 360) % 360) - 180;

/** Point at fraction f of the great circle from a to b. */
export function along(a: LatLon, b: LatLon, f: number): LatLon {
  const d = dist(a, b) / R_NM;
  if (d < 1e-9) return { lat: a.lat, lon: a.lon };
  const A = Math.sin((1 - f) * d) / Math.sin(d);
  const B = Math.sin(f * d) / Math.sin(d);
  const [p1, l1, p2, l2] = [a.lat * RAD, a.lon * RAD, b.lat * RAD, b.lon * RAD];
  const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
  const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
  const z = A * Math.sin(p1) + B * Math.sin(p2);
  return { lat: Math.atan2(z, Math.hypot(x, y)) / RAD, lon: Math.atan2(y, x) / RAD };
}

/** Map coordinates of a path: great circles for long legs, longitudes unwrapped across the date line. */
export function lineCoords(pts: LatLon[], startLon?: number): [number, number][] {
  const out: [number, number][] = [];
  let prevLon = startLon;
  const add = (p: LatLon) => {
    let lon = p.lon;
    if (prevLon !== undefined) lon += Math.round((prevLon - lon) / 360) * 360;
    prevLon = lon;
    out.push([lon, p.lat]);
  };
  pts.forEach((p, i) => {
    if (i) {
      const n = Math.ceil(dist(pts[i - 1], p) / 80);
      for (let k = 1; k < n; k++) add(along(pts[i - 1], p, k / n));
    }
    add(p);
  });
  return out;
}

export function pathLength(pts: LatLon[]): number {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += dist(pts[i - 1], pts[i]);
  return d;
}

/** "282257N0813342W": whole seconds, so it survives a round trip through the route text. */
export function coordIdent(p: LatLon): string {
  const f = (v: number, w: number, pos: string, neg: string) => {
    const s = Math.round(Math.abs(v) * 3600);
    return `${String(Math.floor(s / 3600)).padStart(w, '0')}${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}${String(s % 60).padStart(2, '0')}${v < 0 ? neg : pos}`;
  };
  return f(p.lat, 2, 'N', 'S') + f(wrapLon(p.lon), 3, 'E', 'W');
}

/** Parses 52N030W, 5230N03015W and 523000N0301500W. */
export function parseCoord(s: string): LatLon | null {
  const m = /^(\d{2})(\d{2})?(\d{2})?([NS])(\d{3})(\d{2})?(\d{2})?([EW])$/.exec(s);
  if (!m) return null;
  const v = (d: string, mi?: string, se?: string) => Number(d) + Number(mi ?? 0) / 60 + Number(se ?? 0) / 3600;
  const lat = v(m[1], m[2], m[3]) * (m[4] === 'S' ? -1 : 1);
  const lon = v(m[5], m[6], m[7]) * (m[8] === 'W' ? -1 : 1);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}
