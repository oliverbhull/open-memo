export interface InstalledApplication {
  name: string;
  path: string;
}

export interface AppShortcutState {
  selectedPath: string | null;
  applications: InstalledApplication[];
  legacyVoiceName?: string;
  voiceAssistantId?: string;
}
export const GLASS_VOICE_TARGET = 'glass-voice';

