#!/usr/bin/env node
/**
 * Builds public/navdata/ from the navigation data of a local MSFS 2020 install, for every airport in
 * the world. Same source and BGL reader as the cockpit trainer (interactive-3d-msfs2020-flight-tutorial).
 *
 * Sources (read-only):
 *   fs-base-nav              NAX (airports, procedures, terminal fixes, ILS), NVX (VOR / NDB), ATX (waypoints, airways)
 *   fs-base-genericairports  APX (runways), en-US.locPak (airport names)
 *   .cache/ourairports/airports.csv  optional (OurAirports, public domain): full names, country, IATA codes
 *
 * Output (formats are read by src/nav/db.ts):
 *   fixes.bin       en-route waypoints, VORs, NDBs, sorted by ident
 *   airways.bin     airways as chains of fix indices, low / high / both
 *   navaids.json    VOR / NDB names by fix index
 *   airports.json   one row per airport
 *   ap/<IDENT>.json airports with procedures: runways, terminal fixes, SIDs, STARs, approaches
 *   rwy/<XX>.json   runways of all other airports, by the first two characters of the ident
 *
 * Procedures are simplified to points: fix legs keep their fix, heading / course legs become a pseudo
 * point along the course, vectors become a gap, intercepts, procedure turns and missed approaches are
 * left out.
 *
 * Usage: npm run setup-navdata -- [--source "/path/to/MSFS 2020"]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as B from './navdata/bgl.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argi = process.argv.indexOf('--source');
const ROOT = (argi > 0 && process.argv[argi + 1]) || process.env.SIMULATOR_ROOT || '/mnt/d/MSFS 2020';
const PKG = path.join(ROOT, 'Updates/Official/Steam');
const NAV = path.join(PKG, 'fs-base-nav/scenery');
const GENERIC = path.join(PKG, 'fs-base-genericairports');
const OUT = path.join(REPO, 'public/navdata');
for (const d of [NAV, GENERIC]) if (!fs.existsSync(d)) {
  console.error(`Not found: ${d}. Pass --source with the MSFS 2020 install folder (the one with Updates/).`);
  process.exit(1);
}
const walk = (dir) => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.bgl$/i.test(f)).map((f) => path.join(dir, f));

const M2FT = 1 / 0.3048;
const rad = (d) => (d * Math.PI) / 180;
const r5 = (v) => Math.round(v * 1e5) / 1e5;
const wrap = (l) => ((((l + 180) % 360) + 360) % 360) - 180;
function dist(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * 3440.065 * Math.asin(Math.min(1, Math.sqrt(h)));
}
const move = (p, course, nm) => ({ lat: p.lat + (nm * Math.cos(rad(course))) / 60, lon: wrap(p.lon + (nm * Math.sin(rad(course))) / (60 * Math.max(0.01, Math.cos(rad(p.lat))))) });
const angle = (a, b) => Math.abs(((((a - b) % 360) + 540) % 360) - 180);

// ───────────── fixes, airways, airport records ─────────────

const KIND = { vor: 2, ndb: 3, wpt: 4 };
const fixes = [];
const byKey = new Map();
const byIdent = new Map();
const push = (m, k, v) => (m.has(k) ? m.get(k).push(v) : m.set(k, [v]));
function addFix(f) {
  const key = `${f.ident}|${f.region}`;
  for (const g of byKey.get(key) ?? [])
    if (g.kind === f.kind && g.airport === f.airport && Math.abs(g.lat - f.lat) < 1e-4 && Math.abs(g.lon - f.lon) < 1e-4) return g;
  f.index = fixes.length;
  fixes.push(f);
  push(byKey, key, f);
  push(byIdent, f.ident, f);
  return f;
}

const navFiles = walk(NAV);
console.log(`Reading ${navFiles.length} navigation files…`);
const routed = []; // [fix, routes]
const ils = new Map(); // airport → ILS records
const records = new Map(); // ident → { header, buffer copy }
for (const file of navFiles) {
  const buf = fs.readFileSync(file);
  B.forEachRecord(buf, [B.SECTION.AIRPORT, B.SECTION.VOR_ILS, B.SECTION.NDB, B.SECTION.WAYPOINT], (id, o, size) => {
    if (id === B.RECORD.AIRPORT) {
      const h = B.readAirportHeader(buf, o);
      if (h.ident && !records.has(h.ident)) records.set(h.ident, { h, buf: Buffer.from(buf.subarray(o, o + size)) });
    } else if (id === B.RECORD.VOR_ILS) {
      const v = B.readVorIls(buf, o, size);
      if (!v.ident) return;
      if (v.type === 4) push(ils, v.airport, v);
      else if (v.type !== 5) addFix({ ident: v.ident, region: v.region, kind: KIND.vor, sub: v.type, lat: v.lat, lon: v.lon, freq: v.freqKhz, magvar: v.magvar, airport: '', name: v.name });
    } else if (id === B.RECORD.NDB) {
      const n = B.readNdb(buf, o, size);
      if (n.ident) addFix({ ident: n.ident, region: n.region, kind: KIND.ndb, sub: 0, lat: n.lat, lon: n.lon, freq: n.freqKhz, magvar: 0, airport: '', name: n.name });
    } else if (id === B.RECORD.WAYPOINT) {
      const w = B.readWaypoint(buf, o, size);
      if (!w.ident) return;
      const f = addFix({ ident: w.ident, region: w.region, kind: KIND.wpt, sub: w.type, lat: w.lat, lon: w.lon, freq: 0, magvar: w.magvar, airport: w.airport });
      if (w.routes.length) routed.push([f, w.routes]);
    }
  });
}

// A VOR or NDB on an airway also exists as a waypoint record: fold that into the navaid, or every
// airway would pass through two copies of it.
let folded = 0;
for (const f of fixes) {
  if (f.kind !== KIND.wpt || f.airport) continue;
  const twin = (byIdent.get(f.ident) ?? []).find((g) => g.kind !== KIND.wpt && dist(f, g) < (f.sub === 3 || f.sub === 4 ? 3 : 0.3));
  if (twin) {
    f.twin = twin;
    if (!twin.magvar) twin.magvar = f.magvar;
    folded++;
  }
}
const canon = (f) => f?.twin ?? f;

function resolve(ref, near) {
  if (!ref?.ident) return null;
  const list = byKey.get(`${ref.ident}|${ref.region}`) ?? [];
  let c = list.filter((f) => (ref.airport ? f.airport === ref.airport : !f.airport));
  if (!c.length) c = list;
  if (!c.length) c = byIdent.get(ref.ident) ?? [];
  if (!c.length) return null;
  const want = { 2: KIND.vor, 3: KIND.ndb, 4: KIND.ndb, 5: KIND.wpt, 6: KIND.wpt }[ref.type];
  const ok = c.filter((f) => f.kind === want);
  if (ok.length) c = ok;
  if (near && c.length > 1) c = [...c].sort((a, b) => dist(a, near) - dist(b, near));
  return canon(c[0]);
}

const adjacency = new Map(); // `${name}|${level}` → Map(fix index → Set)
let unresolved = 0;
for (const [f0, routes] of routed) {
  const here = canon(f0);
  if (here.airport) continue;
  for (const r of routes) {
    if (!r.name) continue;
    const key = `${r.name}|${r.level}`;
    if (!adjacency.has(key)) adjacency.set(key, new Map());
    const adj = adjacency.get(key);
    for (const ref of [r.next, r.prev]) {
      if (!ref) continue;
      const f = resolve({ ...ref, airport: '' }, here);
      if (!f || f.airport || dist(f, here) > 2500) { unresolved++; continue; }
      if (f === here) continue;
      if (!adj.has(here.index)) adj.set(here.index, new Set());
      if (!adj.has(f.index)) adj.set(f.index, new Set());
      adj.get(here.index).add(f.index);
      adj.get(f.index).add(here.index);
    }
  }
}
const chains = [];
for (const [key, adj] of adjacency) {
  const [name, level] = key.split('|');
  const used = new Set();
  const k = (a, b) => (a < b ? `${a},${b}` : `${b},${a}`);
  const free = (a) => [...adj.get(a)].filter((b) => !used.has(k(a, b)));
  const starts = [...adj.keys()].sort((a, b) => (adj.get(b).size % 2) - (adj.get(a).size % 2));
  for (const s of starts) while (free(s).length) {
    const chain = [s];
    for (let cur = s; ; ) {
      const n = free(cur)[0];
      if (n === undefined) break;
      used.add(k(cur, n));
      chain.push(n);
      cur = n;
    }
    chains.push({ name, level: Number(level), fixes: chain });
  }
}
console.log(`${fixes.length} fixes (${folded} navaid copies folded), ${chains.length} airway chains, ${unresolved} unresolved references.`);

// ───────────── runways and names ─────────────

const apx = walk(path.join(GENERIC, 'scenery')).filter((f) => /APX[^/\\]*\.bgl$/i.test(f));
console.log(`Reading ${apx.length} airport files…`);
const runwayRecs = new Map(); // ident → { h, rws }
for (const file of apx) {
  const buf = fs.readFileSync(file);
  B.forEachRecord(buf, [B.SECTION.AIRPORT], (id, o, size) => {
    if (id !== B.RECORD.AIRPORT) return;
    const h = B.readAirportHeader(buf, o);
    const rws = B.readRunways(buf, o, size).filter((r) => r.primary && r.lengthM > 0);
    const old = runwayRecs.get(h.ident);
    if (h.ident && (!old || old.rws.length < rws.length)) runwayRecs.set(h.ident, { h, rws });
  });
}

const names = new Map(); // ident → { name, city, state }
{
  const loc = JSON.parse(fs.readFileSync(path.join(GENERIC, 'en-US.locPak'), 'utf8').replace(/^\uFEFF/, ''));
  for (const [k, v] of Object.entries(loc.LocalisationPackage?.Strings ?? {})) {
    const m = /^AIRPORT\w*\.([A-Z0-9]+)\.(name|city|state)$/.exec(k);
    if (!m) continue;
    if (!names.has(m[1])) names.set(m[1], {});
    names.get(m[1])[m[2]] = String(v).trim();
  }
}
const our = new Map();
const csv = path.join(REPO, '.cache/ourairports/airports.csv');
if (fs.existsSync(csv)) {
  const parse = (line) => [...line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].map((m) => m[1].replace(/^"|"$/g, '').replace(/""/g, '"'));
  const [head, ...rows] = fs.readFileSync(csv, 'utf8').split(/\r?\n/);
  const col = Object.fromEntries(parse(head).map((c, i) => [c, i]));
  for (const line of rows) {
    if (!line) continue;
    const c = parse(line);
    const rec = { name: c[col.name], city: c[col.municipality], country: c[col.iso_country], region: c[col.iso_region], iata: c[col.iata_code], lat: +c[col.latitude_deg], lon: +c[col.longitude_deg], closed: c[col.type] === 'closed' };
    for (const id of new Set([c[col.ident], c[col.gps_code], c[col.icao_code], c[col.local_code]])) if (id && (!our.has(id) || our.get(id).closed)) our.set(id, rec);
  }
} else console.warn('No .cache/ourairports/airports.csv: names come from the sim only, without IATA codes.');
/** The sim cuts names at 30 characters: drop a last word that was cut. */
const tidy = (n = '') => (n.length >= 30 ? n.replace(/\s+\S{1,4}$/, '') : n);

