import { useEffect, useState } from 'react';
import { MapView } from './map/MapView.tsx';
import { toggleLayer, useStore, type LayerId } from './store.ts';
import { MapSearch } from './ui/MapSearch.tsx';
import { Panel } from './ui/Panel.tsx';

const LAYERS: [LayerId, string][] = [['airports', 'Airports'], ['sids', 'SIDs'], ['stars', 'STARs'], ['waypoints', 'Waypoints'], ['navaids', 'VOR and NDB'], ['low', 'Low airways'], ['high', 'High airways']];

function Layers() {
  const layers = useStore((s) => s.layers);
  const [open, setOpen] = useState(() => !matchMedia('(max-width: 760px)').matches);
  return (
    <div className="layers">
      <button className="layers-h" aria-expanded={open} onClick={() => setOpen(!open)}>Map layers <span aria-hidden>{open ? '−' : '+'}</span></button>
      {open && LAYERS.map(([id, name]) => (
        <label key={id} className={`check l-${id}`}><input type="checkbox" checked={layers[id]} onChange={() => toggleLayer(id)} /><i aria-hidden />{name}</label>
      ))}
      {open && <p className="fine">Waypoints, small airports and nearby SIDs and STARs appear as you zoom in.</p>}
    </div>
  );
}

function Notice() {
  const notice = useStore((s) => s.notice);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => useStore.setState({ notice: null }), notice.action && notice.action.label !== 'Undo' ? 15000 : 5000);
    return () => clearTimeout(t);
  }, [notice]);
  return (
    <div className="notice-area" role="status">
      {notice && <div className="notice"><span>{notice.text}</span>
        {notice.action && <button onClick={() => { useStore.setState({ notice: null }); notice.action!.run(); }}>{notice.action.label}</button>}
        <button aria-label="Dismiss" onClick={() => useStore.setState({ notice: null })}>×</button></div>}
    </div>
  );
}

export function App() {
  const theme = useStore((s) => s.theme);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  return (
    <div className="shell">
      <Panel />
      <main>
        <MapView />
        <MapSearch />
        <Layers />
        <Notice />
      </main>
    </div>
  );
}
