import { useEffect, useRef } from 'react';
import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import type { ExpressionSpecification, GeoJSONSource, LayerSpecification, Map as GLMap, MapGeoJSONFeature } from 'maplibre-gl';
import { airportByIdent, airports, chains, fixAt, loadAirport, type Airport, type AirportData } from '../nav/db.ts';
import { coordIdent, dist, wrapLon } from '../nav/geo.ts';
import { addSpot, addStop, choose, pathOf, rebuild, removePoint, setAirport, useStore, type LayerId } from '../store.ts';
import { airportFeatures, airwayFeatures, bounds, fc, fixFeatures, optionFeatures, procFeatures, routeFeatures } from './features.ts';

maplibregl.setWorkerUrl(workerUrl);

const STYLE = { light: 'https://tiles.openfreemap.org/styles/positron', dark: 'https://tiles.openfreemap.org/styles/dark' };
export const COLORS = {
  light: { enr: '#c2107c', dep: '#0a7d57', arr: '#c65400', high: '#2f6db5', low: '#7c6f4f', wpt: '#4b5d68', nav: '#1d5a8c', apt: '#25323a', text: '#18242b', halo: '#ffffff', casing: '#ffffff' },
  dark: { enr: '#ff5cba', dep: '#3bd6a0', arr: '#ffa04a', high: '#6fabf2', low: '#b3a67d', wpt: '#9db0bb', nav: '#7fc0f0', apt: '#dfe8ec', text: '#eef3f5', halo: '#0b1216', casing: '#0b1216' },
};

function icon(size: number, draw: (c: CanvasRenderingContext2D, s: number) => void) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size * 2;
  const c = cv.getContext('2d')!;
  c.scale(2, 2);
  c.lineJoin = 'round';
  draw(c, size);
  return c.getImageData(0, 0, size * 2, size * 2);
}
const poly = (c: CanvasRenderingContext2D, s: number, n: number, r: number, rot: number) => {
  c.beginPath();
  for (let i = 0; i < n; i++) c.lineTo(s / 2 + r * Math.cos(rot + (i * 2 * Math.PI) / n), s / 2 + r * Math.sin(rot + (i * 2 * Math.PI) / n));
  c.closePath();
};

function addIcons(map: GLMap, k: (typeof COLORS)['light']) {
  const put = (name: string, size: number, draw: Parameters<typeof icon>[1]) => map.hasImage(name) || map.addImage(name, icon(size, draw), { pixelRatio: 2 });
  put('i-wpt', 12, (c, s) => { poly(c, s, 3, 4.6, -Math.PI / 2); c.fillStyle = k.halo; c.fill(); c.strokeStyle = k.wpt; c.lineWidth = 1.4; c.stroke(); });
  put('i-vor', 16, (c, s) => { poly(c, s, 6, 6, 0); c.fillStyle = k.halo; c.fill(); c.strokeStyle = k.nav; c.lineWidth = 1.5; c.stroke(); c.beginPath(); c.arc(8, 8, 1.5, 0, 7); c.fillStyle = k.nav; c.fill(); });
  put('i-ndb', 16, (c) => { c.strokeStyle = k.nav; c.fillStyle = k.nav; c.setLineDash([1.2, 1.6]); for (const r of [4, 6.4]) { c.beginPath(); c.arc(8, 8, r, 0, 7); c.stroke(); } c.beginPath(); c.arc(8, 8, 1.7, 0, 7); c.fill(); });
  put('i-apt', 18, (c) => { c.beginPath(); c.arc(9, 9, 5.6, 0, 7); c.fillStyle = k.apt; c.fill(); c.strokeStyle = k.halo; c.lineWidth = 2; c.beginPath(); c.moveTo(6.2, 11.8); c.lineTo(11.8, 6.2); c.stroke(); });
  put('i-strip', 14, (c) => { c.beginPath(); c.arc(7, 7, 4, 0, 7); c.fillStyle = k.halo; c.fill(); c.strokeStyle = k.apt; c.lineWidth = 1.3; c.stroke(); });
}