// ───────────── procedures ─────────────

const APP_NAMES = { VORDME: 'VOR', NDBDME: 'NDB', LOCBC: 'BC' };
function runwayEnds(ident, h, rws) {
  const out = [];
  for (const r of rws) {
    const half = r.lengthM / 1852 / 2;
    for (const [id, hdg, back, ilsId] of [[r.primary, r.heading, r.heading + 180, r.primaryIls], [r.secondary, (r.heading + 180) % 360, r.heading, r.secondaryIls]]) {
      if (!id) continue;
      const p = move(r, back, half);
      const far = move(r, back + 180, half);
      const list = (ils.get(ident) ?? []).filter((v) => v.locHeading !== null && angle(v.locHeading + h.magvar, hdg) < 8);
      const rec = list.find((v) => v.ident === ilsId) ?? list.filter((v) => dist(v, far) < 0.6).sort((a, b) => dist(a, far) - dist(b, far))[0];
      const row = [id, Math.round(hdg * 10) / 10, r5(p.lat), r5(p.lon), Math.round(r.lengthM * M2FT), Math.round(r.elevM * M2FT)];
      if (rec) row.push(`${rec.ident} ${(rec.freqKhz / 1000).toFixed(2)}`);
      out.push(row);
    }
  }
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

const terminalByAirport = new Map();
for (const f of fixes) if (f.airport && f.kind === KIND.wpt) push(terminalByAirport, f.airport, f);

function procedures(ident, h, rows, buf) {
  const rwys = new Map(rows.map((r) => [r[0], { id: r[0], lat: r[2], lon: r[3], elevFt: r[5] }]));
  const elevFt = h.elevM * M2FT;
  const keys = (id) => {
    if (rwys.has(id)) return [id];
    const m = /^(\d\d)B?$/.exec(id);
    return m ? [...rwys.keys()].filter((k) => k.startsWith(m[1])) : [];
  };
  const pos = (ref, near) => {
    if (!ref) return null;
    if (ref.type === 9 || /^RW\d\d[LRC]?$/.test(ref.ident)) {
      const r = rwys.get(ref.ident.replace(/^RW/, ''));
      if (r) return { ident: `RW${r.id}`, lat: r.lat, lon: r.lon };
    }
    if (ref.type === 1) {
      const a = records.get(ref.ident)?.h ?? runwayRecs.get(ref.ident)?.h;
      if (a) return { ident: ref.ident, lat: a.lat, lon: a.lon };
    }
    const f = resolve(ref, near);
    // A name that only exists on the other side of the world is not this fix.
    return f && dist(f, h) < 1200 ? f : null;
  };
  const altOf = (l) => {
    const a = Math.round((l.alt1M * M2FT) / 10) * 10;
    const b = Math.round((l.alt2M * M2FT) / 10) * 10;
    if (l.altDesc === 1 && a) return { ft: a, s: `${a}` };
    if (l.altDesc === 2 && a) return { ft: a, s: `${a}A` };
    if (l.altDesc === 3 && a) return { ft: a, s: `${a}B` };
    if (l.altDesc === 4 && a && b) return { ft: Math.min(a, b), s: `${Math.min(a, b)}-${Math.max(a, b)}` };
    return null;
  };
  /** Leg row: [ident, lat, lon, altitude, speed, flags]; flags: 1 pseudo point, 2 gap (vectors) before it. */
  const simplify = (legs, start, startAlt) => {
    const out = [];
    let prev = start, prevAlt = startAlt, gap = false;
    for (const l of legs) {
      const alt = altOf(l);
      const course = l.course + h.magvar;
      let pt = null, pseudo = false;
      switch (l.type) {
        case 'IF': case 'TF': case 'CF': case 'DF': case 'AF': case 'RF': case 'FC': case 'FD': case 'FA': case 'FM': case 'HA': case 'HF': case 'HM':
          pt = pos(l.fix, prev);
          if (pt && out.at(-1)?.[0] === pt.ident) pt = null;
          break;
        case 'CA': case 'VA':
          if (prev) {
            pt = { ident: `(${alt?.ft ?? 'ALT'})`, ...move(prev, course, Math.min(15, Math.max(1.5, alt ? (alt.ft - (prevAlt ?? elevFt)) / 400 : 2.5))) };
            pseudo = true;
          }
          break;
        case 'CD': case 'VD': case 'CR':
          if (prev) {
            const d = Math.min(30, Math.max(1, l.dist > 100 ? l.dist / 1852 : l.dist > 0 ? l.dist : 5));
            pt = { ident: `(D${Math.round(d)})`, ...move(prev, course, d) };
            pseudo = true;
          }
          break;
        case 'VM': gap = true; break;
      }
      if (pt) {
        const row = [pt.ident, r5(pt.lat), r5(pt.lon), alt?.s ?? 0, l.speed > 0 ? Math.round(l.speed) : 0, (pseudo ? 1 : 0) | (gap ? 2 : 0)];
        while (row.length > 3 && !row.at(-1)) row.pop();
        out.push(row);
        gap = false;
        prev = pt;
        if (alt) prevAlt = alt.ft;
      }
      if (l.type === 'FM') gap = true;
    }
    return { legs: out, v: gap };
  };
  const last = (legs) => (legs.length ? { lat: legs.at(-1)[1], lon: legs.at(-1)[2] } : null);

  const sids = [], stars = [], apps = [];
  for (const [id, c, s] of B.children(buf, 0x44, buf.length)) {
    if (id === B.RECORD.DEPARTURE || id === B.RECORD.ARRIVAL) {
      const sid = id === B.RECORD.DEPARTURE;
      const p = B.readSidStar(buf, c, s);
      const rwy = {};
      let end = null, vec = false;
      const common = sid ? null : simplify(p.common, null);
      for (const t of p.runwayTransitions) for (const k of keys(t.runway)) {
        const r = simplify(t.legs, sid ? rwys.get(k) : last(common.legs), sid ? rwys.get(k).elevFt : undefined);
        rwy[k] = r.legs;
        if (sid) { end = last(r.legs) ?? end; vec ||= r.v; }
      }
      const com = common ?? simplify(p.common, end ?? h, elevFt);
      const trans = p.enrouteTransitions.map((t) => ({ n: t.name, l: simplify(t.legs, sid ? last(com.legs) ?? end : null).legs })).filter((t) => t.l.length);
      const served = p.runwayTransitions.length ? Object.keys(rwy) : [...rwys.keys()];
      if (!served.length || (!com.legs.length && !trans.length && !Object.values(rwy).some((l) => l.length))) continue;
      const o = { n: p.name, r: served, rwy, c: com.legs, t: trans };
      if (sid && (com.v || (vec && !p.common.length))) o.v = 1;
      (sid ? sids : stars).push(o);
    } else if (id === B.RECORD.APPROACH) {
      const a = B.readApproach(buf, c, s);
      const rw = rwys.get(a.runway);
      if (!rw) continue;
      const legs = simplify(a.legs, null).legs;
      if (!legs.length) continue;
      if (legs.at(-1)[0] !== `RW${rw.id}`) legs.push([`RW${rw.id}`, rw.lat, rw.lon]);
      apps.push({ n: `${APP_NAMES[a.type] ?? a.type} ${a.runway}${a.suffix ? ` ${a.suffix}` : ''}`, r: a.runway, l: legs, t: a.transitions.map((t) => ({ n: t.name, l: simplify(t.legs, null).legs })).filter((t) => t.l.length) });
    }
  }
  const order = ['ILS', 'LOC', 'RNAV', 'GPS', 'LDA', 'VOR', 'NDB'];
  const rank = (a) => (order.indexOf(a.n.split(' ')[0]) + 99) % 99;
  apps.sort((a, b) => a.r.localeCompare(b.r) || rank(a) - rank(b) || a.n.localeCompare(b.n));
  const byName = (a, b) => a.n.localeCompare(b.n);
  return { sids: sids.sort(byName), stars: stars.sort(byName), apps };
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'ap'), { recursive: true });
fs.mkdirSync(path.join(OUT, 'rwy'));

