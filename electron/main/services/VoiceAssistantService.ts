import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import type { AppContext } from '../../shared/electron-api';
import { voiceMessageWithContext } from '../../shared/glassVoiceContext';
import { glassVoiceAssistant, readVoiceBridge, type VoiceAssistantDestination } from './VoiceAssistantRegistry';

function connectionError(error: unknown, name: string): Error {
  if (['ENOENT', 'ENOTDIR', 'ECONNREFUSED', 'ENOTSOCK'].includes((error as NodeJS.ErrnoException)?.code || '')) {
    return new Error(name === 'Glass' ? 'Glass voice is not connected. Open Glass and enable Memo voice shortcut in Settings → Voice, then try again.' : `${name} voice is not connected. Open ${name} and enable its Memo voice connection, then try again.`);
  }
  return error instanceof Error ? error : new Error(`${name} voice connection failed.`);
}

export class VoiceAssistantService {
  private directory: string;
  readonly assistantId: string;
  readonly assistantName: string;
  session: string | null = null;
  captureId: string | null = null;
  private owner: string | null = null;
  private serial: Promise<unknown> = Promise.resolve();
  private polling = false;
  private timer?: ReturnType<typeof setInterval>;
  private submitted = false;
  private micPaused = false;
  private epoch = 0;
  private recovered = false;
  private context?: Promise<AppContext | undefined>;
  constructor(private microphone: (paused: boolean) => Promise<void>, private presentation: (active: boolean) => void,
    private failure: (message: string) => void,
    private recordFile?: string,
    destination: VoiceAssistantDestination = glassVoiceAssistant(),
    private captureContext: () => Promise<AppContext | undefined> = async () => undefined) {
    this.directory = destination.directory;
    this.assistantId = destination.id;
    this.assistantName = destination.name;
  }
  private persist(): void {
    if (!this.recordFile) return;
    if (!this.session && !this.micPaused) { fs.rmSync(this.recordFile, { force: true }); return; }
    const temporary = this.recordFile + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ session: this.session, owner: this.owner, paused: this.micPaused, assistantId: this.assistantId }), { mode: 0o600 });
    fs.renameSync(temporary, this.recordFile);
  }
  async recover(): Promise<void> {
    if (this.recovered) return;
    if (this.recordFile && fs.existsSync(this.recordFile)) {
      const stat = fs.lstatSync(this.recordFile);
      if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) || stat.size > 4096) throw Error(`Previous ${this.assistantName} voice ownership is invalid.`);
      const prior = JSON.parse(fs.readFileSync(this.recordFile, 'utf8'));
      if ((prior.assistantId ?? 'glass') !== this.assistantId) throw Error('The previous voice assistant must release the microphone before changing assistants.');
      if (typeof prior.session !== 'string' || typeof prior.owner !== 'string') throw Error(`Close ${this.assistantName} before restarting Open Memo.`);
      this.session = prior.session; this.owner = prior.owner; this.micPaused = prior.paused === true;
      await this.end();
    }
    this.recovered = true;
  }
  private ownerAlive(): boolean {
    const pid = Number(this.owner?.split(':')[0]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
  }

  private request(op: string, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const directory = this.directory;
    const socketPath = path.join(directory, 'bridge.sock');
    let descriptor;
    try {
      descriptor = readVoiceBridge(directory);
      if (this.assistantId !== 'glass' && descriptor.protocol !== 'memo-voice-v1') throw Error('Unsupported voice connection.');
    }
    catch (error) { throw connectionError(error, this.assistantName); }
    const identity = descriptor.pid + ':' + createHash('sha256').update(descriptor.token).digest('hex');
    if (this.owner && this.owner !== identity) throw Error(`${this.assistantName} restarted. End the previous voice session before trying again.`);
    if (op === 'prepare') this.owner = identity;
    const body = JSON.stringify({ version: 1, token: descriptor.token, op, ...fields }) + '\n';
    if (Buffer.byteLength(body) > 65536) throw Error(`The held message is too long for ${this.assistantName}.`);
    return new Promise((resolve, reject) => {
      const socket = net.connect(socketPath); let response = '';
      const timer = setTimeout(() => socket.destroy(new Error(`${this.assistantName} voice did not respond.`)), op === 'cancel' ? 5000 : 4000);
      socket.on('connect', () => socket.write(body));
      socket.on('error', error => reject(connectionError(error, this.assistantName))); socket.on('close', () => { clearTimeout(timer); if (!response.includes('\n')) reject(Error(`${this.assistantName} disconnected.`)); });
      socket.on('data', chunk => {
        response += chunk.toString();
        if (Buffer.byteLength(response) > 65536) { socket.destroy(Error(`Invalid ${this.assistantName} response.`)); return; }
        if (!response.includes('\n')) return;
        try { const value = JSON.parse(response.split('\n')[0]!); if (value.ok !== true) throw Error(`${this.assistantName} is unavailable. Check its Voice settings.`); resolve(value); }
        catch (error) { reject(error); }
        socket.end();
      });
    });
  }

  isSubmitted(): boolean { return this.submitted; }
  async probe(): Promise<boolean> { try { return (await this.request('probe')).ready === true; } catch { return false; } }

  begin(captureId: string, anchor: { x: number; y: number }): void {
    const epoch = ++this.epoch;
    // Start the bounded native snapshot immediately, before preparing the orb.
    const context = this.captureContext().catch(() => undefined);
    this.serial = this.serial.then(async () => {
      await this.end();
      if (this.epoch !== epoch) return;
      this.session = randomUUID(); this.captureId = captureId; this.submitted = false;
      this.context = context;
      const preparing = this.request('prepare', { sessionId: this.session, anchor });
      this.persist();
      const result = await preparing;
      if (this.epoch !== epoch) { await this.end(); return; }
      if (result.ready !== true) throw Error(`${this.assistantName} voice is not ready.`);
      this.presentation(true);
      this.timer = setInterval(() => { void this.poll(); }, 350);
    }).catch(error => this.fail(error));
  }

  async applicationContext(captureId: string): Promise<AppContext | undefined> {
    await this.serial;
    if (this.captureId !== captureId) return undefined;
    const context = await this.context;
    return this.captureId === captureId ? context : undefined;
  }

  async submit(captureId: string, text: string): Promise<boolean> {
    await this.serial;
    const context = await this.applicationContext(captureId);
    if (!this.session || this.captureId !== captureId || this.submitted) return false;
    this.submitted = true;
    const session = this.session, epoch = this.epoch;
    try {
      this.micPaused = true; this.persist();
      await this.microphone(true);
      if (this.epoch !== epoch || this.session !== session || this.captureId !== captureId) return false;
      const result = await this.request('submit', { sessionId: session, eventId: randomUUID(), text: voiceMessageWithContext(text, context) });
      if (result.accepted !== true) throw Error(`${this.assistantName} did not accept the message.`);
      return true;
    } catch (error) { await this.fail(error); return false; }
  }

  async cancel(): Promise<void> { ++this.epoch; await this.serial; await this.end(); }
  private async end(): Promise<void> {
    clearInterval(this.timer); this.timer = undefined;
    if (this.session) {
      try {
        const reply = await this.request('cancel', { sessionId: this.session });
        if (reply.microphone !== false) throw Error(`${this.assistantName} has not released the microphone.`);
      } catch (error) { if ((this.micPaused || this.submitted) && this.ownerAlive()) throw error; }
      this.session = this.captureId = this.owner = null;
      this.context = undefined;
    }
    this.presentation(false);
    if (this.micPaused) { await this.microphone(false); this.micPaused = false; }
    this.persist();
  }
  private async poll(): Promise<void> {
    if ((!this.session && !this.micPaused) || this.polling) return;
    this.polling = true;
    try { if (!this.session) { await this.end(); return; } const state = await this.request('status', { sessionId: this.session }); if (state.active === false) await this.end(); }
    catch (error) { await this.fail(error); }
    finally { this.polling = false; }
  }
  private async fail(error: unknown): Promise<void> {
    this.failure(error instanceof Error ? error.message : `${this.assistantName} voice failed.`);
    try { await this.end(); } catch {
      this.failure(`Close ${this.assistantName} to return microphone capture to Open Memo.`);
      this.timer ??= setInterval(() => { void this.poll(); }, 800);
    }
    this.presentation(false);
  }
}
