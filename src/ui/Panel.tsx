import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { airportByIdent, searchAirports, type AirportData, type Procedure } from '../nav/db.ts';
import { bearing, dist, pathLength } from '../nav/geo.ts';
import { download, toFms, toPln, type ExportInput } from '../nav/export.ts';
import { AIRCRAFT, aircraftById, fuel, hhmm, hours } from '../nav/perf.ts';
import { allStops, findApp, findProc, type PathLeg } from '../nav/plan.ts';
import { fitRoute, flyTo } from '../map/MapView.tsx';
import {
  applyText, choose, clearAll, movePoint, pathOf, rebuild, removePoint, reroute, say, setAircraft, setAirport, setAirways, setApproach, setAppTrans, setCruise,
  setMode, shareHash, swap, textOf, undo, useStore, type Role,
} from '../store.ts';
import { Combo } from './Combo.tsx';

function AirportField({ role, label, placeholder }: { role: Role; label: string; placeholder: string }) {
  const ident = useStore((s) => s.plan[role]);
  const [q, setQ] = useState('');
  const a = airportByIdent.get(ident);
  const items = useMemo(() => searchAirports(q).map((x) => ({ key: x.ident, title: x.ident, sub: `${x.name}${x.city ? `, ${x.city}` : ''}`, tag: x.iata, pick: () => void setAirport(role, x.ident) })), [q, role]);
  return (
    <div className="apt">
      <Combo label={label} placeholder={placeholder} value={ident} onQuery={setQ} items={items} note={items.length || !q ? undefined : 'No airport found.'} onClear={() => void setAirport(role, '')} />
      <small>{a ? a.name : '\u00a0'}</small>
    </div>
  );
}

function Select({ label, value, onChange, children, disabled }: { label: string; value: string; onChange: (v: string) => void; children: ReactNode; disabled?: boolean }) {
  return <label className="sel"><span>{label}</span><select aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>{children}</select></label>;
}

const runwayText = (d: AirportData, r: string) => { const x = d.rwys.find((y) => y[0] === r); return x ? `${r}  (${x[4].toLocaleString()} ft${x[6] ? `, ILS ${x[6].split(' ')[1]}` : ''})` : r; };

function ProcSide({ kind }: { kind: 'sid' | 'star' }) {
  const plan = useStore((s) => s.plan);
  const d = useStore((s) => (kind === 'sid' ? s.depData : s.arrData));
  const ident = kind === 'sid' ? plan.dep : plan.arr;
  if (!d) return null;
  const rwy = kind === 'sid' ? plan.depRwy : plan.arrRwy;
  const list = kind === 'sid' ? d.sids : d.stars;
  const name = kind === 'sid' ? plan.sid : plan.star;
  const trans = kind === 'sid' ? plan.sidTrans : plan.starTrans;
  const cur = findProc(list, name);
  const served = (p: Procedure) => !rwy || p.r.includes(rwy);
  const other = list.filter((p) => !served(p));
  const word = kind === 'sid' ? 'SID' : 'STAR';
  const opt = (p: Procedure) => <option key={p.n} value={p.n}>{p.n}{p.v ? ' (radar vectors)' : ''}</option>;
  const app = findApp(d, plan.app);
  return (
    <fieldset className={kind === 'sid' ? 'dep' : 'arr'}>
      <legend>{kind === 'sid' ? 'Departure' : 'Arrival'} {ident}</legend>
      <Select label="Runway" value={rwy} onChange={(v) => rebuild(kind === 'sid' ? { depRwy: v } : { arrRwy: v })}>
        <option value="">Any</option>
        {d.rwys.map((r) => <option key={r[0]} value={r[0]}>{runwayText(d, r[0])}</option>)}
      </Select>
      <Select label={word} value={name} disabled={!list.length} onChange={(v) => rebuild(kind === 'sid' ? { sid: v, sidTrans: undefined } : { star: v, starTrans: undefined })}>
        <option value="">{list.length ? 'None (direct)' : `No ${word}s here`}</option>
        {list.filter(served).map(opt)}
        {other.length > 0 && <optgroup label="Other runways">{other.map(opt)}</optgroup>}
      </Select>
      <Select label="Transition" value={trans} disabled={!cur?.t.length} onChange={(v) => rebuild(kind === 'sid' ? { sidTrans: v } : { starTrans: v })}>
        {(!cur?.t.length || !trans) && <option value="">{cur && !cur.t.length ? 'This one has none' : 'None'}</option>}
        {cur?.t.map((t) => <option key={t.n} value={t.n}>{t.n}</option>)}
      </Select>
      {kind === 'star' && d.apps.length > 0 && <>
        <Select label="Approach" value={plan.app} onChange={setApproach}>
          <option value="">Decide later</option>
          {d.apps.filter((x) => !rwy || x.r === rwy).map((x) => <option key={x.n} value={x.n}>{x.n}</option>)}
        </Select>
        {app && app.t.length > 0 && <Select label="Via" value={plan.appTrans} onChange={setAppTrans}>
          <option value="">Straight to final</option>
          {app.t.map((t) => <option key={t.n} value={t.n}>{t.n}</option>)}
        </Select>}
      </>}
    </fieldset>
  );
}

