import { app, systemPreferences } from 'electron';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { CaptureSettings, CaptureStatus } from '../../shared/capture';
import { CaptureHistory, validateSettings, type Utterance } from './CaptureHistory';

type Transcribe = (pcm: string) => Promise<string>;

type OpenRecorder = (settings: CaptureSettings, onEvent: (event: any) => void, signal: AbortSignal) => Promise<() => Promise<void>>;

class Session {
  private cancel = new AbortController();
  private opening?: Promise<() => Promise<void>>;
  private drained = Promise.resolve();
  private pending = 0;
  private closed = false;
  private stopping = false;
  private timeout?: NodeJS.Timeout;

  constructor(
    private openRecorder: OpenRecorder,
    private settings: CaptureSettings,
    private transcribe: Transcribe,
    private ready: () => void,
    private fail: (message: string) => void,
    private save: (audio: Utterance, text: string) => void,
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
          else this.fail(event?.message || 'Recorder error.');
        }, this.cancel.signal);
      });
      await this.opening;
    } catch {
      if (!this.stopping) this.fail('Unable to start the Capture recorder.');
    }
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
    this.pending++;
    this.drained = this.drained.then(async () => {
      const text = await this.transcribe(audio.pcm);
      if (text) this.save(audio, text);
    }).catch(() => this.fail('Unable to transcribe or save speech locally.'))
      .finally(() => { this.pending--; });
  }

  async stop(): Promise<void> {
    this.stopping = true;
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
