/** Checks the route finder and the route reader against the real navigation data (npm test). */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as db from '../src/nav/db.ts';
import { findRoutes } from '../src/nav/router.ts';
import { parseRoute } from '../src/nav/parse.ts';
import { EMPTY_PLAN, buildPath, routeText } from '../src/nav/plan.ts';
import { coordIdent, dist, parseCoord } from '../src/nav/geo.ts';

const root = new URL('../public/navdata/', import.meta.url);
db.setReader(async (f) => {
  const b = await fs.readFile(new URL(f, root));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
});
await db.loadNavData();

async function find(d, a, cruise = 35000, stops = []) {
  const [depData, arrData] = await Promise.all([db.loadAirport(d), db.loadAirport(a)]);
  const dep = db.airportByIdent.get(d), arr = db.airportByIdent.get(a);
  const t = performance.now();
  const routes = findRoutes({ dep, arr, depData, arrData, depRwy: '', arrRwy: '', altn: '', stops, cruise });
  const ms = Math.round(performance.now() - t);
  const direct = dist(dep, arr);
  console.log(`\n${d}-${a} direct ${Math.round(direct)} NM, ${ms} ms`);
  for (const r of routes) console.log(`  ${String(Math.round(r.nm)).padStart(5)}  ${r.title}: ${r.text}`);
  return { routes, direct, depData, arrData, dep, arr };
}

const PAIRS = [['KMCO', 'KATL', 34000], ['KJFK', 'KLAX', 36000], ['EGLL', 'LFPG', 23000], ['KJFK', 'EGLL', 37000], ['EDDF', 'RJTT', 37000], ['NZAA', 'KLAX', 37000], ['KMCO', 'KTPA', 8000], ['X04', 'KISM', 3000], ['YSSY', 'YMML', 36000], ['RJTT', 'KSFO', 37000]];
for (const [d, a, alt] of PAIRS) test(`${d} to ${a}`, async () => {
  const { routes, direct, depData, arrData, dep, arr } = await find(d, a, alt);
  assert.ok(routes.length >= 1);
  assert.ok(Math.min(...routes.map((r) => r.nm)) < direct * 1.25 + 70, 'a route without a big detour');
  for (const r of routes) {
    // The text must lead back to the same route.
    const { plan, warnings } = await parseRoute(`${d} ${r.text} ${a}`, { ...EMPTY_PLAN, dep: d, arr: a, depRwy: r.plan.depRwy, arrRwy: r.plan.arrRwy });
    assert.deepEqual(warnings, []);
    assert.equal(routeText(plan, depData, arrData), r.text);
    const ids = (p) => p.map((x) => x.ident).join(' ');
    assert.equal(ids(buildPath(plan, dep, arr, depData, arrData)), ids(r.path));
  }
});

test('routes pass the stops in order', async () => {
  const p = { lat: 28.3824, lon: -81.5617 };
  const stops = [{ ident: coordIdent(p), ...p, kind: 'user', via: 'DCT', stop: true }];
  const { routes } = await find('KMIA', 'KATL', 32000, stops);
  for (const r of routes) assert.ok(r.path.some((l) => dist(l, p) < 0.1), r.text);
});

test('a SID that already flies over a stop is offered', async () => {
  const f = db.lookup('DADTI')[0];
  const { routes } = await find('KMCO', 'KATL', 34000, [{ ident: f.ident, lat: f.lat, lon: f.lon, kind: 'wpt', via: 'DCT', stop: true, index: f.index }]);
  assert.ok(routes.some((r) => r.plan.sid === 'FSHUN4' && r.plan.flown.dep.length === 1));
  for (const r of routes) assert.equal(r.path.filter((l) => l.ident === 'DADTI').length, 1, r.text);
});

test('waypoints near Walt Disney World', () => {
  const list = db.fixesNear({ lat: 28.3824, lon: -81.5617 }, 20);
  console.log(list.slice(0, 12).map((x) => `${x.fix.ident} ${x.d.toFixed(1)}`).join(', '));
  assert.ok(list.length > 10);
  assert.ok(list.every((x, i) => !i || x.d >= list[i - 1].d));
});

test('airport search', () => {
  for (const [q, id] of [['kmco', 'KMCO'], ['MCO', 'KMCO'], ['orlando int', 'KMCO'], ['heathrow', 'EGLL'], ['LHR', 'EGLL'], ['tokyo haneda', 'RJTT']]) assert.equal(db.searchAirports(q)[0]?.ident, id, q);
});

test('coordinates', () => {
  assert.deepEqual(parseCoord('52N030W'), { lat: 52, lon: -30 });
  const p = parseCoord(coordIdent({ lat: 28.3824, lon: -81.5617 }));
  assert.ok(dist(p, { lat: 28.3824, lon: -81.5617 }) < 0.02);
});
