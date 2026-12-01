import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VoiceAssistantOption } from '../../shared/voiceAssistant';

export interface VoiceAssistantDestination extends VoiceAssistantOption {
  directory: string;
}

interface VoiceBridgeDescriptor {
  version: 1;
  pid: number;
  socket: string;
  token: string;
  protocol?: string;
  name?: string;
}

export function glassVoiceAssistant(): VoiceAssistantDestination {
  return { id: 'glass', name: 'Glass', directory: path.join(os.homedir(), 'Library/Application Support/Memo Glass Experiment') };
}

function privateEntry(file: string, kind: 'directory' | 'file' | 'socket'): boolean {
  const stat = fs.lstatSync(file);
  return !stat.isSymbolicLink() && stat.uid === process.getuid!() && (stat.mode & 0o077) === 0
    && (kind === 'directory' ? stat.isDirectory() : kind === 'socket' ? stat.isSocket() : stat.isFile() && stat.size <= 4096);
}

/** Read only the current user's private, versioned local voice connection. */
export function readVoiceBridge(directory: string): VoiceBridgeDescriptor {
  const file = path.join(directory, 'bridge.json');
  const socket = path.join(directory, 'bridge.sock');
  if (!privateEntry(directory, 'directory') || !privateEntry(file, 'file') || !privateEntry(socket, 'socket')) {
    throw Error('Invalid voice connection permissions.');
  }
  const descriptor = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (descriptor.version !== 1 || descriptor.socket !== socket || !Number.isSafeInteger(descriptor.pid) || descriptor.pid <= 0
    || typeof descriptor.token !== 'string' || !/^[a-f0-9]{64}$/.test(descriptor.token)) {
    throw Error('Invalid voice connection.');
  }
  return descriptor;
}

export class VoiceAssistantRegistry {
  constructor(
    private root = path.join(os.homedir(), 'Library/Application Support/Memo/Voice Assistants'),
    private glass = glassVoiceAssistant(),
  ) {}

  resolve(id: string): VoiceAssistantDestination {
    if (id === 'glass') return this.glass;
    if (!/^[a-z0-9][a-z0-9.-]{0,99}$/.test(id)) throw Error('Choose a connected voice assistant.');
    const directory = path.join(this.root, id);
    // Keep an offline selection addressable so interrupted sessions can recover.
    return { id, name: this.registered(id)?.name ?? id, directory };
  }

  list(): VoiceAssistantDestination[] {
    const assistants = [this.glass];
    try {
      if (!privateEntry(this.root, 'directory')) return assistants;
      for (const entry of fs.readdirSync(this.root, { withFileTypes: true }).slice(0, 100)) {
        if (!entry.isDirectory() || entry.name === 'glass') continue;
        const destination = this.registered(entry.name);
        if (destination) assistants.push(destination);
      }
    } catch { /* No compatible apps have registered yet. */ }
    return assistants.sort((a, b) => a.name.localeCompare(b.name));
  }

  private registered(id: string): VoiceAssistantDestination | undefined {
    if (!/^[a-z0-9][a-z0-9.-]{0,99}$/.test(id)) return undefined;
    try {
      if (!privateEntry(this.root, 'directory')) return undefined;
      const directory = path.join(this.root, id);
      const descriptor = readVoiceBridge(directory);
      if (descriptor.protocol !== 'memo-voice-v1' || typeof descriptor.name !== 'string'
        || !descriptor.name.trim() || descriptor.name.length > 80 || /[\u0000-\u001f\u007f]/.test(descriptor.name)) return undefined;
      return { id, name: descriptor.name.trim(), directory };
    } catch { return undefined; }
  }
}
