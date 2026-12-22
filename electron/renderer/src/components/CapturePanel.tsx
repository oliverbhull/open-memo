import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { CaptureEntry, CaptureSettings, CaptureStatus } from '../../../shared/capture';
import { FeedEntry } from './FeedEntry';
import { ToggleTile } from './ToggleTile';
import '../styles/capture.css';

const states = { off: 'Off', starting: 'Starting…', capturing: 'Capturing', stopping: 'Stopping…', error: 'Needs attention' };

export function useCaptureStatus() {
  const [status, setStatus] = useState<CaptureStatus>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (window.electronAPI.platform !== 'darwin') return;
    const api = window.electronAPI.capture;
    let initial = true;
    const unsubscribe = api.onChanged(next => {
      initial = false;
      setStatus(next);
    });
    api.status().then(next => { if (initial) setStatus(next); })
      .catch(() => { if (initial) setError('Could not read Capture settings.'); });
    return () => { initial = false; unsubscribe(); };
  }, []);

  async function configure(patch: Partial<CaptureSettings>) {
    setBusy(true);
    setError('');
    try {
      setStatus(await window.electronAPI.capture.configure(patch));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }
  return { status, error, busy, configure };
}

export function CaptureControls({ status, error, busy, configure }: ReturnType<typeof useCaptureStatus>) {
  if (!status) return <p className="settings-help" role="status">{error || 'Loading Capture…'}</p>;
  const { settings, state } = status;
  const disabled = busy || state === 'starting' || state === 'stopping';
  function retention(key: 'audioDays' | 'retentionDays', label: string) {
    return <label className="settings-tile__top settings-help">{label}
      <select value={settings[key]} disabled={disabled} onChange={event => {
        const days = Number(event.target.value);
        if (days && (!settings[key] || days < settings[key]) &&
          !window.confirm('Older items outside this period will be permanently deleted. Continue?')) return;
        void configure({ [key]: days });
      }}>
        <option value={0}>Forever</option>
        {[1, 7, 30, 90].map(days => <option key={days} value={days}>{days} {days === 1 ? 'day' : 'days'}</option>)}
      </select>
    </label>;
  }
  return (
    <div className="settings-group capture-controls">
      <ToggleTile title="Capture" description="Save transcripts, app names and window titles locally. Get permission from everyone before recording. Capture resumes when Memo opens."
        checked={settings.enabled} disabled={disabled} onChange={enabled => configure({ enabled })} />
      <div className="settings-tile__top settings-help">
        <span role="status" data-capture={state}>{states[state]}</span>
        {state === 'error' && <button className="settings-button" disabled={disabled} onClick={() => configure({ enabled: true })}>Retry</button>}
      </div>
      {(error || status.error) && <p role="alert">{error || status.error}</p>}
      <details>
        <summary>Sources and storage</summary>
        <div className="settings-grid">
          <ToggleTile title="Microphone" description="Speech from your selected dictation input." checked={settings.mic}
            disabled={disabled || !settings.system} onChange={mic => configure({ mic })} />
          <ToggleTile title="System audio" description="Calls and other audio playing on this Mac. Requires macOS 14.2 or later."
            checked={settings.system} disabled={disabled || !settings.mic} onChange={system => configure({ system })} />
          <ToggleTile title="Save original audio" description="Keep new speech clips alongside their transcripts."
            checked={settings.saveAudio} disabled={disabled} onChange={saveAudio => configure({ saveAudio })} />
          <div className="settings-tile">
            {retention('retentionDays', 'Keep transcripts')}
            {retention('audioDays', 'Keep audio')}
            <p className="settings-help">Deleting a transcript also removes its audio.</p>
          </div>
        </div>
      </details>
    </div>
  );
}