function Suggested() {
  const { options, plan, chosen, cruise } = useStore();
  const ac = aircraftById(useStore((s) => s.aircraft));
  const now = useStore(textOf);
  return (
    <ul className="options">
      {options.map((o) => {
        const p = o.plan;
        const on = chosen && now === o.text;
        const awys = [...new Set(p.points.map((x) => x.via).filter((v) => v !== 'DCT'))];
        return (
          <li key={o.id}>
            <button aria-pressed={on} onClick={() => choose(o)} onMouseEnter={() => useStore.setState({ hover: o.id })} onMouseLeave={() => useStore.setState({ hover: '' })} onFocus={() => useStore.setState({ hover: o.id })} onBlur={() => useStore.setState({ hover: '' })}>
              <span className="row"><b>{o.title === 'Direct' ? 'Direct, no airways' : o.title}</b><span>{Math.round(o.nm).toLocaleString()} NM, {hhmm(hours(o.nm, cruise, ac))}</span></span>
              <span className="mono">
                <i className="dep">{p.sid ? `${p.sid}${p.sidTrans ? `.${p.sidTrans}` : ''}` : 'No SID'}</i>
                <i className="enr">{awys.length ? `${awys.slice(0, 4).join(' ')}${awys.length > 4 ? ` +${awys.length - 4}` : ''}` : 'DCT'}</i>
                <i className="arr">{p.star ? `${p.starTrans ? `${p.starTrans}.` : ''}${p.star}` : 'No STAR'}</i>
              </span>
            </button>
          </li>
        );
      })}
      {!options.length && plan.dep === plan.arr && <li className="empty">Departure and arrival are the same airport. Add a waypoint or a place from the map to make a round trip.</li>}
    </ul>
  );
}

function RouteBox() {
  const text = useStore(textOf);
  const [draft, setDraft] = useState<string | null>(null);
  const [msg, setMsg] = useState<string[]>([]);
  useEffect(() => setDraft(null), [text]);
  const apply = async () => {
    if (draft === null || draft.trim() === text) return setDraft(null);
    try { setMsg(await applyText(draft)); setDraft(null); } catch (e) { setMsg([(e as Error).message]); }
  };
  return (
    <div className="routebox">
      <label htmlFor="route">Route</label>
      <textarea id="route" className="mono" rows={3} spellCheck={false} value={draft ?? text} onChange={(e) => { setDraft(e.target.value); setMsg([]); }}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void apply(); } if (e.key === 'Escape') setDraft(null); }} />
      {draft !== null && draft !== text && <div className="btns"><button className="btn main" onClick={() => void apply()}>Apply route</button><button className="btn" onClick={() => { setDraft(null); setMsg([]); }}>Cancel</button></div>}
      {msg.map((m) => <p key={m} className="warn" role="alert">{m}</p>)}
    </div>
  );
}

const SECTION: Record<string, string> = { dep: 'Departure', enr: 'En route', arr: 'Arrival', app: 'Approach' };

