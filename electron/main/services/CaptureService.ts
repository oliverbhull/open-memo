import { app, systemPreferences } from 'electron';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { CaptureEntry, CaptureSettings, CaptureStatus } from '../../shared/capture';
import { ignoreCapture, CaptureHistory, validateSettings, type SavedClip, type Utterance } from './CaptureHistory';

type Transcribe = (pcm: string) => Promise<string>;

type OpenRecorder = (settings: CaptureSettings, onEvent: (event: any) => void, signal: AbortSignal) => Promise<() => Promise<void>>;

class Session {
  private cancel = new AbortController();
  private opening?: Promise<() => Promise<void>>;
  private drained = Promise.resolve();
  private pending = 0;
  private dictations = new Set<string>();
  private previews = new Map<Utterance['source'], Utterance>();
  private epochs = { mic: 0, system: 0 };
  private closed = false;
  private stopping = false;
  private timeout?: NodeJS.Timeout;

  constructor(
    private openRecorder: OpenRecorder,
    private settings: CaptureSettings,
    private transcribe: Transcribe,
    private ready: () => void,
    private fail: (message: string) => void,
    private publish: (source: Utterance['source'], entry?: CaptureEntry) => void,
    private save: (audio: SavedClip, text: string) => void,
  ) {}

  async launch(): Promise<void> {
    try {
      if (this.settings.mic && !await systemPreferences.askForMediaAccess('microphone')) {
        if (!this.stopping) this.fail('Allow microphone access in System Settings and try again.');
        return;
      }
      if (this.stopping) return;
      this.timeout = setTimeout(() => this.fail('Recorder timed out. Check audio permissions.'), 60_000);
      // Assign the promise before allowing synchronous callbacks to stop the recorder.
      this.opening = Promise.resolve().then(() => {
        if (this.stopping) return async () => {};
        return this.openRecorder({ ...this.settings }, event => {
          if (this.closed) return;
          if (event?.type === 'ready') {
            clearTimeout(this.timeout);
            if (!this.stopping) this.ready();
          } else if (event?.type === 'utterance') this.enqueue(event);
          else if (event?.type === 'dictation') this.reuseDictation(event);
          else if (event?.type === 'preview') this.preview(event);
          else this.fail(event?.message || 'Recorder error.');
        }, this.cancel.signal);
      });
      await this.opening;
    } catch {
      if (!this.stopping) this.fail('Unable to start the Capture recorder.');
    }
  }

  // The native recorder has already decoded these samples for Fn. This
  // event is history-only and must never run paste, cleanup or ASR again.
  private reuseDictation(event: Utterance & { recordingId: string; text: string }) {
    if (!this.settings.mic || event.source !== 'mic' || !event.recordingId ||
        this.dictations.has(event.recordingId) || typeof event.text !== 'string' ||
        ignoreCapture(event.text)) return;
    this.dictations.add(event.recordingId);
    if (this.dictations.size > 256) this.dictations.delete(this.dictations.values().next().value!);
    try {
      this.save({
        source: 'dictation', startedAt: event.startedAt, app: event.app, title: event.title,
        pcm: this.settings.saveAudio ? event.pcm : '',
      }, event.text);
    } catch {
      this.fail('Unable to save dictation to Capture history.');
    }
  }

  // At most one pending snapshot per channel. Fn owns the decoder while
  // held. Replace obsolete snapshots instead of replaying them on release.
  private preview(audio: Utterance): void {
    const { source } = audio;
    if (this.stopping || (source !== 'mic' && source !== 'system') || !this.settings[source]) return;
    const queued = this.previews.has(source);
    this.previews.set(source, audio);
    if (queued) return;
    const epoch = this.epochs[source];
    this.drained = this.drained.then(async () => {
      if (this.stopping || this.epochs[source] !== epoch) return;
      const snapshot = this.previews.get(source);
      this.previews.delete(source);
      if (!snapshot) return;
      try {
        const text = await this.transcribe(snapshot.pcm);
        if (this.stopping || this.epochs[source] !== epoch) return;
        this.publish(source, ignoreCapture(text) ? undefined : {
          source, id: source === 'mic' ? -1 : -2, startedAt: snapshot.startedAt,
          app: snapshot.app, title: snapshot.title, text, hasAudio: false,
        });
      } catch {
        // A preview is replaceable. The full clip still gets its final pass.
        if (!this.stopping && this.epochs[source] === epoch) this.publish(source);
      }
    });
  }

