export interface CaptureSettings {
  enabled: boolean;
  mic: boolean;
  system: boolean;
  saveAudio: boolean;
  retentionDays: number; // 0 keeps transcripts indefinitely
  audioDays: number;
}
export interface CaptureStatus {
  settings: CaptureSettings;
  state: 'off' | 'starting' | 'capturing' | 'stopping' | 'error';
  error?: string;
}
export interface CaptureEntry {
  id: number;
  source: 'mic' | 'system' | 'dictation';
  startedAt: number;
  app: string;
  title: string;
  text: string;
  hasAudio: boolean;
}
