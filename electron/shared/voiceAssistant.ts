export interface VoiceAssistantOption {
  id: string;
  name: string;
}

export interface VoiceAssistantStatus {
  enabled: boolean;
  selectedId: string;
  ready: boolean;
  assistants: VoiceAssistantOption[];
}