const index = [];
const shards = new Map();
let nSid = 0, nStar = 0, nApp = 0, nFiles = 0;
for (const ident of [...new Set([...runwayRecs.keys(), ...records.keys()])].sort()) {
  const h = records.get(ident)?.h ?? runwayRecs.get(ident).h;
  const rws = runwayRecs.get(ident)?.rws ?? [];
  if (!rws.length || !/^[A-Z0-9]{2,8}$/.test(ident)) continue;
  const rows = runwayEnds(ident, h, rws);
  const rec = records.get(ident);
  const p = rec ? procedures(ident, h, rows, rec.buf) : { sids: [], stars: [], apps: [] };
  const has = p.sids.length + p.stars.length + p.apps.length > 0;
  if (has) {
    const seen = new Set();
    const fx = (terminalByAirport.get(ident) ?? []).filter((f) => !seen.has(f.ident) && seen.add(f.ident)).map((f) => [f.ident, r5(f.lat), r5(f.lon), f.region]);
    fs.writeFileSync(path.join(OUT, 'ap', `${ident}.json`), JSON.stringify({ rwys: rows, fixes: fx, ...p }));
    nFiles++; nSid += p.sids.length; nStar += p.stars.length; nApp += p.apps.length;
  } else push(shards, ident.slice(0, 2), [ident, rows]);
  const n = names.get(ident) ?? {};
  let o = our.get(ident);
  if (o && dist(o, h) > 5) o = undefined;
  const flags = (p.sids.length ? 1 : 0) | (p.stars.length ? 2 : 0) | (p.apps.length ? 4 : 0);
  const place = o?.country ? (['US', 'CA', 'AU'].includes(o.country) ? o.region : o.country) : n.state ?? '';
  index.push([ident, o?.name || tidy(n.name) || ident, o?.city || n.city || '', place, o?.iata || '', r5(h.lat), r5(h.lon), Math.round(h.elevM * M2FT), Math.round(Math.max(...rws.map((r) => r.lengthM)) * M2FT), flags, Math.round(h.magvar * 10) / 10]);
}
for (const [k, list] of shards) fs.writeFileSync(path.join(OUT, 'rwy', `${k}.json`), JSON.stringify(Object.fromEntries(list)));

