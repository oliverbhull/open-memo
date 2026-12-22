import type { CaptureEntry, CaptureStatus } from '../shared/capture';
import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppUpdateStatus,
  AsrModelId,
  DictationReadiness,
  DictationDelivery,
  DictationLatency,
  DictationQuickSettings,
  ElectronAPI,
  MemoSttError,
  MicrophoneInputState,
  PhraseReplacementRule,
  ToastData,
  TranscriptionData,
  TranscriptionExportDocument,
} from '../shared/electron-api';
import type { MemoEntry } from '../shared/memo-entry';
import type { RecordingHotkeyCapture } from '../shared/recordingHotkey';

// Store callback references for proper cleanup
const transcriptionCallbacks = new Set<(data: TranscriptionData) => void>();
const statusCallbacks = new Set<(status: string) => void>();
const errorCallbacks = new Set<(error: MemoSttError) => void>();

// Wrapper functions that can be properly removed
const transcriptionHandler = (_event: Electron.IpcRendererEvent, data: TranscriptionData) => {
  transcriptionCallbacks.forEach(callback => callback(data));
};

const statusHandler = (_event: Electron.IpcRendererEvent, status: string) => {
  statusCallbacks.forEach(callback => callback(status));
};

const errorHandler = (_event: Electron.IpcRendererEvent, error: MemoSttError) => {
  errorCallbacks.forEach(callback => callback(error));
};

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
const electronAPI = {
  capture: {
    mcp: () => ipcRenderer.invoke('capture:mcp'),
    setPreviewVisible: visible => ipcRenderer.invoke('capture:preview-visible', visible),
    live: () => ipcRenderer.invoke('capture:live'),
    onLive: callback => {
      const handler = (_event: Electron.IpcRendererEvent, entries: CaptureEntry[]) => callback(entries);
      ipcRenderer.on('capture:live-changed', handler);
      return () => { ipcRenderer.removeListener('capture:live-changed', handler); };
    },
    status: () => ipcRenderer.invoke('capture:status'),
    configure: patch => ipcRenderer.invoke('capture:configure', patch),
    search: (query, offset = 0) => ipcRenderer.invoke('capture:search', query, offset),
    delete: id => ipcRenderer.invoke('capture:delete', id),
    audio: id => ipcRenderer.invoke('capture:audio', id),
    onChanged: callback => {
      const handler = (_event: Electron.IpcRendererEvent, status: CaptureStatus) => callback(status);
      ipcRenderer.on('capture:changed', handler);
      return () => { ipcRenderer.removeListener('capture:changed', handler); };
    },
  },
  appShortcut: {
    getStatus: () => ipcRenderer.invoke('app-shortcut:get'),
    select: (applicationPath: string | null) => ipcRenderer.invoke('app-shortcut:select', applicationPath),
  },
  voiceAssistant: {
    getStatus: () => ipcRenderer.invoke('voice-assistant:get'),
    select: (id: string | null) => ipcRenderer.invoke('voice-assistant:select', id),
  },
  platform: process.platform,
  onDictationLatency: (callback: (data: DictationLatency) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: DictationLatency) => callback(data);
    ipcRenderer.on('dictation:latency', listener);
    return () => ipcRenderer.removeListener('dictation:latency', listener);
  },
  onDictationDelivery: (callback: (data: DictationDelivery) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: DictationDelivery) => callback(data);
    ipcRenderer.on('dictation:delivery', handler);
    return () => ipcRenderer.removeListener('dictation:delivery', handler);
  },
  // Transcription events
  onTranscription: (callback: (data: TranscriptionData) => void) => {
    // Remove existing listener to prevent duplicates, then re-add if needed
    ipcRenderer.removeListener('transcription:new', transcriptionHandler);
    transcriptionCallbacks.add(callback);
    // Add listener now that we have at least one callback
    ipcRenderer.on('transcription:new', transcriptionHandler);
  },
  
  removeTranscriptionListener: () => {
    transcriptionCallbacks.clear();
    ipcRenderer.removeListener('transcription:new', transcriptionHandler);
  },

  entries: {
    initialize: (): Promise<{ legacyImportComplete: boolean }> => (
      ipcRenderer.invoke('entries:initialize')
    ),
    importLegacy: (entries: MemoEntry[]): Promise<{ imported: number }> => (
      ipcRenderer.invoke('entries:import-legacy', entries)
    ),
    save: (entry: MemoEntry): Promise<void> => ipcRenderer.invoke('entries:save', entry),
    get: (id: string): Promise<MemoEntry | null> => ipcRenderer.invoke('entries:get', id),
    list: (limit: number, offset: number): Promise<MemoEntry[]> => (
      ipcRenderer.invoke('entries:list', limit, offset)
    ),
    getAllActive: (): Promise<MemoEntry[]> => ipcRenderer.invoke('entries:get-all-active'),
    getTotalWordCount: (): Promise<number> => ipcRenderer.invoke('entries:get-total-word-count'),
  },

  appUpdate: {
    getStatus: () => ipcRenderer.invoke('app-update:get-status'),
    open: () => ipcRenderer.invoke('app-update:open'),
    onStatus: (callback: (status: AppUpdateStatus) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, status: AppUpdateStatus) => callback(status);
      ipcRenderer.on('app-update:status', handler);
      return () => ipcRenderer.removeListener('app-update:status', handler);
    },
  },

  // Status events
  onStatus: (callback: (status: string) => void) => {
    // Remove existing listener to prevent duplicates, then re-add if needed
    ipcRenderer.removeListener('memo-stt:status', statusHandler);
    statusCallbacks.add(callback);
    // Add listener now that we have at least one callback
    ipcRenderer.on('memo-stt:status', statusHandler);
  },

  removeStatusListener: () => {
    statusCallbacks.clear();
    ipcRenderer.removeListener('memo-stt:status', statusHandler);
  },

  // Error events
  onError: (callback: (error: MemoSttError) => void) => {
    // Remove existing listener to prevent duplicates, then re-add if needed
    ipcRenderer.removeListener('memo-stt:error', errorHandler);
    errorCallbacks.add(callback);
    // Add listener now that we have at least one callback
    ipcRenderer.on('memo-stt:error', errorHandler);
  },

  removeErrorListener: () => {
    errorCallbacks.clear();
    ipcRenderer.removeListener('memo-stt:error', errorHandler);
  },

  // Commands
  getStatus: (): Promise<string> => {
    return ipcRenderer.invoke('memo-stt:get-status');
  },

  restart: (): Promise<void> => {
    return ipcRenderer.invoke('memo-stt:restart');
  },

  // Permission handlers
  checkMicrophonePermission: (): Promise<boolean> => {
    return ipcRenderer.invoke('permissions:check-microphone');
  },

  requestMicrophonePermission: (): Promise<boolean> => {
    return ipcRenderer.invoke('permissions:request-microphone');
  },

  openMicrophonePreferences: (): Promise<void> => {
    return ipcRenderer.invoke('permissions:open-microphone-preferences');
  },

  checkInputMonitoringPermission: (): Promise<boolean> => {
    return ipcRenderer.invoke('permissions:check-input-monitoring');
  },

  requestInputMonitoringPermission: (): Promise<boolean> => {
    return ipcRenderer.invoke('permissions:request-input-monitoring');
  },

  openInputMonitoringPreferences: (): Promise<void> => {
    return ipcRenderer.invoke('permissions:open-input-monitoring-preferences');
  },

  checkAccessibilityPermission: (): Promise<boolean> => {
    return ipcRenderer.invoke('permissions:check-accessibility');
  },

  requestAccessibilityPermission: (): Promise<boolean> => {
    return ipcRenderer.invoke('permissions:request-accessibility');
  },

  openSystemPreferences: (): Promise<void> => {
    return ipcRenderer.invoke('permissions:open-system-preferences');
  },

  openAutomationPreferences: (): Promise<void> => {
    return ipcRenderer.invoke('permissions:open-automation-preferences');
  },

  restartApp: (): Promise<void> => {
    return ipcRenderer.invoke('app:restart');
  },

  startMemoSttService: (): Promise<DictationReadiness> => {
    return ipcRenderer.invoke('app:start-memo-stt-service');
  },

  // User name handlers
  saveUserName: (name: string): Promise<void> => {
    return ipcRenderer.invoke('user:save-name', name);
  },

  getUserName: (): Promise<string | null> => {
    return ipcRenderer.invoke('user:get-name');
  },

  isUserOnboarded: (userName: string): Promise<boolean> => {
    return ipcRenderer.invoke('user:is-onboarded', userName);
  },

  markUserOnboarded: (userName: string): Promise<void> => {
    return ipcRenderer.invoke('user:mark-onboarded', userName);
  },

  interface: {
    setOverlayAccentColor: (color: string): Promise<void> => ipcRenderer.invoke('overlay:set-accent-color', color),
    getSettings: (): Promise<{
      asrModel: AsrModelId;
      hotkey: string;
      lockHotkey: string;
      glassHotkey: string;
      sayEnterToPressEnter: boolean;
      sendImmediately: boolean;
      handsFreeMode: boolean;
      saveAudio: boolean;
      dictationSounds: boolean;
      experimentalEmailFormatting: boolean;
      groqKeySaved: boolean;
      groqCleanupEnabled: boolean;
      vocabWords: string[];
      phraseReplacements: PhraseReplacementRule[];
      startAtLogin: boolean;
    }> => {
      return ipcRenderer.invoke('settings:getInterfaceSettings');
    },
    setVocabWords: (vocabWords: string[]): Promise<boolean> => {
      return ipcRenderer.invoke('settings:setVocabWords', vocabWords);
    },
    setPhraseReplacements: (rules: PhraseReplacementRule[]): Promise<boolean> => {
      return ipcRenderer.invoke('settings:setPhraseReplacements', rules);
    },
    setSayEnterToPressEnter: (enabled: boolean): Promise<boolean> => {
      return ipcRenderer.invoke('settings:setSayEnterToPressEnter', enabled);
    },
    setSendImmediately: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke('settings:setSendImmediately', enabled),
    setHandsFreeMode: (enabled: boolean): Promise<boolean> => {
      return ipcRenderer.invoke('settings:setHandsFreeMode', enabled);
    },
    onDictationSettingsChanged: (callback: (settings: DictationQuickSettings) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, settings: DictationQuickSettings) => callback(settings);
      ipcRenderer.on('settings:dictation-changed', listener);
      return () => ipcRenderer.removeListener('settings:dictation-changed', listener);
    },
    setRecordingHotkey: (hotkey: string): Promise<string> => {
      return ipcRenderer.invoke('settings:setRecordingHotkey', hotkey);
    },
    setRecordingLockHotkey: (hotkey: string): Promise<string> => ipcRenderer.invoke('settings:setRecordingLockHotkey', hotkey),
    setGlassHotkey: (hotkey: string): Promise<string> => ipcRenderer.invoke('settings:setGlassHotkey', hotkey),
    beginHotkeyCapture: (): Promise<void> => ipcRenderer.invoke('settings:beginHotkeyCapture'),
    endHotkeyCapture: (): Promise<void> => ipcRenderer.invoke('settings:endHotkeyCapture'),
    onHotkeyCapture: (callback: (capture: RecordingHotkeyCapture) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, capture: RecordingHotkeyCapture) => callback(capture);
      ipcRenderer.on('settings:hotkeyCapture', listener);
      return () => ipcRenderer.removeListener('settings:hotkeyCapture', listener);
    },
    setSaveAudio: (enabled: boolean): Promise<boolean> => {
      return ipcRenderer.invoke('settings:setSaveAudio', enabled);
    },
    setDictationSounds: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke('settings:setDictationSounds', enabled),
    setExperimentalEmailFormatting: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke('settings:setExperimentalEmailFormatting', enabled),
    saveGroqApiKey: (apiKey: string): Promise<boolean> => ipcRenderer.invoke('settings:saveGroqApiKey', apiKey),
    removeGroqApiKey: (): Promise<void> => ipcRenderer.invoke('settings:removeGroqApiKey'),
    setGroqCleanupEnabled: (enabled: boolean): Promise<boolean> => ipcRenderer.invoke('settings:setGroqCleanupEnabled', enabled),
    openGroqKeysPage: (): Promise<void> => ipcRenderer.invoke('settings:openGroqKeysPage'),
    setWindowsSpeechModel: (model: 'whisper-base.en-q5_1' | 'nemotron-streaming'): Promise<void> => ipcRenderer.invoke('settings:setWindowsSpeechModel', model),
    setStartAtLogin: (enabled: boolean): Promise<boolean> => {
      return ipcRenderer.invoke('settings:setStartAtLogin', enabled);
    },
  },
  microphone: {
    getState: (): Promise<MicrophoneInputState> => ipcRenderer.invoke('microphone:get-state'),
    selectSystemInput: (deviceName: string | null): Promise<MicrophoneInputState> => (
      ipcRenderer.invoke('microphone:select-system-input', deviceName)
    ),
    onStateChanged: (callback: (state: MicrophoneInputState) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: MicrophoneInputState) => callback(state);
      ipcRenderer.on('microphone:state-changed', handler);
      return () => ipcRenderer.removeListener('microphone:state-changed', handler);
    },
  },
  audio: {
    get: (entryId: string): Promise<{ success: boolean; data?: Uint8Array; error?: string }> => (
      ipcRenderer.invoke('audio:get', entryId)
    ),
    delete: (entryId: string): Promise<{ success: boolean; error?: string }> => (
      ipcRenderer.invoke('audio:delete', entryId)
    ),
    openFolder: (): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke('audio:openFolder'),
  },
  openEmailThread: (url: string): Promise<void> => ipcRenderer.invoke('email:openThread', url),
  appIcons: {
    get: (appName: string, bundleId?: string, websiteDomain?: string, appPath?: string): Promise<string | null> => (
      ipcRenderer.invoke('app-icon:get', appName, bundleId, websiteDomain, appPath)
    ),
  },
  onOpenSettings: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('settings:open', handler);
    return () => ipcRenderer.removeListener('settings:open', handler);
  },
  exportJson: (document: TranscriptionExportDocument): Promise<{
    success: boolean;
    canceled?: boolean;
    error?: string;
  }> => ipcRenderer.invoke('export:json', document),
  // Audio Source Management
  audioSource: {
    onShowToast: (callback: (toast: ToastData) => void) => {
      ipcRenderer.on('audio:showToast', (_event, toast) => callback(toast));
      return () => {
        ipcRenderer.removeAllListeners('audio:showToast');
      };
    },
    /** Called by the renderer's devicechange listener when an audio input device is added or removed. */
    notifyInputDeviceChanged: (): Promise<void> => {
      return ipcRenderer.invoke('audio:inputDeviceChanged');
    },
  },
} satisfies ElectronAPI;

contextBridge.exposeInMainWorld('electronAPI', electronAPI);
