import { useEffect, useState } from 'react';
import type { CaptureEntry, CaptureSettings, CaptureStatus } from '../../../shared/capture';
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

export function CapturePanel({ status, error, busy, configure }: ReturnType<typeof useCaptureStatus>) {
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
  return <>
    <div className="settings-group capture-controls">
      <ToggleTile title="Background capture" description="Save transcripts, app names and window titles locally. Get permission from everyone before recording. Capture resumes when Memo opens."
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
    <CaptureHistory status={status} />
  </>;
}

const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });
const sourceNames = { mic: 'Microphone', system: 'System audio', dictation: 'Dictation' };
const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

function CaptureHistory({ status }: { status: CaptureStatus }) {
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
  const [playing, setPlaying] = useState<number>();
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

  async function remove(id: number) {
    if (!window.confirm('Permanently delete this transcript and any saved audio?')) return;
    try {
      await window.electronAPI.capture.delete(id);
      setEntries(rows => rows.filter(row => row.id !== id));
    } catch {
      setError('Could not delete this entry.');
    }
  }

  return <section className="settings-group capture-history">
    <h2>History</h2>
    <input type="search" placeholder="Search captures" aria-label="Search captures" value={query} onChange={event => {
      setQuery(event.target.value);
      setPages(1);
      setLoading(true);
      setPlaying(undefined);
      setEntries([]);
    }} />
    {error && <p role="alert">{error}</p>}
    {live.map(entry => <article className="settings-tile capture-live" key={entry.id}>
      <span className="settings-help">Live · {sourceNames[entry.source]} · {time.format(entry.startedAt)}</span>
      <p>{entry.text}</p>
    </article>)}
    {!entries.length && !live.length && !error && <p role="status" className="settings-help">
      {loading ? 'Loading…' : query.trim() ? 'No matching captures.' : 'Your captured speech will appear here.'}
    </p>}
    {entries.map((entry, index) => {
      const previous = entries[index - 1];
      const date = day.format(entry.startedAt);
      return <div key={entry.id}>
        {(!previous || date !== day.format(previous.startedAt)) && <h3>{date}</h3>}
        <article className="settings-tile">
          <div className="settings-tile__top settings-help">
            <span>{time.format(entry.startedAt)} · {sourceNames[entry.source]}
              {entry.app && ' · ' + entry.app}{entry.title && ' · ' + entry.title}</span>
            {entry.hasAudio && <button className="settings-button" onClick={() => setPlaying(playing === entry.id ? undefined : entry.id)}>
              {playing === entry.id ? 'Close' : 'Play'}
            </button>}
            <button className="settings-button" onClick={() => remove(entry.id)}>Delete</button>
          </div>
          <p>{entry.text}</p>
          {playing === entry.id && entry.hasAudio && <Clip id={entry.id} />}
        </article>
      </div>;
    })}
    {more && <button className="settings-button" disabled={loading} onClick={() => { setLoading(true); setPages(n => n + 1); }}>Load older captures</button>}
  </section>;
}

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
  return <audio controls autoPlay src={url} onError={() => setUrl(null)} />;
}