// ───────────── binary files ─────────────

/** fixes.bin: "FIX2", u32 count, 24 bytes each: ident ×5, region ×2, kind u8, lat i32 1e-7°, lon i32, freq u32 (kHz ×100), magvar i16 (×10), sub u8, 0. */
const global = fixes.filter((f) => !f.airport && !f.twin && f.ident.length <= 5);
global.sort((a, b) => (a.ident < b.ident ? -1 : a.ident > b.ident ? 1 : a.region < b.region ? -1 : a.region > b.region ? 1 : a.kind - b.kind));
const newIndex = new Int32Array(fixes.length).fill(-1);
global.forEach((f, i) => (newIndex[f.index] = i));
const fb = Buffer.alloc(8 + global.length * 24);
fb.write('FIX2', 0, 'latin1');
fb.writeUInt32LE(global.length, 4);
global.forEach((f, i) => {
  const o = 8 + i * 24;
  fb.write(f.ident, o, 5, 'latin1');
  fb.write(f.region.slice(0, 2), o + 5, 2, 'latin1');
  fb.writeUInt8(f.kind, o + 7);
  fb.writeInt32LE(Math.round(f.lat * 1e7), o + 8);
  fb.writeInt32LE(Math.round(f.lon * 1e7), o + 12);
  fb.writeUInt32LE(Math.round(f.freq * 100), o + 16);
  fb.writeInt16LE(Math.round(f.magvar * 10), o + 20);
  fb.writeUInt8(f.sub, o + 22);
});
/** airways.bin: "AWY2", u32 count, then per chain: name ×8, level u8 (1 low, 2 high, 3 both), 0, u16 n, n × u32 fix index. */
const kept = chains.map((c) => ({ ...c, fixes: c.fixes.map((i) => newIndex[i]) })).filter((c) => c.fixes.every((i) => i >= 0));
const ab = Buffer.alloc(8 + kept.reduce((n, c) => n + 12 + c.fixes.length * 4, 0));
ab.write('AWY2', 0, 'latin1');
ab.writeUInt32LE(kept.length, 4);
let q = 8;
for (const c of kept) {
  ab.write(c.name.slice(0, 8), q, 'latin1');
  ab.writeUInt8(c.level, q + 8);
  ab.writeUInt16LE(c.fixes.length, q + 10);
  q += 12;
  for (const i of c.fixes) q = ab.writeUInt32LE(i, q);
}
fs.writeFileSync(path.join(OUT, 'fixes.bin'), fb);
fs.writeFileSync(path.join(OUT, 'airways.bin'), ab);
/** terminal.bin: "TRM1", u32 count, 20 bytes each: ident ×5, region ×2, 0, lat i32, lon i32, airport ×4. Named (five-letter)
 *  terminal-area waypoints that are not also en-route ones; each place once. */
