import { useEffect, useMemo, useState } from 'react';
import { airportByIdent, airports, fixesNear, lookup, searchAirports } from '../nav/db.ts';
import { dist } from '../nav/geo.ts';
import { flyTo } from '../map/MapView.tsx';
import { addSpot, addStop, setAirport, useStore, type Place } from '../store.ts';
import { Combo, type Item } from './Combo.tsx';

interface Hit { properties: Record<string, string | undefined> & { osm_id?: number }; geometry: { coordinates: [number, number] } }

/** Place search: Photon, a free search service over OpenStreetMap that needs no key. */
async function searchPlaces(q: string, signal: AbortSignal): Promise<Place[]> {
  const res = await fetch(`https://photon.komoot.io/api/?${new URLSearchParams({ q, limit: '8', lang: 'en' })}`, { signal });
  if (!res.ok) throw new Error(String(res.status));
  const seen = new Set<string>();
  const out: Place[] = [];
  for (const { properties: p, geometry } of ((await res.json()) as { features: Hit[] }).features) {
    const name = p.name ?? [p.housenumber, p.street].filter(Boolean).join(' ');
    const detail = [...new Set([p.city ?? p.district ?? p.county, p.state, p.country])].filter((x) => x && x !== name).join(', ');
    if (!name || seen.has(name + detail)) continue;
    seen.add(name + detail);
    out.push({ name, detail, lon: geometry.coordinates[0], lat: geometry.coordinates[1] });
  }
  return out.slice(0, 6);
}

export function MapSearch() {
  const [q, setQ] = useState('');
  const [places, setPlaces] = useState<Place[]>([]);
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  const place = useStore((s) => s.place);
  const ready = useStore((s) => s.status === 'ready');
  const text = q.trim();
  useEffect(() => {
    setPlaces([]);
    if (text.length < 3) return setState('idle');
    setState('busy');
    const abort = new AbortController();
    const t = setTimeout(() => searchPlaces(text, abort.signal).then((p) => { setPlaces(p); setState('idle'); }, () => abort.signal.aborted || setState('failed')), 350);
    return () => { clearTimeout(t); abort.abort(); };
  }, [text]);

  const items = useMemo<Item[]>(() => {
    if (!text || !ready) return [];
    const go = (p: Place) => { useStore.setState({ place: p }); flyTo(p, 9.5); };
    const ap = searchAirports(text, 3).map((a): Item => ({ key: a.ident, title: a.ident, sub: [a.name, a.city].join(', '), tag: 'Airport', pick: () => { go({ name: a.name, detail: a.ident, lat: a.lat, lon: a.lon }); useStore.setState({ focus: a.ident }); } }));
    const fx = lookup(text.toUpperCase(), text.length > 2, 6).filter((f, i, l) => l.findIndex((x) => x.ident === f.ident && dist(x, f) < 1) === i).slice(0, 4)
      .map((f, i): Item => ({ key: `f${i}`, title: f.ident, sub: f.name ?? (f.airport ? `Near ${f.airport}` : `Region ${f.region}`), tag: f.kind === 'wpt' ? 'Waypoint' : f.kind.toUpperCase(), pick: () => go({ name: f.ident, detail: f.name ?? '', lat: f.lat, lon: f.lon }) }));
    const pl = places.map((p, i): Item => ({ key: `p${i}`, title: p.name, sub: p.detail, tag: 'Place', pick: () => go(p) }));
    const exact = ap.length && (ap[0].key === text.toUpperCase() || airportByIdent.get(ap[0].key)?.iata === text.toUpperCase());
    return exact || /^[a-z]{5}$/i.test(text) && fx.length && !places.length ? [...ap, ...fx, ...pl] : [...pl, ...ap, ...fx];
  }, [text, places, ready]);

  return (
    <div className="search">
      <Combo label="Search the map" hideLabel placeholder="Search a place, airport or waypoint" value={place?.name ?? ''} onQuery={setQ} items={items}
        note={state === 'busy' ? 'Searching places…' : state === 'failed' ? 'Place search is not reachable. Airports and waypoints still work.' : items.length || text.length < 3 ? undefined : 'Nothing found. Try another spelling.'}
        onClear={() => useStore.setState({ place: null })} />
      {place && <PlaceCard place={place} />}
    </div>
  );
}

function PlaceCard({ place }: { place: Place }) {
  const [more, setMore] = useState(false);
  const plan = useStore((s) => s.plan);
  useEffect(() => setMore(false), [place]);
  const near = useMemo(() => {
    let list: ReturnType<typeof fixesNear> = [];
    for (const nm of [25, 60, 150, 400]) {
      list = fixesNear(place, nm).filter((x) => x.fix.kind !== 'wpt' || /^[A-Z]{5}$/.test(x.fix.ident));
      if (list.length >= 6) break;
    }
    const seen = new Set<string>();
    return list.filter((x) => !seen.has(x.fix.ident) && seen.add(x.fix.ident)).slice(0, 20);
  }, [place]);
  const ap = useMemo(() => airports.filter((a) => Math.abs(a.lat - place.lat) < 1.5 && a.length > 2500).map((a) => ({ a, d: dist(a, place) })).filter((x) => x.d < 60).sort((x, y) => x.d - y.d).slice(0, 3), [place]);
  const on = (ident: string) => [...plan.points, ...plan.flown.dep, ...plan.flown.arr].some((p) => p.ident === ident);
  return (
    <section className="place" aria-label={`Near ${place.name}`}>
      <header>
        <div><h2>{place.name}</h2>{place.detail && <p>{place.detail}</p>}</div>
        <button className="btn main" onClick={() => addSpot(place, place.name)}>Fly over it</button>
      </header>
      <h3>Waypoints nearby</h3>
      <ul className="near">
        {near.slice(0, more ? 20 : 6).map(({ fix, d }) => (
          <li key={fix.ident}>
            <button className="ident" title="Show on the map" onClick={() => flyTo(fix, 11)}>{fix.ident}</button>
            <span>{fix.kind === 'wpt' ? '' : `${fix.kind.toUpperCase()} `}{d.toFixed(1)} NM</span>
            <button className="btn" disabled={on(fix.ident)} aria-label={`Add ${fix.ident} to route`} onClick={() => addStop(fix)}>{on(fix.ident) ? 'On route' : 'Add'}</button>
          </li>
        ))}
        {!near.length && <li>None within 400 NM.</li>}
      </ul>
      {near.length > 6 && <button className="link" onClick={() => setMore(!more)}>{more ? 'Show fewer' : `Show ${near.length - 6} more`}</button>}
      {ap.length > 0 && <>
        <h3>Airports nearby</h3>
        <ul className="near">
          {ap.map(({ a, d }) => (
            <li key={a.ident}>
              <button className="ident" title={a.name} onClick={() => flyTo(a, 12)}>{a.ident}</button>
              <span title={a.name}>{d.toFixed(1)} NM</span>
              <button className="btn" onClick={() => void setAirport('dep', a.ident)}>From</button>
              <button className="btn" onClick={() => void setAirport('arr', a.ident)}>To</button>
            </li>
          ))}
        </ul>
      </>}
    </section>
  );
}
