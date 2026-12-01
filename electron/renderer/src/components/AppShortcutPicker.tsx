import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { GLASS_VOICE_TARGET, type AppShortcutState } from '../../../shared/appShortcut';
import { AppIcon } from './AppIcon';

interface Choice {
  id: string;
  name: string;
  description?: string;
  appPath?: string;
  kind: 'voice' | 'app' | 'off';
  disabled?: boolean;
}

function ChoiceIcon({ choice, lazy = false }: { choice: Choice; lazy?: boolean }) {
  const element = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(!lazy);
  useEffect(() => {
    if (visible || !element.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [visible]);
  return <span ref={element} className={`app-shortcut-icon app-shortcut-icon--${choice.kind}`} aria-hidden="true">
    {choice.kind === 'off'
      ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="12" cy="12" r="8" /><path d="m6.4 6.4 11.2 11.2" /></svg>
      : visible && <AppIcon appName={choice.kind === 'voice' ? 'Glass' : choice.name} appPath={choice.appPath} size={30} />}
  </span>;
}

export function AppShortcutPicker({ state, disabled, labelId, onChange }: {
  state: AppShortcutState | null;
  disabled: boolean;
  labelId: string;
  onChange: (target: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState<CSSProperties>({});
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();
  const selectedId = state?.legacyVoiceName
    ? (state.voiceAssistantId ?? 'glass') === 'glass' ? GLASS_VOICE_TARGET : 'legacy-voice'
    : state?.selectedPath ?? 'off';
  const choices = useMemo(() => {
    const apps = state?.applications ?? [];
    const names = new Map<string, number>();
    for (const app of apps) names.set(app.name.toLowerCase(), (names.get(app.name.toLowerCase()) ?? 0) + 1);
    const values: Choice[] = [
      { id: GLASS_VOICE_TARGET, name: 'Glass (voice)', description: 'Speak to Glass without switching apps',
        kind: 'voice', appPath: apps.find(app => app.name.toLowerCase() === 'glass')?.path },
      { id: 'off', name: 'Off', description: 'Disable this shortcut', kind: 'off' },
    ];
    if (state?.legacyVoiceName && state.voiceAssistantId && state.voiceAssistantId !== 'glass') {
      values.push({ id: 'legacy-voice', name: `${state.legacyVoiceName} (voice)`, kind: 'voice', disabled: true });
    }
    if (state?.selectedPath && !apps.some(app => app.path === state.selectedPath)) {
      values.push({ id: state.selectedPath, name: state.selectedPath.split('/').pop()?.replace(/\.app$/i, '') ?? 'App',
        description: 'Unavailable', kind: 'app', appPath: state.selectedPath, disabled: true });
    }
    for (const app of apps) values.push({ id: app.path, name: app.name, appPath: app.path, kind: 'app',
      ...(names.get(app.name.toLowerCase())! > 1 ? { description: app.path } : {}) });
    return values;
  }, [state]);
  const selected = choices.find(choice => choice.id === selectedId) ?? choices[0]!;
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return term ? choices.filter(choice => `${choice.name} ${choice.description ?? ''}`.toLowerCase().includes(term)) : choices;
  }, [choices, query]);

  const placePopup = () => {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect) return;
    const below = window.innerHeight - rect.bottom - 12;
    const above = rect.top - 12;
    const showBelow = below >= Math.min(360, above);
    const width = Math.min(Math.max(rect.width, 280), window.innerWidth - 24);
    setPosition({ left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)), width,
      maxHeight: Math.min(400, Math.max(120, showBelow ? below : above)),
      ...(showBelow ? { top: rect.bottom + 8 } : { bottom: window.innerHeight - rect.top + 8 }) });
  };
  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  };
  const choose = (choice: Choice) => {
    if (choice.disabled) return;
    close(true);
    if (choice.id !== selectedId) onChange(choice.id === 'off' ? null : choice.id);
  };
  const show = () => {
    if (disabled || !state) return;
    placePopup(); setQuery('');
    setActive(Math.max(0, choices.findIndex(choice => choice.id === selectedId)));
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    search.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!popup.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) close();
    };
    const reposition = (event: Event) => { if (!popup.current?.contains(event.target as Node)) placePopup(); };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', placePopup);
    window.addEventListener('scroll', reposition, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', placePopup);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => {
    if (open) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, listId]);

  const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    else if (event.key === 'Tab') close(true);
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      if (!filtered.length) return;
      const step = event.key === 'ArrowUp' || event.key === 'End' ? -1 : 1;
      let next = event.key === 'Home' ? 0 : event.key === 'End' ? filtered.length - 1 : (active + step + filtered.length) % filtered.length;
      for (let i = 0; i < filtered.length && filtered[next]?.disabled; i++) next = (next + step + filtered.length) % filtered.length;
      setActive(next);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const choice = filtered[active];
      if (choice) choose(choice);
    }
  };

  return <div className="app-shortcut-picker">
    <button type="button" id="shortcut-app" ref={trigger} className="app-shortcut-trigger" disabled={disabled || !state}
      aria-labelledby={`${labelId} ${listId}-value`} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
      onClick={() => open ? close() : show()}
      onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); show(); } }}>
      <ChoiceIcon choice={selected} />
      <span className="app-shortcut-copy"><span id={`${listId}-value`} className="app-shortcut-name">{state ? selected.name : 'Loading apps…'}</span>
        <span className="app-shortcut-detail">{selected.kind === 'app' ? 'Open application' : selected.description}</span></span>
      {selected.id === GLASS_VOICE_TARGET && <span className="app-shortcut-default">Default</span>}
      <svg className="app-shortcut-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m5 6 3-3 3 3m-6 4 3 3 3-3" /></svg>
    </button>
    {open && createPortal(<div className="app-shortcut-popover" ref={popup} style={position} onKeyDown={handleKeys}>
      <div className="app-shortcut-search">
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m13 13 4 4" /></svg>
        <input ref={search} type="search" placeholder="Search apps…" aria-label="Search apps" role="combobox" aria-expanded="true"
          aria-controls={listId} aria-autocomplete="list" aria-activedescendant={filtered[active] ? `${listId}-${active}` : undefined}
          value={query} onChange={event => { setQuery(event.target.value); setActive(0); }} />
        <span className="app-shortcut-escape">esc</span>
      </div>
      <div id={listId} role="listbox" aria-labelledby={labelId} className="app-shortcut-options">
        {filtered.map((choice, index) => <div key={choice.id} role="presentation">
          {choice.kind === 'app' && (index === 0 || filtered[index - 1]?.kind !== 'app') && <div className="app-shortcut-group" role="presentation">Applications</div>}
          <button type="button" role="option" id={`${listId}-${index}`} tabIndex={-1} aria-selected={choice.id === selectedId}
            aria-disabled={choice.disabled || undefined} className="app-shortcut-option" data-active={index === active}
            title={choice.appPath} onPointerMove={() => { if (!choice.disabled) setActive(index); }} onClick={() => choose(choice)}>
            <ChoiceIcon choice={choice} lazy />
            <span className="app-shortcut-copy"><span className="app-shortcut-name">{choice.name}</span>
              {choice.description && <span className="app-shortcut-detail">{choice.description}</span>}</span>
            {choice.id === GLASS_VOICE_TARGET && <span className="app-shortcut-default">Default</span>}
            <span className="app-shortcut-check" aria-hidden="true">{choice.id === selectedId && <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="m3 8 3 3 7-7" /></svg>}</span>
          </button>
        </div>)}
        {!filtered.length && <div className="app-shortcut-empty">No apps found.</div>}
      </div>
    </div>, document.body)}
  </div>;
}