const term = [];
const seenPlace = new Set();
const place = (f) => `${f.ident}|${Math.round(f.lat * 100)}|${Math.round(f.lon * 100)}`;
for (const f of global) seenPlace.add(place(f));
for (const f of fixes) {
  if (!f.airport || f.kind !== KIND.wpt || !/^[A-Z]{5}$/.test(f.ident) || seenPlace.has(place(f))) continue;
  seenPlace.add(place(f));
  term.push(f);
}
term.sort((a, b) => (a.ident < b.ident ? -1 : a.ident > b.ident ? 1 : 0));
const tb = Buffer.alloc(8 + term.length * 20);
tb.write('TRM1', 0, 'latin1');
tb.writeUInt32LE(term.length, 4);
term.forEach((f, i) => {
  const o = 8 + i * 20;
  tb.write(f.ident, o, 5, 'latin1');
  tb.write(f.region.slice(0, 2), o + 5, 2, 'latin1');
  tb.writeInt32LE(Math.round(f.lat * 1e7), o + 8);
  tb.writeInt32LE(Math.round(f.lon * 1e7), o + 12);
  tb.write(f.airport.slice(0, 4), o + 16, 4, 'latin1');
});
fs.writeFileSync(path.join(OUT, 'terminal.bin'), tb);
console.log(`${term.length} terminal waypoints.`);
fs.writeFileSync(path.join(OUT, 'navaids.json'), JSON.stringify(Object.fromEntries(global.flatMap((f, i) => (f.name ? [[i, f.name]] : [])))));
const ver = JSON.parse(fs.readFileSync(path.join(NAV, '../manifest.json'), 'utf8')).package_version;
fs.writeFileSync(path.join(OUT, 'airports.json'), JSON.stringify({ source: `MSFS 2020 fs-base-nav ${ver}`, rows: index }));
console.log(`${global.length} fixes, ${kept.length}/${chains.length} chains, ${index.length} airports, ${nFiles} with procedures: ${nSid} SIDs, ${nStar} STARs, ${nApp} approaches.`);
