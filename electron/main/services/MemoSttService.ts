import { randomUUID } from 'node:crypto';
import { configureWindowsSpeech, windowsDictationPath } from './windowsRuntime';
import { configureConomo } from './conomoRuntime';
import { asrVocabulary } from './asrVocabulary';
import { spawn, spawnSync, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import path from 'path';
import fs from 'fs';
import { app } from 'electron';
import { logger } from '../utils/logger';
import { loadSettings, store } from './SettingsService';
import { resolveModelPackPath, verifyBundledWindowsConomo } from './ModelPackService';
import { resolveTranscriptionText } from '../../shared/transcription';
import { normalizeTranscriptionText } from './textProcessing';
import type { DictationReadiness, TranscriptionData as SharedTranscriptionData } from '../../shared/electron-api';
import type { RecordingHotkeyCapture } from '../../shared/recordingHotkey';

export interface AppContext {
  appPath?: string;
  appName: string;
  windowTitle: string;
  bundleId?: string;
}

export interface CapturedAudio {
  wavBuffer: Buffer;
  duration?: number;
}

export interface TranscriptionData extends SharedTranscriptionData {
  rawTranscript: string;
  processedText: string;
  wasProcessedByLLM: boolean;
  appContext?: AppContext;
  audioCapture?: CapturedAudio;
  finalReceivedAtMs?: number;
}

export type MemoSttStatus = 'stopped' | 'running' | 'error';

let nextInstanceId = 0;

export class MemoSttService extends EventEmitter {
  private process: ChildProcess | null = null;
  private stdinClosed: boolean = false;
  private status: MemoSttStatus = 'stopped';
  private buffer: string = '';
  private hotkey: string = 'function';
  private lockHotkey: string = 'function+controlleft';
  private glassHotkey: string = 'double-function';
  private restartAttempts: number = 0;
  private restartTimeout: NodeJS.Timeout | null = null;
  private readonly closedChildren = new WeakSet<ChildProcess>();
  private stopPromise: Promise<void> | null = null;
  private readyPromise: Promise<void> | null = null;
  private suspended = false;
  private readonly MAX_RESTART_ATTEMPTS = 5;
  private readonly RESTART_DELAY_BASE = 2000;
  // A WAV line is base64 encoded by the trusted native recorder. Allow long
  // dictations while still putting a hard ceiling on malformed output.
  private readonly MAX_BUFFER_SIZE = 64 * 1024 * 1024;
  private readonly instanceId: number;
  private pendingAudioData: { wavBuffer?: Buffer; duration?: number } | null = null;
  private hotkeyPermissionFailed = false;
  private readiness: DictationReadiness = {
    hotkey: false,
    microphone: false,
    model: false,
    ready: false,
  };
  constructor() {
    super();
    this.instanceId = ++nextInstanceId;
    logger.info(`[MemoSttService] Creating instance #${this.instanceId}`);

    // Load initial vocabulary from settings
    this.updateVocabulary();
  }

  setHotkey(hotkey: string): void {
    this.hotkey = hotkey;
  }

  setLockHotkey(hotkey: string): void { this.lockHotkey = hotkey; }

  setGlassHotkey(hotkey: string): void { this.glassHotkey = hotkey; }

  private async hotkeyCommand(command: string, acknowledgement: string): Promise<void> {
    if (this.status !== 'running') throw new Error('The recorder is not ready. Restart Memo and try again.');
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.removeListener('hotkeyAcknowledgement', onAck);
        this.removeListener('status', onStatus);
        error ? reject(error) : resolve();
      };
      const onAck = (line: string) => { if (line === acknowledgement) finish(); };
      const onStatus = (status: string) => { if (status !== 'running') finish(new Error('The recorder stopped. Try again.')); };
      const timer = setTimeout(() => finish(new Error('The keyboard listener did not respond. Restart Memo and try again.')), 3000);
      this.on('hotkeyAcknowledgement', onAck);
      this.on('status', onStatus);
      this.sendCommand(command);
    });
  }

  async captureHotkey(enabled: boolean): Promise<void> {
    await this.hotkeyCommand(`HOTKEY_CAPTURE:${enabled ? 1 : 0}`, `HOTKEY_CAPTURE_READY:${enabled ? 1 : 0}`);
  }

  async updateHotkeys(recording: string, lock: string, glass = this.glassHotkey): Promise<void> {
    if (this.status === 'running') {
      await this.hotkeyCommand(`HOTKEY_SET:${JSON.stringify({ recording, lock, glass })}`, 'HOTKEY_CONFIGURED');
    }
    this.hotkey = recording;
    this.lockHotkey = lock;
    this.glassHotkey = glass;
  }

  getReadiness(): DictationReadiness {
    return { ...this.readiness };
  }

  private updateReadiness(update: Partial<DictationReadiness>): void {
    this.readiness = { ...this.readiness, ...update };
    this.readiness.ready = this.readiness.hotkey && this.readiness.microphone && this.readiness.model;
    this.emit('readiness', this.getReadiness());
  }

  async waitUntilReady(timeoutMs = 60_000, signal?: AbortSignal): Promise<DictationReadiness> {
    signal?.throwIfAborted();
    if (this.readiness.ready) return this.getReadiness();
    if (this.status === 'error') {
      throw new Error('Memo could not start the microphone and keyboard shortcut.');
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', cancel);
        this.removeListener('readiness', onReadiness);
        this.removeListener('error', onError);
        this.removeListener('status', onStatus);
        this.removeListener('micDeviceError', onMicDeviceError);
      };
      const onReadiness = (state: DictationReadiness) => {
        if (!state.ready) return;
        cleanup();
        resolve(state);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onStatus = (status: MemoSttStatus) => {
        if (status === 'running') return;
        cleanup();
        reject(new Error('Memo stopped before the microphone and keyboard shortcut were ready.'));
      };
      const onMicDeviceError = () => {
        cleanup();
        reject(new Error('Memo could not open the system microphone.'));
      };
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Memo could not finish preparing the microphone and keyboard shortcut.'));
      }, timeoutMs);
      const cancel = () => onError(new Error('Capture cancelled.'));
      signal?.addEventListener('abort', cancel);
      this.on('readiness', onReadiness);
      this.on('error', onError);
      this.on('status', onStatus);
      this.on('micDeviceError', onMicDeviceError);
    });
  }

  /**
   * Send a command to the owned dictation process via stdin.
   * Used for settings like "Press Enter After Paste"
   */
  sendCommand(command: string): void {
    const childProcess = this.process;
    const stdin = childProcess?.stdin;

    if (
      childProcess &&
      stdin &&
      !childProcess.killed &&
      !this.stdinClosed &&
      !stdin.destroyed &&
      !stdin.writableEnded &&
      !stdin.writableFinished
    ) {
      try {
        const success = stdin.write(command + '\n');
        logger.debug(`[MemoSttService #${this.instanceId}] Sent command: ${command}`);
        
        // If write returns false, the stream buffer is full - wait for drain
        if (!success) {
          stdin.once('drain', () => {
            logger.debug(`[MemoSttService #${this.instanceId}] stdin drained after sending: ${command}`);
          });
        }
      } catch (error) {
        // Handle EPIPE and other write errors gracefully
        // EPIPE means the process has closed stdin (likely exiting)
        const streamError = error instanceof Error ? error as NodeJS.ErrnoException : new Error(String(error));
        this.handleStdinError(streamError, command);
      }
    } else {
      logger.warn(`[MemoSttService #${this.instanceId}] Cannot send command: process not running or stdin not available: ${command}`);
    }
  }

  private handleStdinError(error: NodeJS.ErrnoException, command?: string): void {
    if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED' || error.code === 'ERR_STREAM_WRITE_AFTER_END') {
      this.stdinClosed = true;
      const commandSuffix = command ? ` while sending: ${command}` : '';
      logger.debug(`[MemoSttService #${this.instanceId}] Process stdin closed (${error.code})${commandSuffix}`);
      return;
    }

    logger.error(`[MemoSttService #${this.instanceId}] dictation stdin error:`, error);
  }

  /** Update native speech-recognition vocabulary. */
  updateVocabulary(): void {
    const settings = loadSettings();
    const boostWords = asrVocabulary(settings.vocabWords);

    const vocab = { boostWords };
    logger.info(`[MemoSttService] Updated vocabulary: ${boostWords.length} boost words`);

    if (this.status === 'running') {
      this.sendCommand(`VOCAB:${JSON.stringify(vocab)}`);
    } else {
      logger.debug(`[MemoSttService #${this.instanceId}] Vocabulary staged until dictation starts`);
    }
  }

  private captureGuard?: () => Promise<void>;
  setCaptureGuard(guard: () => Promise<void>): void { this.captureGuard = guard; }
  async pauseForGlass(paused: boolean): Promise<void> {
    if (this.status !== 'running') { if (paused) throw new Error('The recorder stopped.'); return; }
    const requestId = randomUUID();
    await this.hotkeyCommand(`MIC_GLASS:${JSON.stringify({ requestId, paused })}`, `MIC_GLASS:${JSON.stringify({ requestId, paused })}`);
  }
  async start(): Promise<void> {
    await this.captureGuard?.();
    if (this.suspended) return;
    let windowsConomoRoot: string | null = null;
    if (process.platform === 'win32' && app.isPackaged) {
      try {
        windowsConomoRoot = await verifyBundledWindowsConomo();
      } catch (error) {
        logger.warn('[MemoSttService] Conomo pack verification failed:', error);
      }
    }
    if (this.stopPromise) {
      logger.debug(`[MemoSttService #${this.instanceId}] Waiting for the previous process to exit`);
      await this.stopPromise;
    }
    if (this.suspended) return;
    if (this.process && !this.process.killed) {
      logger.info(`[MemoSttService #${this.instanceId}] dictation process already running`);
      await this.readyPromise;
      return;
    }
    
    logger.info(`[MemoSttService #${this.instanceId}] Starting dictation service`);
    this.hotkeyPermissionFailed = false;
    this.readiness = { hotkey: false, microphone: false, model: false, ready: false };

    // Clear any pending restart
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }


    try {
      // Spawn the same owned binary in development and production.
      const isDev = process.env.NODE_ENV === 'development' || 
                    (typeof process.env.npm_lifecycle_event !== 'undefined' && 
                     process.env.npm_lifecycle_event.includes('dev')) ||
                    !app.isPackaged;
      
      let command: string;
      let args: string[];
      
      if (process.platform === 'win32') {
        command = windowsDictationPath();
        args = ['--hotkey', this.hotkey, '--lock-hotkey', this.lockHotkey];
      } else if (isDev) {
        // Development uses the same staged binary that release builds package.
        command = path.join(process.cwd(), '.build', 'dictation', 'memo-dictation');
        if (!fs.existsSync(command)) {
          throw new Error(`Memo dictation binary not found at ${command}. Run npm run build:dictation first.`);
        }
        args = ['--hotkey', this.hotkey, '--lock-hotkey', this.lockHotkey];
      } else {
        // Production: use bundled binary
        const prodPath = path.join(process.resourcesPath, 'dictation', 'memo-dictation');
        
        // Fallback paths if binary not found in expected location
        const alternatives = [
          prodPath,
          path.join(app.getAppPath(), '..', '..', 'Resources', 'dictation', 'memo-dictation'),
          path.join(process.resourcesPath, 'memo-dictation'),
        ];
        
        let binaryPath = prodPath;
        for (const altPath of alternatives) {
          if (fs.existsSync(altPath)) {
            binaryPath = altPath;
            logger.info(`[MemoSttService #${this.instanceId}] Found dictation binary at: ${binaryPath}`);
            break;
          }
        }
        
        if (!fs.existsSync(binaryPath)) {
          const errorMsg = `Memo dictation binary not found in any expected location. Tried: ${alternatives.join(', ')}. resourcesPath: ${process.resourcesPath}, appPath: ${app.getAppPath()}`;
          logger.error(`[MemoSttService #${this.instanceId}] ${errorMsg}`);
          throw new Error(errorMsg);
        }
        
        // Verify binary is executable
        try {
          const stats = fs.statSync(binaryPath);
          const isExecutable = (stats.mode & parseInt('111', 8)) !== 0;
          logger.info(`[MemoSttService #${this.instanceId}] Binary stats: mode=${stats.mode.toString(8)}, executable=${isExecutable}, size=${stats.size}`);
          
          if (!isExecutable) {
            logger.warn(`[MemoSttService #${this.instanceId}] Binary is not executable, attempting to fix...`);
            fs.chmodSync(binaryPath, 0o755);
            logger.info(`[MemoSttService #${this.instanceId}] Set binary permissions to 755`);
          }
        } catch (statError) {
          logger.error(`[MemoSttService #${this.instanceId}] Failed to check binary stats:`, statError);
        }
        
        // Verify code signing (if on macOS)
        if (process.platform === 'darwin') {
          const result = spawnSync('codesign', ['-dv', binaryPath], { encoding: 'utf8' });
          const details = (result.stderr || result.stdout || '').trim();
          if (result.status === 0) {
            logger.info(`[MemoSttService #${this.instanceId}] Code signing check: ${details}`);
          } else {
            logger.warn(`[MemoSttService #${this.instanceId}] Memo dictation sidecar is not signed: ${details || result.error?.message || 'unknown error'}`);
          }
        }
        
        command = binaryPath;
        args = ['--hotkey', this.hotkey, '--lock-hotkey', this.lockHotkey];
      }

      const settings = loadSettings();
      const handsFreeMode = settings.handsFreeMode ?? false;

      logger.info(`[MemoSttService #${this.instanceId}] Starting dictation: ${command} ${args.join(' ')}`);
      logger.info(`[MemoSttService #${this.instanceId}] Hands-free VAD: ${handsFreeMode}`);

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        MEMO_EMIT_AUDIO: settings.saveAudio ? '1' : '0',
        MEMO_HANDS_FREE: handsFreeMode ? '1' : '0',
        MEMO_GLASS_HOTKEY: this.glassHotkey,
        MEMO_GLASS_VOICE: store.get('shortcutAppPath') || store.get('glassVoiceEnabled') === true ? '1' : '0',
        MEMO_SHORTCUT_ACTION: store.get('shortcutAppPath') ? 'open-app' : 'voice',
      };
      if (process.platform === 'win32') {
        const conomoRoot = app.isPackaged ? windowsConomoRoot : resolveModelPackPath('conomo');
        configureWindowsSpeech(env, settings.asrModel, conomoRoot);
      } else {
        configureConomo(env, resolveModelPackPath('conomo'));
        logger.info(`[MemoSttService #${this.instanceId}] ASR runtime: Conomo`);
      }
      // An explicit system microphone is strict. The native process must either
      // open this device or fail; it must never substitute the macOS default.
      const micLabel = store.get('selectedSystemMicName');
      if (typeof micLabel === 'string' && micLabel.trim()) {
        env.MEMO_SYSTEM_INPUT_DEVICE = micLabel.trim().slice(0, 200);
        logger.info(`[MemoSttService] MEMO_SYSTEM_INPUT_DEVICE=${env.MEMO_SYSTEM_INPUT_DEVICE}`);
      }
      
      if (process.platform !== 'win32') env.MEMO_PARENT_PID = String(process.pid);
      const child = spawn(command, args, {
        cwd: isDev ? process.cwd() : undefined,
        stdio: ['pipe', 'pipe', 'pipe'], // Changed to 'pipe' for stdin to send commands
        env: env,
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      this.process = child;
      this.stdinClosed = false;
      let audioDeviceErrorReported = false;
      let startupStderr = '';

      child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
        if (this.process !== child) return;
        this.handleStdinError(error);
      });

      child.stdin?.on('close', () => {
        if (this.process !== child) return;
        this.stdinClosed = true;
        logger.debug(`[MemoSttService #${this.instanceId}] dictation stdin closed`);
      });

      child.stdout?.on('data', (data: Buffer) => {
        if (this.process !== child) return;
        this.handleStdout(data);
        // Connection state is managed entirely by Rust's CONNECTED:/DISCONNECTED: messages
        // No need for activity timeouts - Rust handles connection monitoring
      });

      child.stderr?.on('data', (data: Buffer) => {
        if (this.process !== child) return;
        // Log stderr but do not treat it as an error channel; the sidecar uses it for status messages.
        const message = data.toString();
        if (!this.readiness.ready) startupStderr = (startupStderr + message).slice(-2048);
        // Log at info level so we can see what's happening in production
        logger.info(`[memo-dictation stderr] ${message.trim()}`);
        
        
        // Check for error messages that indicate transcription failure
        // These should clear the processing state
        if (message.includes('❌ Error:') || message.includes('Error: Audio too short')) {
          logger.debug('[MemoSttService] Transcription error detected in stderr, clearing processing state');
          this.emit('processingFailed');
        }

        // Detect audio device unavailability errors from cpal/CoreAudio
        const isDeviceError = (
          message.includes('DeviceNotAvailable') ||
          message.includes('Device not available') ||
          message.includes('no input device') ||
          message.includes('No input device') ||
          message.includes('failed to open audio') ||
          message.includes('Failed to open audio') ||
          (message.toLowerCase().includes('audio') && message.toLowerCase().includes('device') && message.toLowerCase().includes('error'))
        );
        if (isDeviceError) {
          audioDeviceErrorReported = true;
          logger.warn('[MemoSttService] Audio device error detected in stderr, emitting micDeviceError');
          this.emit('micDeviceError', message.trim());
        }
      });

      child.on('error', (error: NodeJS.ErrnoException) => {
        if (this.process !== child) return;
        const errorDetails = {
          message: error.message,
          name: error.name,
          code: error.code,
          errno: error.errno,
          syscall: error.syscall,
          path: error.path,
          command: command,
          args: args,
        };
        logger.error(`[MemoSttService #${this.instanceId}] Failed to start memo-stt:`, errorDetails);
        
        // Provide helpful error message for common issues
        let userFriendlyError = error.message;
        if (error.code === 'ENOENT') {
          userFriendlyError = `Memo dictation binary not found. The app may not have been built correctly. Path: ${command}`;
        } else if (error.code === 'EACCES') {
          userFriendlyError = `Memo dictation binary is not executable. Please check file permissions. Path: ${command}`;
        }
        
        this.status = 'error';
        this.emit('status', 'error');
        this.emit('error', new Error(userFriendlyError));
      });

      child.on('close', (code: number | null, signal: string | null) => {
        this.closedChildren.add(child);
        logger.info(`[MemoSttService #${this.instanceId}] memo-stt process exited with code ${code}, signal ${signal}`);
        if (this.process !== child) return;
        
        // Clean up process references
        const wasRunning = this.status === 'running';
        this.buffer = '';
        this.pendingAudioData = null;
        this.process = null;
        this.stdinClosed = true;
        this.status = 'stopped';
        
        // Attempt to restart if it wasn't manually stopped and we haven't exceeded max attempts
        if (
          !this.hotkeyPermissionFailed &&
          code !== 0 &&
          code !== null &&
          wasRunning &&
          this.restartAttempts < this.MAX_RESTART_ATTEMPTS
        ) {
          // A startup exit can mean the bundled speech worker failed. Only an
          // explicit CoreAudio error should trigger microphone recovery.
          if (!this.readiness.ready) {
            if (!audioDeviceErrorReported && !this.hotkeyPermissionFailed) {
              const detail = startupStderr.trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 500);
              const message = this.readiness.model
                ? 'Memo dictation could not finish starting.'
                : 'The included speech model could not start.';
              const error = new Error(detail ? `${message} ${detail}` : message);
              logger.error(`[MemoSttService] ${error.message}`);
              this.status = 'error';
              this.emit('error', error);
            }
            this.emit('status', this.status);
            return;
          }

          const delay = this.RESTART_DELAY_BASE * Math.pow(2, this.restartAttempts);
          this.restartAttempts++;
          logger.info(`Attempting to restart memo-stt in ${delay}ms (attempt ${this.restartAttempts}/${this.MAX_RESTART_ATTEMPTS})...`);
          
          this.restartTimeout = setTimeout(() => {
            if (this.status === 'stopped') {
              this.start();
            }
          }, delay);
        } else if (this.restartAttempts >= this.MAX_RESTART_ATTEMPTS) {
          logger.error('Max restart attempts reached. Stopping auto-restart.');
          this.emit('error', new Error('Max restart attempts reached'));
        }
        this.emit('status', this.status);
      });

      this.status = 'running';
      this.emit('status', 'running');

      // The native command-reader thread has no ready event. Keep its existing
      // stabilization window, but make it an awaited ownership boundary.
      const ready = new Promise<void>((resolve) => setTimeout(resolve, 500));
      this.readyPromise = ready;
      await ready;
      if (this.readyPromise === ready) this.readyPromise = null;
      if (this.process === child && !child.killed && child.stdin) {
        this.updateVocabulary();
      }
    } catch (error) {
      logger.error(`[MemoSttService #${this.instanceId}] Error starting memo-stt:`, error);
      this.status = 'error';
      this.emit('status', 'error');
      this.emit('error', error);
    }
  }
  
  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    // Clear any pending restart
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }


    // Reset restart attempts on manual stop
    this.restartAttempts = 0;

    const processToKill = this.process;
    this.status = 'stopped';
    this.emit('status', 'stopped');

    if (processToKill && !this.closedChildren.has(processToKill)) {
      logger.info(`[MemoSttService #${this.instanceId}] Stopping memo-stt process...`);
      this.stdinClosed = true;
      this.stopPromise = new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(forceKillTimeout);
          logger.info(`[MemoSttService #${this.instanceId}] memo-stt process exited`);
          resolve();
        };
        const forceKillTimeout = setTimeout(() => {
          if (!this.closedChildren.has(processToKill)) {
            logger.warn('Process streams did not close gracefully, forcing its process group to stop');
            this.signalProcessGroup(processToKill, 'SIGKILL');
          }
        }, 2_000);
        processToKill.once('close', finish);
        this.signalProcessGroup(processToKill, 'SIGTERM');
      }).finally(() => {
        this.stopPromise = null;
      });
    }

    // Drain complete output lines before discarding the final partial line.
    await this.stopPromise;
    this.buffer = '';
    this.pendingAudioData = null;
  }

  async suspend(): Promise<void> {
    this.suspended = true;
    await this.stop();
  }

  getStatus(): MemoSttStatus {
    return this.status;
  }

  /**
   * Restart the memo-stt service
   */
  onRecorderRestart?: (restart: () => Promise<void>) => Promise<void>;

  async restart(): Promise<void> {
    if (this.onRecorderRestart) return this.onRecorderRestart(() => this.restartProcess());
    return this.restartProcess();
  }

  private async restartProcess(): Promise<void> {
    logger.info(`[MemoSttService #${this.instanceId}] Restarting memo-stt service...`);
    await this.stop();
    await this.start();
  }

  private signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) {
        logger.warn(`[MemoSttService] Could not send ${signal}:`, error);
      }
    }
  }

  // Capture shares the existing process and decoder. Never use sendCommand
  // for PCM because its diagnostic paths log the command payload.
  private captureSequence = 0;

  setCapturePreviews(visible: boolean) {
    const input = this.process?.stdin;
    if (input && !this.stdinClosed && input.writable && this.status === 'running') {
      input.write(visible ? 'CAPTURE_PREVIEWS:1\n' : 'CAPTURE_PREVIEWS:0\n');
    }
  }

  async openCapture(settings: { mic: boolean; system: boolean; saveAudio: boolean }, receive: (event: any) => void, signal?: AbortSignal) {
    const child = this.process;
    if (!child?.stdin || this.status !== 'running') throw new Error('Dictation is unavailable.');
    await this.waitUntilReady(60_000, signal);
    signal?.throwIfAborted();
    if (this.process !== child || this.stdinClosed) throw new Error('Recorder changed.');
    let resolve!: () => void;
    const stopped = new Promise<void>(done => { resolve = done; });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      child.removeListener('close', disconnected);
      this.removeListener('captureEvent', event);
      resolve();
    };
    const disconnected = () => {
      finish();
      receive({ type: 'error', message: 'The dictation recorder stopped. Retry Capture when ready.' });
    };
    const event = (value: any) => {
      if (value.type === 'stopped') finish();
      else receive(value);
    };
    child.once('close', disconnected);
    this.on('captureEvent', event);
    child.stdin.write(settings.mic && settings.saveAudio ? 'CAPTURE_SAVE_AUDIO:1\n' : 'CAPTURE_SAVE_AUDIO:0\n');
    child.stdin.write(`CAPTURE_START:${+settings.mic}:${+settings.system}\n`);
    return async () => {
      if (finished) return;
      child.stdin?.write('CAPTURE_STOP\n');
      // Fail closed if a system tap cannot be stopped.
      const timer = setTimeout(() => {
        if (!finished && this.process === child) this.signalProcessGroup(child, 'SIGKILL');
      }, 5000);
      await stopped;
      clearTimeout(timer);
    };
  }

  transcribeCapture(pcm: string): Promise<string> {
    const child = this.process;
    const input = child?.stdin;
    if (!child || !input || this.stdinClosed || this.status !== 'running') {
      return Promise.reject(new Error('Shared speech worker is unavailable.'));
    }
    const id = ++this.captureSequence;
    const channel = 'captureResult:' + id;
    return new Promise((resolve, reject) => {
      const finish = (text?: unknown) => {
        clearTimeout(timer);
        child.removeListener('close', failed);
        this.removeListener(channel, finish);
        if (typeof text === 'string') resolve(text);
        else reject(new Error('Shared speech worker did not transcribe the clip.'));
      };
      const failed = () => finish();
      const timer = setTimeout(failed, 125_000);
      child.once('close', failed);
      this.once(channel, finish);
      input.write(`CAPTURE_AUDIO:${id}:${pcm}\n`);
    });
  }

  private handleStdout(data: Buffer): void {
    const text = data.toString();
    
    // Prevent unbounded buffer growth
    if (this.buffer.length + text.length > this.MAX_BUFFER_SIZE) {
      logger.warn('Buffer size exceeded, clearing buffer');
      this.buffer = '';
      // Still try to process the new data
      this.buffer = text;
    } else {
      this.buffer += text;
    }

    // Process complete lines
    const lines = this.buffer.split('\n');
    // Keep the last incomplete line in buffer
    this.buffer = lines.pop() || '';

    for (const line of lines) {
      this.processLine(line.trim()).catch(error => {
        logger.error('[MemoSttService] Failed to process stdout line:', error);
        this.emit('processingFailed');
      });
    }
  }

  private async processLine(line: string): Promise<void> {
    if (line.startsWith('CAPTURE_EVENT:')) {
      try { this.emit('captureEvent', JSON.parse(line.slice('CAPTURE_EVENT:'.length))); }
      catch { this.emit('captureEvent', { type: 'error', message: 'Invalid recorder event.' }); }
      return;
    }
    if (line.startsWith('CAPTURE_RESULT:')) {
      const match = /^CAPTURE_RESULT:(\d+):(.*)$/.exec(line);
      if (match) {
        let result = null;
        try { result = JSON.parse(match[2]!); } catch { /* reject invalid response */ }
        this.emit('captureResult:' + match[1], result);
      }
      return;
    }
    if (line === 'APP_SHORTCUT') { this.emit('appShortcut'); return; }
    if (line.startsWith('MIC_GLASS:')) {
      const value = JSON.parse(line.slice('MIC_GLASS:'.length));
      this.emit('hotkeyAcknowledgement', `MIC_GLASS:${JSON.stringify({ requestId: value.requestId, paused: value.paused })}`);
      return;
    }
    if (line.startsWith('GLASS_EMPTY:')) { logger.warn('[Glass voice] No words recognized; cancelling prepared session'); this.emit('glassEmpty', line.slice('GLASS_EMPTY:'.length)); return; }
    if (line.startsWith('HOTKEY_STATE:')) { logger.info('[Shortcut] ' + line.slice('HOTKEY_STATE:'.length)); return; }
    if (line.startsWith('GLASS_CAPTURE:')) { logger.info('[Glass voice] Double-Fn/custom shortcut recognized'); this.emit('glassCapture', line.slice('GLASS_CAPTURE:'.length)); return; }
    if (line === 'GLASS_INTERRUPT' || line === 'GLASS_CANCELLED') { this.emit('glassCancel'); return; }
    if (line === 'HOTKEY_CONFIGURED'  || line.startsWith('HOTKEY_CAPTURE_READY:')) {
      this.emit('hotkeyAcknowledgement', line);
      return;
    }
    if (line.startsWith('HOTKEY_CAPTURE:')) {
      const captured = JSON.parse(line.slice('HOTKEY_CAPTURE:'.length)) as RecordingHotkeyCapture;
      if (Array.isArray(captured.keys) && typeof captured.complete === 'boolean') this.emit('hotkeyCapture', captured);
      return;
    }
    if (line === 'HOTKEY_READY') {
      logger.info('[MemoSttService] Hotkey listener authorized');
      this.updateReadiness({ hotkey: true });
      return;
    }

    if (line === 'HOTKEY_PERMISSION_REQUIRED' || line.startsWith('HOTKEY_ERROR:')) {
      this.hotkeyPermissionFailed = true;
      const error = new Error(
        line === 'HOTKEY_PERMISSION_REQUIRED'
          ? 'Input Monitoring permission is required. Enable Memo in System Settings → Privacy & Security → Input Monitoring, then restart Memo.'
          : `The dictation hotkey listener failed: ${line.slice('HOTKEY_ERROR:'.length).trim()}`,
      );
      logger.error(`[MemoSttService] ${error.message}`);
      this.status = 'error';
      this.emit('status', 'error');
      this.emit('error', error);
      return;
    }

    if (line.startsWith('MIC_INFO:')) {
      const rest = line.slice('MIC_INFO:'.length);
      const tabIdx = rest.indexOf('\t');
      if (tabIdx > 0) {
        const name = rest.slice(0, tabIdx).trim();
        const rateStr = rest.slice(tabIdx + 1).trim();
        const rate = parseInt(rateStr, 10);
        const selectedName = store.get('selectedSystemMicName')?.trim();
        if (selectedName && name.toLocaleLowerCase() !== selectedName.toLocaleLowerCase()) {
          logger.error(
            `[MemoSttService] Selected microphone mismatch: requested ${selectedName}, opened ${name}`,
          );
          this.emit('micDeviceError', `requested ${selectedName}, opened ${name}`);
          return;
        }
        try {
          store.set('lastSystemMicDevice', name || null);
          store.set('lastSystemMicSampleRate', Number.isFinite(rate) ? rate : null);
        } catch (e) {
          logger.debug('[MemoSttService] Could not persist MIC_INFO:', e);
        }
        logger.info(`[MemoSttService] Active microphone: ${name} (${rate} Hz)`);
        this.updateReadiness({ microphoneName: name });
        this.emit('micInfoUpdated');
      }
      return;
    }

    if (line === 'MIC_READY') {
      logger.info('[MemoSttService] Selected microphone stream is ready');
      this.updateReadiness({ microphone: true });
      return;
    }

    if (line === 'Ready!') {
      logger.info('[MemoSttService] Speech model is ready');
      this.updateReadiness({ model: true });
      return;
    }

    // Handle AUDIO_LEVELS: lines (if memo-stt outputs them)
    if (line.startsWith('AUDIO_LEVELS:')) {
      const jsonStr = line.slice('AUDIO_LEVELS:'.length);
      try {
        const levels = JSON.parse(jsonStr);
        if (Array.isArray(levels)) {
          this.emit('audioLevels', levels);
        }
      } catch (error) {
        logger.debug('Failed to parse AUDIO_LEVELS:', error);
      }
      return;
    }

    // memo-stt emits both OPUS and WAV. WAV is the only retained format because
    // browsers decode it reliably without another codec dependency.
    if (line.startsWith('AUDIO_DATA:')) {
      if (loadSettings().saveAudio) this.pendingAudioData = {};
      return;
    }

    if (line.startsWith('AUDIO_DURATION:')) {
      if (!loadSettings().saveAudio) return;
      const duration = Number.parseFloat(line.slice('AUDIO_DURATION:'.length));
      if (Number.isFinite(duration) && duration >= 0) {
        this.pendingAudioData ??= {};
        this.pendingAudioData.duration = duration;
      }
      return;
    }

    if (line.startsWith('AUDIO_WAV:')) {
      if (!loadSettings().saveAudio) return;
      const wavBuffer = Buffer.from(line.slice('AUDIO_WAV:'.length), 'base64');
      if (wavBuffer.length < 44 || wavBuffer.subarray(0, 4).toString('ascii') !== 'RIFF') {
        logger.warn('[MemoSttService] Ignored invalid WAV data from recorder');
        return;
      }
      this.pendingAudioData ??= {};
      this.pendingAudioData.wavBuffer = wavBuffer;
      return;
    }
    
    // Detect recording start - memo-stt outputs "🎤 Recording..." when recording starts
    if (line.includes('🎤 Recording...') || line.includes('Recording...')) {
      logger.debug('[MemoSttService] Recording started');
      this.pendingAudioData = null;
      this.emit('recordingStarted');
      return;
    }
    
    // Detect recording stop - memo-stt outputs "⏹️  Stopped" when recording stops
    if (line.includes('⏹️  Stopped') || line.includes('Stopped (')) {
      logger.debug('[MemoSttService] Recording stopped');
      this.emit('recordingStopped');
      return;
    }
    
    // Detect processing state - memo-stt outputs "🔄 Transcribing..." when processing
    if (line.includes('🔄 Transcribing...') || line.includes('Transcribing...')) {
      logger.debug('[MemoSttService] Processing started');
      this.emit('processingStarted');
      return;
    }

    // No-speech path: memo-stt does not print FINAL — unblock UI and restore system output mute
    if (line.includes('📝 (no speech detected)')) {
      logger.debug('[MemoSttService] No speech detected (ASR finished)');
      this.pendingAudioData = null;
      this.emit('processingCompleted');
      return;
    }
    
    // No need for additional detection here
    
    // Detect error messages that indicate transcription failure
    // These can appear in stdout as well (though usually in stderr)
    if (line.includes('❌ Error:') || line.includes('Error: Audio too short')) {
      logger.debug('[MemoSttService] Transcription error detected in stdout, clearing processing state');
      this.pendingAudioData = null;
      this.emit('processingFailed');
      return;
    }
    
    if (!line.startsWith('FINAL:')) {
      return;
    }

    const finalReceivedAtMs = performance.now();
    try {
      const jsonStr = line.slice(6).trim(); // Remove "FINAL:" prefix
      const transcription: TranscriptionData = JSON.parse(jsonStr);

      // Validate transcription data
      if (!transcription.rawTranscript && !transcription.processedText) {
        this.pendingAudioData = null;
        logger.warn('Received empty transcription, skipping');
        this.emit('processingCompleted');
        return;
      }

      const text = normalizeTranscriptionText(resolveTranscriptionText(transcription));
      if (!text) {
        logger.warn('Received empty or punctuation-only transcription text, skipping');
        const glassCaptureId = transcription.context?.glassCaptureId;
        if (typeof glassCaptureId === 'string' && glassCaptureId) this.emit('glassEmpty', glassCaptureId);
        this.pendingAudioData = null;
        this.emit('processingCompleted');
        return;
      }

      // Emit transcription event (normal flow)
      const audioCapture = this.takePendingAudio();
      this.emit('transcription', {
        ...transcription,
        finalReceivedAtMs,
        processedText: text,
        ...(audioCapture ? { audioCapture } : {}),
      });
      
      // The async transcription listener owns completion after cleanup and delivery.
    } catch (error) {
      logger.error('Failed to parse dictation response');
      logger.debug('Dictation response error:', error);
      this.pendingAudioData = null;
      this.emit('processingFailed');
    }
  }

  private takePendingAudio(): CapturedAudio | undefined {
    if (!loadSettings().saveAudio) {
      this.pendingAudioData = null;
      return undefined;
    }

    const pending = this.pendingAudioData;
    this.pendingAudioData = null;
    return pending?.wavBuffer
      ? { wavBuffer: pending.wavBuffer, ...(pending.duration !== undefined ? { duration: pending.duration } : {}) }
      : undefined;
  }

}