function Log({ path }: { path: PathLeg[] }) {
  const plan = useStore((s) => s.plan);
  const dep = airportByIdent.get(plan.dep), arr = airportByIdent.get(plan.arr);
  let total = 0;
  const v0 = dep?.magvar ?? arr?.magvar ?? 0, v1 = arr?.magvar ?? v0;
  return (
    <table className="log">
      <thead><tr><th>Waypoint</th><th>Via</th><th title="Magnetic course">Crs</th><th>NM</th><th>Total</th><th><span className="sr">Edit</span></th></tr></thead>
      {(['dep', 'enr', 'arr', 'app'] as const).map((phase) => {
        const rows = path.map((l, i) => ({ l, i })).filter((x) => x.l.phase === phase);
        if (!rows.length) return null;
        return (
          <tbody key={phase} className={phase}>
            <tr className="sec"><th colSpan={6} scope="rowgroup">{SECTION[phase]}</th></tr>
            {rows.map(({ l, i }) => {
              const prev = path[i - 1];
              const d = prev ? dist(prev, l) : 0;
              total += d;
              const f = path.length > 1 ? i / (path.length - 1) : 0;
              const crs = prev && d > 0.1 ? Math.round((bearing(prev, l) - (v0 + (v1 - v0) * f) + 720) % 360) || 360 : 0;
              const p = l.point;
              return (
                <tr key={`${i}${l.ident}`} className={p?.stop || [...plan.flown.dep, ...plan.flown.arr].some((x) => x.ident === l.ident) ? 'stop' : ''}>
                  <td><button className="ident" onClick={() => flyTo(l, 9)}>{p?.label ?? l.ident}</button>{l.alt && <small>{l.alt.replace('A', '+').replace('B', '−')}</small>}{l.spd ? <small>{l.spd} kt</small> : null}</td>
                  <td>{l.gap ? 'Vectors' : l.phase === 'enr' ? l.via : ''}</td>
                  <td>{crs ? String(crs).padStart(3, '0') : ''}</td>
                  <td>{prev ? d.toFixed(d < 10 ? 1 : 0) : ''}</td>
                  <td>{Math.round(total)}</td>
                  <td className="edit">{p && <>
                    {p.stop && <><button aria-label={`Move ${l.ident} earlier`} onClick={() => movePoint(p, -1)}>↑</button><button aria-label={`Move ${l.ident} later`} onClick={() => movePoint(p, 1)}>↓</button></>}
                    <button aria-label={`Remove ${l.ident}`} onClick={() => removePoint(p)}>×</button>
                  </>}</td>
                </tr>
              );
            })}
          </tbody>
        );
      })}
    </table>
  );
}

function Result() {
  const s = useStore();
  const path = pathOf(s);
  const ac = aircraftById(s.aircraft);
  const dep = airportByIdent.get(s.plan.dep), arr = airportByIdent.get(s.plan.arr), altn = airportByIdent.get(s.plan.altn);
  const nm = pathLength(path);
  const f = fuel(nm, arr && altn ? dist(arr, altn) * 1.1 : 0, s.cruise, ac);
  const lb = (n: number) => `${(Math.ceil(n / (n > 5000 ? 100 : 10)) * (n > 5000 ? 100 : 10)).toLocaleString()} lb`;
  const files = (fn: (x: ExportInput) => string, name: string) => {
    if (dep && arr && s.depData && s.arrData) download(name, fn({ plan: s.plan, path, dep, arr, depData: s.depData, arrData: s.arrData, cruise: s.cruise }));
  };
  const copy = (t: string, done: string) => void navigator.clipboard.writeText(t).then(() => say(done), () => say('Your browser blocked copying. Select the text and copy it by hand.'));
  return (
    <section className="result">
      <dl className="sum">
        <div><dt>Distance</dt><dd>{Math.round(nm).toLocaleString()} NM</dd></div>
        <div><dt>Time</dt><dd>{hhmm(hours(nm, s.cruise, ac))}</dd></div>
        <div><dt>Block fuel</dt><dd>{lb(f.total)}</dd></div>
      </dl>
      <p className="fine">Estimate for the {ac.name} without wind: trip {lb(f.trip)}, {altn ? `alternate ${lb(f.altn)}, ` : ''}45 min reserve {lb(f.reserve)}, 5% extra.</p>
      <RouteBox />
      <div className="btns">
        <button className="btn main" onClick={() => files(toPln, `${dep!.ident}-${arr!.ident}.pln`)}>MSFS plan (.pln)</button>
        <button className="btn" onClick={() => files(toFms, `${dep!.ident}${arr!.ident}.fms`)}>X-Plane (.fms)</button>
        <button className="btn" onClick={() => copy(`${s.plan.dep}${s.plan.depRwy ? `/${s.plan.depRwy}` : ''} ${textOf(s)} ${s.plan.arr}${s.plan.arrRwy ? `/${s.plan.arrRwy}` : ''}`, 'Route copied.')}>Copy route</button>
        <button className="btn" onClick={() => copy(`${location.origin}${location.pathname}#${shareHash(s)}`, 'Link copied. Anyone who opens it sees this route.')}>Copy link</button>
        <button className="btn" onClick={fitRoute}>Show all</button>
      </div>
      <Log path={path} />
    </section>
  );
}

