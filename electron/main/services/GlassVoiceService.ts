// Compatibility for the original Glass bridge and its integration tests.
import type { AppContext } from '../../shared/electron-api';
import { glassVoiceAssistant } from './VoiceAssistantRegistry';
import { VoiceAssistantService } from './VoiceAssistantService';

export class GlassVoiceService extends VoiceAssistantService {
  constructor(microphone: (paused: boolean) => Promise<void>, presentation: (active: boolean) => void,
    failure: (message: string) => void, recordFile?: string, directory = glassVoiceAssistant().directory,
    captureContext: () => Promise<AppContext | undefined> = async () => undefined) {
    super(microphone, presentation, failure, recordFile, { ...glassVoiceAssistant(), directory }, captureContext);
  }
}