const FONT = ['Noto Sans Regular'], BOLD = ['Noto Sans Bold'];
const LAYERS: Record<LayerId, string[]> = {
  airports: ['airports'], waypoints: ['waypoints'], navaids: ['navaids'],
  low: ['awy-low', 'awy-low-t'], high: ['awy-high', 'awy-high-t'],
  sids: ['sids', 'sids-t', 'sids-p'], stars: ['stars', 'stars-t', 'stars-p'],
};

function install(map: GLMap, theme: 'light' | 'dark') {
  const k = COLORS[theme];
  addIcons(map, k);
  for (const l of map.getStyle().layers) if (l.id === 'airport' || /^highway-(shield|name)|^road_shield|^highway_name/.test(l.id)) map.setLayoutProperty(l.id, 'visibility', 'none');
  for (const id of ['airports', 'low', 'high', 'sids', 'stars', 'waypoints', 'navaids', 'options', 'route', 'place']) if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: fc([]), ...(id === 'low' || id === 'high' ? { tolerance: 0.6 } : {}) });
  const add = (l: LayerSpecification) => map.getLayer(l.id) || map.addLayer(l);
  const halo = { 'text-halo-color': k.halo, 'text-halo-width': 1.6 };
  for (const [id, minzoom] of [['low', 5], ['high', 3]] as const) {
    add({ id: `awy-${id}`, type: 'line', source: id, minzoom, paint: { 'line-color': k[id], 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.4, 7, 1, 10, 1.6], 'line-opacity': ['interpolate', ['linear'], ['zoom'], 3, 0.35, 7, 0.65] } });
    add({ id: `awy-${id}-t`, type: 'symbol', source: id, minzoom: 6.5, layout: { 'symbol-placement': 'line', 'symbol-spacing': 260, 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11, 'text-padding': 6 }, paint: { 'text-color': k[id], ...halo } });
  }
  for (const [id, c] of [['sids', k.dep], ['stars', k.arr]] as const) {
    add({ id, type: 'line', source: id, filter: ['==', ['geometry-type'], 'LineString'], layout: { 'line-join': 'round' }, paint: { 'line-color': c, 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.8, 10, 1.6], 'line-opacity': 0.5 } });
    add({ id: `${id}-p`, type: 'symbol', source: id, minzoom: 8, filter: ['==', ['geometry-type'], 'Point'], layout: { 'icon-image': 'i-wpt', 'icon-size': 0.8, 'text-field': ['get', 'id'], 'text-font': FONT, 'text-size': 10, 'text-offset': [0, 0.8], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': c, ...halo } });
    add({ id: `${id}-t`, type: 'symbol', source: id, minzoom: 6, filter: ['==', ['geometry-type'], 'LineString'], layout: { 'symbol-placement': 'line', 'symbol-spacing': 320, 'text-field': ['get', 'label'], 'text-font': FONT, 'text-size': 11, 'text-padding': 8 }, paint: { 'text-color': c, ...halo } });
  }
  add({ id: 'options', type: 'line', source: 'options', layout: { 'line-join': 'round' }, paint: { 'line-color': k.enr, 'line-width': 3, 'line-opacity': 0.35 } });
  add({ id: 'options-hit', type: 'line', source: 'options', paint: { 'line-color': k.enr, 'line-width': 16, 'line-opacity': 0 } });
  const phase: ExpressionSpecification = ['match', ['get', 'phase'], 'dep', k.dep, 'arr', k.arr, 'app', k.arr, k.enr];
  const isLine: ExpressionSpecification = ['==', ['geometry-type'], 'LineString'];
  const solid: ExpressionSpecification = ['all', isLine, ['!=', ['get', 'phase'], 'draft'], ['!=', ['get', 'phase'], 'app'], ['==', ['get', 'gap'], 0]];
  const big: ExpressionSpecification = ['==', ['max', ['get', 'stop'], ['get', 'end']], 1];
  const round = { 'line-join': 'round', 'line-cap': 'round' } as const;
  add({ id: 'route-case', type: 'line', source: 'route', filter: solid, layout: round, paint: { 'line-color': k.casing, 'line-width': 9, 'line-opacity': 0.9 } });
  add({ id: 'route', type: 'line', source: 'route', filter: solid, layout: round, paint: { 'line-color': phase, 'line-width': 5 } });
  add({ id: 'route-dash', type: 'line', source: 'route', filter: ['all', isLine, ['!', solid]], paint: { 'line-color': phase, 'line-width': ['match', ['get', 'phase'], 'draft', 2, 4], 'line-dasharray': [2, 1.4] } });
  add({ id: 'airports', type: 'symbol', source: 'airports', filter: ['<=', ['get', 'z'], ['zoom']], layout: { 'icon-image': ['step', ['get', 'len'], 'i-strip', 5000, 'i-apt'], 'icon-size': ['interpolate', ['linear'], ['zoom'], 4, 0.6, 9, 1], 'symbol-sort-key': ['-', 0, ['get', 'len']], 'text-field': ['get', 'id'], 'text-font': BOLD, 'text-size': 11, 'text-offset': [0, 0.85], 'text-anchor': 'top', 'text-optional': true, 'icon-padding': 0 }, paint: { 'text-color': k.apt, ...halo } });
  add({ id: 'navaids', type: 'symbol', source: 'navaids', layout: { 'icon-image': ['match', ['get', 'k'], 'ndb', 'i-ndb', 'i-vor'], 'icon-size': ['interpolate', ['linear'], ['zoom'], 5, 0.6, 9, 1], 'icon-padding': 0, 'text-field': ['get', 'id'], 'text-font': BOLD, 'text-size': 11, 'text-offset': [0.9, 0], 'text-anchor': 'left', 'text-optional': true }, paint: { 'text-color': k.nav, ...halo } });
  add({ id: 'waypoints', type: 'symbol', source: 'waypoints', layout: { 'icon-image': 'i-wpt', 'icon-padding': 0, 'symbol-sort-key': ['get', 'k'], 'text-field': ['get', 'id'], 'text-font': FONT, 'text-size': 10.5, 'text-offset': [0, 0.6], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': k.wpt, ...halo } });
  add({ id: 'route-pts', type: 'circle', source: 'route', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, ['case', big, 6, 2.5], 8, ['case', big, 7, 4.5]], 'circle-color': ['case', ['==', ['get', 'stop'], 1], phase, k.halo], 'circle-stroke-color': phase, 'circle-stroke-width': ['case', ['==', ['get', 'end'], 1], 3.5, 2] } });
  add({ id: 'route-text', type: 'symbol', source: 'route', filter: ['==', ['geometry-type'], 'Point'], layout: { 'text-field': ['get', 'id'], 'text-font': BOLD, 'text-size': ['case', ['==', ['+', ['get', 'end'], ['get', 'stop']], 0], 12, 14], 'text-variable-anchor': ['left', 'right', 'top', 'bottom'], 'text-radial-offset': 0.8, 'text-justify': 'auto', 'symbol-sort-key': ['-', 0, ['+', ['get', 'end'], ['get', 'stop']]] }, paint: { 'text-color': k.text, 'text-halo-color': k.halo, 'text-halo-width': 2 } });
  add({ id: 'place', type: 'circle', source: 'place', paint: { 'circle-radius': 9, 'circle-color': k.text, 'circle-stroke-color': k.halo, 'circle-stroke-width': 4 } });
  add({ id: 'place-t', type: 'symbol', source: 'place', layout: { 'text-field': ['get', 'name'], 'text-font': BOLD, 'text-size': 14, 'text-offset': [0, 1], 'text-anchor': 'top', 'text-allow-overlap': true }, paint: { 'text-color': k.text, 'text-halo-color': k.halo, 'text-halo-width': 2 } });
}

let theMap: GLMap | null = null;
export function flyTo(p: { lat: number; lon: number }, zoom = 10) {
  theMap?.flyTo({ center: [p.lon, p.lat], zoom: Math.max(zoom, Math.min(theMap.getZoom(), 12)), duration: 1400 });
}
export function fitRoute() {
  const s = useStore.getState();
  const b = bounds(s.chosen || !s.options.length ? pathOf(s) : s.options[0].path);
  const wide = (theMap?.getContainer().clientWidth ?? 0) > 800;
  if (b && theMap) theMap.fitBounds(b, { padding: wide ? { top: 90, bottom: 60, left: s.place ? 410 : 70, right: 220 } : { top: 80, bottom: 50, left: 40, right: 60 }, maxZoom: 11, duration: 900 });
}

// ───────────── popups ─────────────

type Action = [string, () => void, boolean?];
function card(title: string, lines: string[], actions: Action[], close: () => void): HTMLElement {
  const el = document.createElement('div');
  el.className = 'pop';
  const h = document.createElement('strong');
  h.textContent = title;
  el.append(h);
  for (const l of lines) if (l) { const p = document.createElement('p'); p.textContent = l; el.append(p); }
  const row = document.createElement('div');
  row.className = 'pop-actions';
  for (const [label, run, main] of actions) {
    const b = document.createElement('button');
    b.textContent = label;
    b.className = main ? 'btn main' : 'btn';
    b.onclick = () => { close(); run(); };
    row.append(b);
  }
  el.append(row);
  return el;
}

function fixCard(i: number, close: () => void) {
  const f = fixAt(i);
  const names = f.index === undefined ? [] : [...new Set(chains.filter((c) => c.fixes.includes(i)).map((c) => c.name))].sort();
  const onRoute = useStore.getState().plan.points.find((p) => p.ident === f.ident && dist(p, f) < 0.5);
  const type = f.kind === 'vor' ? `VOR ${f.freq?.toFixed(2)}` : f.kind === 'ndb' ? `NDB ${f.freq}` : f.airport ? `Waypoint used at ${f.airport}` : 'Waypoint';
  return card(f.ident, [`${f.name ? `${f.name}, ` : ''}${type}`, names.length ? `Airways ${names.slice(0, 8).join(', ')}${names.length > 8 ? '…' : ''}` : ''], onRoute ? [['Remove from route', () => removePoint(onRoute)]] : [['Add to route', () => addStop(f), true]], close);
}
function airportCard(a: Airport, close: () => void) {
  return card(a.ident, [a.name, `Longest runway ${a.length.toLocaleString()} ft, elevation ${a.elev.toLocaleString()} ft`], [
    ['Depart here', () => void setAirport('dep', a.ident), true], ['Arrive here', () => void setAirport('arr', a.ident), true],
    ['Alternate', () => void setAirport('altn', a.ident)], ['Fly over', () => addStop({ ident: a.ident, lat: a.lat, lon: a.lon, kind: 'airport' })],
  ], close);
}
async function useProc(kind: 'sid' | 'star', ap: string, n: string, t: string) {
  const role = kind === 'sid' ? 'dep' : 'arr';
  if (useStore.getState().plan[role] !== ap) await setAirport(role, ap);
  useStore.setState({ mode: 'manual' });
  rebuild(kind === 'sid' ? { sid: n, sidTrans: t || undefined } : { star: n, starTrans: t || undefined });
}

// ───────────── component ─────────────

export function MapView() {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const s0 = useStore.getState();
    const map = new maplibregl.Map({ container: box.current!, style: STYLE[s0.theme], center: [-60, 35], zoom: 2.4, attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false, maxPitch: 0 });
    theMap = map;
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'nautical' }), 'bottom-left');
    const popup = new maplibregl.Popup({ maxWidth: '290px', offset: 10 });
    const close = () => void popup.remove();
    // Names of icons that the dark basemap asks for and does not have.
    map.setMissingStyleImageResolver((id) => void (map.hasImage(id) || map.addImage(id, { width: 1, height: 1, data: new Uint8Array(4) })));
    let ready = false;
    const data = (id: string, d: GeoJSON.FeatureCollection) => (map.getSource(id) as GeoJSONSource | undefined)?.setData(d);
    const loadedAwy = { low: false, high: false };

    const drawLayers = () => {
      const { layers, status } = useStore.getState();
      for (const [id, list] of Object.entries(LAYERS)) for (const l of list) if (map.getLayer(l)) map.setLayoutProperty(l, 'visibility', layers[id as LayerId] ? 'visible' : 'none');
      if (status === 'ready') for (const id of ['low', 'high'] as const) if (layers[id] && !loadedAwy[id]) { loadedAwy[id] = true; data(id, airwayFeatures(id === 'low' ? 1 : 2)); }
    };
    const drawFixes = () => {
      const { layers, status } = useStore.getState();
      if (status !== 'ready' || !(layers.waypoints || layers.navaids)) return;
      const b = map.getBounds();
      const f = fixFeatures([b.getSouth(), b.getWest(), b.getNorth(), b.getEast()], map.getZoom());
      data('waypoints', f.waypoints);
      data('navaids', f.navaids);
    };
    let shown = '', turn = 0;
    /** SIDs and STARs of the chosen airports, the clicked one, and the biggest ones in view when zoomed in. */
    const drawProcs = async () => {
      const { plan, focus, layers, status } = useStore.getState();
      if (status !== 'ready') return;
      const b = map.getBounds();
      const inView = map.getZoom() < 8 ? [] : airports.filter((a) => a.flags & 3 && a.lat > b.getSouth() && a.lat < b.getNorth() && b.contains([a.lon + Math.round((b.getCenter().lng - a.lon) / 360) * 360, a.lat])).sort((x, y) => y.length - x.length).slice(0, 6).map((a) => a.ident);
      const want = { sids: layers.sids ? [...new Set([plan.dep, focus, ...inView])] : [], stars: layers.stars ? [...new Set([plan.arr, focus, ...inView])] : [] };
      const key = JSON.stringify(want);
      if (key === shown) return;
      const n = ++turn;
      const get = async (ids: string[]) => {
        const list = await Promise.all(ids.filter((i) => (airportByIdent.get(i)?.flags ?? 0) & 3).map((ident) => loadAirport(ident).then((d) => ({ ident, at: airportByIdent.get(ident)!, data: d as AirportData }), () => null)));
        return list.filter((x) => x !== null);
      };
      const [d, a] = await Promise.all([get(want.sids), get(want.stars)]);
      if (n !== turn) return;
      shown = key;
      data('sids', procFeatures(d, 'sid'));
      data('stars', procFeatures(a, 'star'));
    };
    const drawRoute = () => {
      const s = useStore.getState();
      if (s.status !== 'ready') return;
      const path = pathOf(s);
      // Until a route is picked the suggestions say it all; without any, a dashed line does.
      const f = routeFeatures(path, s.chosen);
      if (!s.chosen && s.options.length && s.mode === 'suggested') f.features = f.features.filter((x) => x.geometry.type === 'Point');
      data('route', f);
      data('options', optionFeatures(s.mode === 'suggested' ? s.options : []));
      const cur = s.hover;
      map.setPaintProperty('options', 'line-opacity', ['case', ['==', ['get', 'id'], cur], 0.95, s.chosen ? 0.18 : 0.4]);
      map.setPaintProperty('options', 'line-width', ['case', ['==', ['get', 'id'], cur], 5, 3]);
    };
    const drawPlace = () => {
      const p = useStore.getState().place;
      data('place', fc(p ? [{ type: 'Feature', properties: { name: p.name }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } }] : []));
    };
    const drawAll = () => {
      if (!ready || useStore.getState().status !== 'ready') return;
      data('airports', airportFeatures());
      loadedAwy.low = loadedAwy.high = false;
      shown = '';
      drawLayers(); drawFixes(); void drawProcs(); drawRoute(); drawPlace();
    };
    map.on('style.load', () => { install(map, useStore.getState().theme); ready = true; drawAll(); });
    map.on('moveend', () => { if (ready) { drawFixes(); void drawProcs(); } });

    const CLICK = ['route-pts', 'navaids', 'waypoints', 'airports', 'sids-p', 'stars-p', 'options-hit', 'sids', 'stars', 'sids-t', 'stars-t'];
    const hit = (p: maplibregl.Point): MapGeoJSONFeature[] => {
      const layers = CLICK.filter((l) => map.getLayer(l));
      const f = map.queryRenderedFeatures([[p.x - 6, p.y - 6], [p.x + 6, p.y + 6]], { layers });
      return f.sort((a, b) => CLICK.indexOf(a.layer.id) - CLICK.indexOf(b.layer.id));
    };
    map.on('mousemove', (e) => { map.getCanvas().style.cursor = ready && hit(e.point).length ? 'pointer' : ''; });
    const spot = (at: maplibregl.LngLat) => {
      const p = { lat: at.lat, lon: wrapLon(at.lng) };
      popup.setLngLat(at).setDOMContent(card('Any spot', [coordIdent(p)], [['Add this spot to route', () => addSpot(p), true]], close)).addTo(map);
    };
    map.on('contextmenu', (e) => spot(e.lngLat));
    map.on('click', (e) => {
      const all = hit(e.point);
      const f = all[0];
      if (!f) return;
      const p = f.properties as { i: number; id: string; ap: string; n: string; t: string };
      const show = (el: HTMLElement) => popup.setLngLat(f.geometry.type === 'Point' ? (f.geometry.coordinates as [number, number]) : e.lngLat).setDOMContent(el).addTo(map);
      const layer = f.layer.id;
      if (layer === 'route-pts') {
        const l = pathOf(useStore.getState())[p.i];
        if (!l) return;
        const a = airportByIdent.get(l.ident);
        if (a && !l.point) return show(airportCard(a, close));
        const near = l.point;
        show(card(l.point?.label ?? l.ident, [l.phase === 'enr' ? (l.via === 'DCT' ? 'Direct' : `On airway ${l.via}`) : `Part of ${l.via}`, l.alt ? `Altitude ${l.alt}` : ''], near ? [['Remove from route', () => removePoint(near)]] : [], close));
      } else if (layer === 'waypoints' || layer === 'navaids') show(fixCard(p.i, close));
      else if (layer === 'airports') {
        const a = airportByIdent.get(p.id);
        if (!a) return;
        useStore.setState({ focus: a.ident });
        show(airportCard(a, close));
      } else if (layer === 'sids-p' || layer === 'stars-p') {
        const c = (f.geometry as GeoJSON.Point).coordinates;
        show(card(p.id, [`Waypoint used at ${p.ap}`], [['Add to route', () => addStop({ ident: p.id, lat: c[1], lon: wrapLon(c[0]), kind: 'wpt', region: '', airport: p.ap }), true]], close));
      } else if (layer === 'options-hit') {
        const o = useStore.getState().options.find((x) => x.id === p.id);
        if (o) choose(o);
      } else {
        const seen = new Map<string, Action>();
        const lines: string[] = [];
        for (const x of all) if (/^(sids|stars)/.test(x.layer.id) && x.properties.n) {
          const kind = x.layer.id.startsWith('sids') ? 'sid' : 'star';
          const { ap, n, t } = x.properties as { ap: string; n: string; t: string };
          const key = `${ap} ${n}${t ? `.${t}` : ''}`;
          if (!seen.has(key) && seen.size < 6) { seen.set(key, [`Use ${n}${t ? `.${t}` : ''}`, () => void useProc(kind, ap, n, t)]); lines.push(`${kind.toUpperCase()} at ${ap}`); }
        }
        show(card('Procedures here', [...new Set(lines)], [...seen.values()], close));
      }
    });

    const off = useStore.subscribe((s, p) => {
      if (s.theme !== p.theme) { ready = false; map.setStyle(STYLE[s.theme], { diff: false }); return; }
      if (!ready) return;
      if (s.status !== p.status) return drawAll();
      if (s.layers !== p.layers) { drawLayers(); drawFixes(); void drawProcs(); }
      if (s.plan !== p.plan || s.focus !== p.focus) void drawProcs();
      if (s.plan !== p.plan || s.chosen !== p.chosen || s.options !== p.options || s.hover !== p.hover || s.mode !== p.mode || s.depData !== p.depData || s.arrData !== p.arrData) drawRoute();
      if (s.place !== p.place) drawPlace();
    });
    // Show the whole route when it is another one, not on every edit.
    const offFit = useStore.subscribe((s, p) => {
      if (s.status !== 'ready') return;
      const first = p.status !== 'ready';
      if (first || s.plan.dep !== p.plan.dep || s.plan.arr !== p.plan.arr) {
        const pts = [s.plan.dep, s.plan.arr].filter(Boolean);
        if (pts.length === 2) fitRoute();
        else if (pts.length) flyTo(airportByIdent.get(pts[0])!, 8);
      }
    });
    return () => { off(); offFit(); map.remove(); theMap = null; };
  }, []);
  return <div ref={box} className="map" />;
}