export function Panel() {
  const { status, plan, chosen, mode, airways, aircraft, cruise, theme, past } = useStore();
  const both = !!plan.dep && !!plan.arr;
  const stops = allStops(plan);
  const [alt, setAlt] = useState<string | null>(null);
  const saveAlt = () => {
    const n = Number((alt ?? '').replace(/\D/g, ''));
    if (n) setCruise(Math.min(60000, Math.max(1000, n < 1000 ? n * 100 : n)));
    setAlt(null);
  };
  return (
    <aside className="panel">
      <header className="top">
        <h1>Flight Map</h1>
        <button className="link" disabled={!past.length} onClick={() => void undo()}>Undo</button>
        <button className="link" onClick={clearAll}>New</button>
        <button className="link" onClick={() => useStore.setState({ theme: theme === 'dark' ? 'light' : 'dark' })}>{theme === 'dark' ? 'Day' : 'Night'}</button>
      </header>
      {status === 'loading' && <p className="fine" role="status">Loading waypoints and airports…</p>}
      {status === 'error' && <p className="warn" role="alert">The navigation data did not load. <button className="link" onClick={() => location.reload()}>Try again</button></p>}
      <section className="airports">
        <AirportField role="dep" label="From" placeholder="KMCO" />
        <button className="swap" aria-label="Swap departure and arrival" onClick={swap} disabled={!plan.dep && !plan.arr}>⇄</button>
        <AirportField role="arr" label="To" placeholder="KATL" />
        <AirportField role="altn" label="Alternate" placeholder="Optional" />
      </section>
      <section className="craft">
        <Select label="Aircraft" value={aircraft} onChange={setAircraft}>{AIRCRAFT.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>
        <label className="sel"><span>Cruise (ft)</span><input inputMode="numeric" value={alt ?? cruise.toLocaleString()} onFocus={(e) => e.target.select()} onChange={(e) => setAlt(e.target.value)} onBlur={saveAlt} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} /></label>
      </section>
      {!both && status === 'ready' && <div className="empty">
        <p>Enter a departure and an arrival to see routes. You can use the code, the city or the airport's name.</p>
        {stops.length > 0 && <><p>Waypoints waiting for a route:</p><ul className="near">{stops.map((p) => <li key={p.ident}><button className="ident" onClick={() => flyTo(p, 9)}>{p.label ?? p.ident}</button><span /><button className="btn" onClick={() => removePoint(p)}>Remove</button></li>)}</ul></>}
      </div>}
      {both && <>
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={mode === 'suggested'} onClick={() => setMode('suggested')}>Suggested routes</button>
          <button role="tab" aria-selected={mode === 'manual'} onClick={() => { setMode('manual'); if (!chosen) rebuild({}); }}>Choose SID and STAR</button>
        </div>
        {mode === 'suggested' ? <Suggested /> : (
          <section className="manual">
            <ProcSide kind="sid" />
            <ProcSide kind="star" />
            <div className="btns">
              <label className="check"><input type="checkbox" checked={airways} onChange={(e) => setAirways(e.target.checked)} /> Follow airways in between</label>
              <button className="btn" onClick={reroute} title="Finds the way between your procedures and added waypoints again">Re-route</button>
            </div>
          </section>
        )}
        {stops.length > 0 && !chosen && <p className="fine">Passing {stops.map((p) => p.label ?? p.ident).join(', ')}. Pick a route above to edit the order.</p>}
        {chosen && <Result />}
      </>}
      <footer className="fine">For flight simulation only. Never use for real navigation.</footer>
    </aside>
  );
}