const sourceNames = { mic: 'Microphone', system: 'System audio', dictation: 'Dictation' };
export function CapturePanel({ status }: { status?: CaptureStatus }) {
  const search = useRef<HTMLInputElement>(null);
  const [showSearch, setShowSearch] = useState(false);
  useEffect(() => {
    function find(event: KeyboardEvent) {
      if (event.metaKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setShowSearch(true);
        search.current?.select();
      }
    }
    window.addEventListener('keydown', find);
    return () => window.removeEventListener('keydown', find);
  }, []);
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<CaptureEntry[]>([]);
  const searching = !!query;
  useEffect(() => {
    const report = () => {
      void window.electronAPI.capture.setPreviewVisible(!searching && !document.hidden).catch(() => {});
    };
    report();
    document.addEventListener('visibilitychange', report);
    return () => {
      document.removeEventListener('visibilitychange', report);
      void window.electronAPI.capture.setPreviewVisible(false).catch(() => {});
    };
  }, [searching]);
  const [previews, setPreviews] = useState<CaptureEntry[]>([]);
  useEffect(() => {
    const api = window.electronAPI.capture;
    let initial = true;
    const unsubscribe = api.onLive(rows => {
      initial = false;
      setPreviews(rows);
    });
    // An arriving update supersedes an older in-flight snapshot.
    api.live().then(rows => { if (initial) setPreviews(rows); }).catch(() => {
      // A later live event can repopulate previews independently of history.
    });
    return () => { initial = false; unsubscribe(); };
  }, []);
  const live = query ? [] : previews.filter(row => row.id < 0);
  const [pages, setPages] = useState(1);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let cancelled = false;
    async function refresh() {
      const rows: CaptureEntry[] = [];
      for (let page = 0; page < pages; page++) {
        const batch = await window.electronAPI.capture.search(query.trim(), page * 100);
        if (cancelled) return;
        rows.push(...batch);
        if (batch.length < 100) break;
      }
      setMore(rows.length === pages * 100);
      setEntries([...new Map(rows.map(row => [row.id, row])).values()]);
      setError('');
    }
    const timer = setTimeout(() => {
      refresh().catch(() => { if (!cancelled) setError('Could not load Capture history.'); })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, 180);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, pages, status]);

  const remove = useCallback(async (id: number) => {
    if (!window.confirm('Permanently delete this transcript and any saved audio?')) return;
    try {
      await window.electronAPI.capture.delete(id);
      setEntries(rows => rows.filter(row => row.id !== id));
    } catch {
      setError('Could not delete this entry.');
    }
  }, []);

  function updateQuery(value: string) {
    if (value === query) return;
    setQuery(value);
    setPages(1);
    setLoading(true);
    setEntries([]);
  }

  return <div className="app-feed-view capture-history">
    {showSearch && <input ref={search} autoFocus type="search" placeholder="Search captures" aria-label="Search captures"
      value={query} onChange={event => updateQuery(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          updateQuery('');
          setShowSearch(false);
        }
      }} />}
    <div className="feed-container" onScroll={({ currentTarget: el }) => {
      if (more && !loading && el.scrollHeight - el.scrollTop - el.clientHeight < 100) {
        setLoading(true);
        setPages(n => n + 1);
      }
    }}>
      {error && <p role="alert">{error}</p>}
      {!entries.length && !live.length && !error && <div className="empty-state">
        <div role="status" className="empty-state-text">
          {loading ? 'Loading…' : query.trim() ? 'No matching captures.' : status?.settings.enabled
            ? 'Your captured speech will appear here.' : 'Turn on Capture in General to start recording.'}
        </div>
      </div>}
      {[...live, ...entries].map(entry => <CaptureRow key={entry.id} entry={entry} remove={remove} />)}
    </div>
  </div>;
}

const CaptureRow = memo(function CaptureRow({ entry, remove }: { entry: CaptureEntry; remove: (id: number) => void }) {
  const live = entry.id < 0;
  const [expanded, setExpanded] = useState(false);
  return <FeedEntry
    entry={{
      id: String(entry.id), text: entry.text, timestamp: entry.startedAt,
      appContext: entry.app ? { appName: entry.app, windowTitle: entry.title } : undefined,
    }}
    subtitle={[live && 'Live', sourceNames[entry.source], entry.app, entry.title].filter(Boolean).join(' · ')}
    isExpanded={live || expanded}
    onExpandToggle={() => setExpanded(value => !value)}
  >
    {!live && <div className="capture-actions" onClick={event => event.stopPropagation()}>
      {entry.hasAudio && <Clip id={entry.id} />}
      <button className="settings-text-button" onClick={() => remove(entry.id)}>Delete</button>
    </div>}
  </FeedEntry>;
}, (a, b) => a.entry.id === b.entry.id && a.entry.text === b.entry.text &&
  a.entry.hasAudio === b.entry.hasAudio && a.entry.startedAt === b.entry.startedAt &&
  a.entry.app === b.entry.app && a.entry.title === b.entry.title && a.entry.source === b.entry.source);

function Clip({ id }: { id: number }) {
  const [url, setUrl] = useState<string | null>();
  useEffect(() => {
    let cancelled = false;
    let src: string | undefined;
    window.electronAPI.capture.audio(id).then(data => {
      if (cancelled) return;
      if (!data) return setUrl(null);
      const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
      src = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
      setUrl(src);
    }).catch(() => { if (!cancelled) setUrl(null); });
    return () => { cancelled = true; if (src) URL.revokeObjectURL(src); };
  }, [id]);
  if (!url) return <span className="settings-help">{url === null ? 'Audio unavailable.' : 'Loading audio…'}</span>;
  return <audio controls src={url} onError={() => setUrl(null)} />;
}