  private enqueue(audio: Utterance): void {
    if (!['mic', 'system'].includes(audio.source) || !this.settings[audio.source]) {
      this.fail('Unexpected audio source.');
      return;
    }
    if (this.pending >= 24) {
      this.fail('Transcription fell behind. Some speech could not be saved.');
      return;
    }
    this.epochs[audio.source]++;
    this.previews.delete(audio.source);
    this.pending++;
    this.drained = this.drained.then(async () => {
      const text = await this.transcribe(audio.pcm);
      this.publish(audio.source);
      if (!ignoreCapture(text)) this.save(audio, text);
    }).catch(() => this.fail('Unable to transcribe or save speech locally.'))
      .finally(() => { this.pending--; });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.previews.clear();
    this.cancel.abort();
    clearTimeout(this.timeout);
    const close = await this.opening?.catch(() => undefined);
    try {
      await close?.();
    } catch {
      this.fail('The recorder did not confirm shutdown.');
    }
    this.closed = true;
    await this.drained;
  }
}

export class CaptureService {
  private liveRows = new Map<Utterance['source'], CaptureEntry>();

  live(): CaptureEntry[] {
    return [...this.liveRows.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  private readonly history: CaptureHistory;
  private readonly maintenance: NodeJS.Timeout;
  private settings: CaptureSettings;
  private session?: Session;
  private state: CaptureStatus['state'] = 'off';
  private error?: string;
  private generation = 0;
  private stopped = Promise.resolve();
  private quitting = false;

  constructor(
    private openRecorder: OpenRecorder,
    private onChange: (value: CaptureStatus) => void,
    private transcribe: Transcribe,
    private onLive: (entries: CaptureEntry[]) => void = () => {},
  ) {
    const dir = path.join(app.getPath('userData'), 'capture');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    this.history = new CaptureHistory(new DatabaseSync(path.join(dir, 'history.sqlite')));
    this.settings = this.history.settings();
    this.history.prune(this.settings);
    this.maintenance = setInterval(() => {
      try {
        this.history.prune(this.settings);
        this.onChange(this.status());
      } catch {
        this.fail('Unable to apply Capture retention. Check available disk space.');
      }
    }, 3_600_000);
  }

  private restarting?: Promise<void>;

  async withRecorderRestart(restart: () => Promise<void>): Promise<void> {
    if (this.restarting) await this.restarting;
    if (this.quitting) return;
    const run = async () => {
      this.generation++;
      this.stop();
      if (this.settings.enabled) this.report('stopping');
      await this.stopped;
      if (!this.quitting) await restart();
    };
    this.restarting = run();
    try {
      await this.restarting;
    } finally {
      this.restarting = undefined;
      if (!this.quitting && this.settings.enabled) await this.configure({});
    }
  }

  async start(): Promise<void> {
    if (this.state === 'off' && this.settings.enabled) await this.configure({});
  }

  status(): CaptureStatus { return { settings: { ...this.settings }, state: this.state, error: this.error }; }

  private report(state: CaptureStatus['state'], error?: string): void {
    this.state = state;
    this.error = error;
    this.onChange(this.status());
  }

  private stop(): void {
    const session = this.session;
    this.session = undefined;
    if (this.liveRows.size) {
      this.liveRows.clear();
      this.onLive([]);
    }
    if (session) this.stopped = session.stop();
  }

  private fail(error: string): void {
    this.generation++;
    this.stop();
    this.settings.enabled = false;
    try { this.history.save(this.settings); } catch { error += ' Unable to persist the off setting.'; }
    this.report('error', error);
  }

  async configure(patch: Partial<CaptureSettings>): Promise<CaptureStatus> {
    if (this.quitting) return this.status();
    const next = validateSettings({ ...this.settings, ...patch });
    const generation = ++this.generation;
    this.stop();
    this.settings = next;
    try {
      this.history.save(next);
      this.report(next.enabled ? 'starting' : 'stopping');
      await this.stopped;
      if (generation !== this.generation) return this.status();
      this.history.prune(next);
      if (this.restarting && next.enabled) return this.status();
      if (!next.enabled) this.report('off');
      else {
        this.session = new Session(this.openRecorder, next, this.transcribe,
          () => this.report('capturing'), message => this.fail(message),
          (source, entry) => {
            if (this.generation !== generation || this.quitting) return;
            if (entry) this.liveRows.set(source, entry);
            else if (!this.liveRows.delete(source)) return;
            this.onLive(this.live());
          },
          (audio, text) => {
            this.history.insert(audio, text, next.saveAudio);
            this.onChange(this.status());
          });
        void this.session.launch();
      }
    } catch {
      this.fail('Unable to update Capture. Check available disk space.');
    }
    return this.status();
  }

  search(query: string, offset = 0) { return this.history.search(query, offset); }
  audio(id: number) { return this.history.audio(id); }
  delete(id: number): void {
    this.history.delete(id);
    this.onChange(this.status());
  }

  async shutdown(): Promise<void> {
    if (this.quitting) return this.stopped;
    this.quitting = true;
    this.generation++;
    clearInterval(this.maintenance);
    this.stop();
    await this.stopped;
    this.history.close();
  }
}
