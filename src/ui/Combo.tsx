import { useId, useRef, useState, type ReactNode } from 'react';

export interface Item { key: string; title: ReactNode; sub?: string; tag?: string; pick: () => void }

/** Text box with a list of suggestions: arrows and Enter pick, Escape closes. */
export function Combo({ label, hideLabel, placeholder, value, onQuery, items, note, onClear, className = '' }: {
  label: string; hideLabel?: boolean; placeholder: string;
  /** Shown while not typing. */
  value: string;
  onQuery: (q: string) => void; items: Item[]; note?: string; onClear?: () => void; className?: string;
}) {
  const id = useId();
  const [text, setText] = useState<string | null>(null);
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const open = text !== null && text.trim() !== '' && (items.length > 0 || !!note);
  const done = () => { setText(null); onQuery(''); };
  const pick = (i: Item) => { done(); input.current?.blur(); i.pick(); };
  const cur = Math.min(at, items.length - 1);
  return (
    <div className={`combo ${className}`}>
      <label htmlFor={id} className={hideLabel ? 'sr' : ''}>{label}</label>
      <input
        id={id} ref={input} role="combobox" aria-expanded={open} aria-controls={`${id}-l`} aria-activedescendant={open && items[cur] ? `${id}-${cur}` : undefined}
        autoComplete="off" spellCheck={false} placeholder={placeholder} value={text ?? value}
        onFocus={(e) => e.target.select()}
        onChange={(e) => { setText(e.target.value); setAt(0); onQuery(e.target.value); }}
        onBlur={done}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setAt(Math.min(items.length - 1, cur + 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setAt(Math.max(0, cur - 1)); }
          else if (e.key === 'Enter' && open && items[cur]) { e.preventDefault(); pick(items[cur]); }
          else if (e.key === 'Escape') { done(); input.current?.blur(); }
        }}
      />
      {onClear && value && text === null && <button type="button" className="clear" aria-label={`Clear ${label}`} onClick={onClear}>×</button>}
      {open && (
        <ul id={`${id}-l`} role="listbox" className="list" onMouseDown={(e) => e.preventDefault()}>
          {items.map((i, k) => (
            <li key={i.key} id={`${id}-${k}`} role="option" aria-selected={k === cur} onMouseEnter={() => setAt(k)} onClick={() => pick(i)}>
              <span><b>{i.title}</b>{i.sub && <small>{i.sub}</small>}</span>
              {i.tag && <em>{i.tag}</em>}
            </li>
          ))}
          {note && <li className="note">{note}</li>}
        </ul>
      )}
    </div>
  );
}
