import type { CaptureStatus } from '../../shared/capture';
import { app, Menu, Tray, nativeImage, clipboard, dialog } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { loadSettings, saveSettings, store as persistentStore } from './SettingsService.js';
import { isGroqCleanupEnabled } from './GroqService';
import { recordingHotkeyLabel } from '../../shared/recordingHotkey';
import { BrowserWindow } from 'electron';
import type { MemoSttService } from './MemoSttService';
import { audioInputService } from './AudioInputService';
import type { DictationQuickSettings, MicrophoneInputState } from '../../shared/electron-api';

// Track menu open state to prevent rebuilding while open
let menuIsOpen = false;
let pendingMenuUpdate = false;

// Tray and icon references
let tray: Tray | null = null;
let trayBaseIcon: Electron.NativeImage | null = null;
let trayRecordingIcon: Electron.NativeImage | null = null;
let trayProcessingIcon: Electron.NativeImage | null = null;

// State tracking
let isRecording = false;
let isProcessing = false;
let lastTranscript: string | null = null;
let mainWindow: BrowserWindow | null = null;
let memoSttService: MemoSttService | null = null;
let openMainWindowHandler: (() => void) | null = null;
let notchUnavailable = false;
export function setNotchUnavailable(unavailable: boolean) {
  if (notchUnavailable === unavailable) return;
  notchUnavailable = unavailable;
  updateMenuState();
}

let captureStatus: CaptureStatus | undefined;
let toggleCapture: (() => Promise<unknown>) | undefined;

export function setCaptureTray(status: CaptureStatus, toggle: () => Promise<unknown>) {
  if (captureStatus?.state === status.state && captureStatus.settings.enabled === status.settings.enabled) return;
  captureStatus = status;
  toggleCapture = toggle;
  updateMenuState();
}

let changingHandsFreeMode = false;

/** Apply the same setting and recorder changes from Settings and the tray. */
export async function setDictationSetting(key: keyof DictationQuickSettings, enabled: unknown): Promise<boolean> {
  if (typeof enabled !== 'boolean') throw new Error('Dictation settings must be a boolean.');
  const settings = loadSettings();
  const previous = settings[key];
  const changesHandsFree = key === 'handsFreeMode' && previous !== enabled;
  if (key === 'handsFreeMode' && changingHandsFreeMode) {
    throw new Error('Wait for hands free to finish changing.');
  }
  if (changesHandsFree && (isRecording || isProcessing)) {
    throw new Error('Finish your dictation before changing hands free.');
  }
  if (changesHandsFree) changingHandsFreeMode = true;
  try {
    saveSettings({ ...settings, [key]: enabled });
    if (changesHandsFree) await memoSttService?.restart();
  } catch (error) {
    saveSettings({ ...loadSettings(), [key]: previous });
    if (changesHandsFree) {
      await memoSttService?.restart().catch(restoreError => console.error('[Tray] Could not restore recorder:', restoreError));
    }
    throw error;
  } finally {
    if (changesHandsFree) changingHandsFreeMode = false;
    updateMenuState();
    if (mainWindow && !mainWindow.isDestroyed()) {
      const current = loadSettings();
      const quickSettings: DictationQuickSettings = {
        handsFreeMode: current.handsFreeMode,
        sendImmediately: current.sendImmediately,
        sayEnterToPressEnter: current.sayEnterToPressEnter,
        experimentalEmailFormatting: current.experimentalEmailFormatting,
      };
      mainWindow.webContents.send('settings:dictation-changed', quickSettings);
    }
  }
  return true;
}

/**
 * Set main window reference
 */
export function setMainWindow(window: BrowserWindow | null) {
  mainWindow = window;
}

export function setOpenMainWindowHandler(handler: (() => void) | null) {
  openMainWindowHandler = handler;
}

/**
 * Set MemoSttService reference for sending commands
 */
export function setMemoSttService(service: MemoSttService | null) {
  memoSttService = service;
}

/**
 * Set last transcript for copy functionality
 */
export function setLastTranscript(text: string | null) {
  lastTranscript = text;
}

function restartMemoStt(): void {
  memoSttService?.restart();
}

export function getMicrophoneInputState(): MicrophoneInputState {
  const devices = audioInputService.getDevices();
  return {
    selectedDeviceName: persistentStore.get('selectedSystemMicName') || null,
    defaultDeviceName: devices.find((device) => device.isDefault)?.name || null,
    devices: devices.map(({ name, isDefault }) => ({ name, isDefault })),
  };
}

function emitMicrophoneInputState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('microphone:state-changed', getMicrophoneInputState());
  }
}

export async function refreshAudioInputDevices(): Promise<boolean> {
  const devices = await audioInputService.refresh();
  const selectedName = persistentStore.get('selectedSystemMicName');
  let restarted = false;

  // An explicit selection is strict. Keep it selected while disconnected and
  // never restart against the macOS default.
  if (
    selectedName &&
    devices.length > 0 &&
    !devices.some((device) => device.name === selectedName)
  ) {
    console.log(`[Tray] Selected microphone is unavailable: ${selectedName}`);
  }

  // Reopen the remembered device when it returns.
  if (
    selectedName &&
    devices.some((device) => device.name === selectedName) &&
    persistentStore.get('lastSystemMicDevice') !== selectedName
  ) {
    console.log(`[Tray] Selected microphone is available again: ${selectedName}`);
    restartMemoStt();
    restarted = true;
  }

  updateMenuState();
  emitMicrophoneInputState();
  return restarted;
}

export async function selectSystemInput(deviceName: string | null): Promise<void> {
  if (deviceName && !audioInputService.getDevices().some((device) => device.name === deviceName)) {
    console.warn(`[Tray] Ignoring unavailable microphone selection: ${deviceName}`);
    return;
  }

  persistentStore.set('selectedSystemMicName', deviceName);

  // A CoreAudio device-change can invalidate memo-stt's existing device handle.
  // Always reopen the chosen input, even when the user reselects the same mic.
  restartMemoStt();
  updateMenuState();
  emitMicrophoneInputState();
}

async function refreshAudioInputsFromMenu(): Promise<void> {
  const alreadyRestarted = await refreshAudioInputDevices();
  if (
    !alreadyRestarted &&
    !persistentStore.get('selectedSystemMicName')
  ) {
    restartMemoStt();
  }
}

/**
 * Create system tray icon and menu
 */
export function createTray() {
  // Load properly sized tray icons (16×16 @ 1x, 32×32 @ 2x for Retina)
  let baseIcon: Electron.NativeImage | null = null;
  let recordingIcon: Electron.NativeImage | null = null;
  let processingIcon: Electron.NativeImage | null = null;
  
  try {
    const assetsPath = path.join(app.getAppPath(), 'assets');
    
    // Use @2x naming convention for Retina support
    baseIcon = nativeImage.createFromPath(path.join(assetsPath, 'icon-16.png'));
    if (!baseIcon.isEmpty()) {
      const icon2xPath = path.join(assetsPath, 'icon-16@2x.png');
      if (fs.existsSync(icon2xPath)) {
        baseIcon.addRepresentation({ scaleFactor: 2.0, dataURL: nativeImage.createFromPath(icon2xPath).toDataURL() });
      }
    }
    
    recordingIcon = nativeImage.createFromPath(path.join(assetsPath, 'icon_red-16.png'));
    if (!recordingIcon.isEmpty()) {
      // Note: icon_red-16@2x.png may not exist, that's okay
      const icon2xPath = path.join(assetsPath, 'icon_red-16@2x.png');
      if (fs.existsSync(icon2xPath)) {
        recordingIcon.addRepresentation({ scaleFactor: 2.0, dataURL: nativeImage.createFromPath(icon2xPath).toDataURL() });
      }
    }
    
    processingIcon = nativeImage.createFromPath(path.join(assetsPath, 'icon_blue-16.png'));
    if (!processingIcon.isEmpty()) {
      const icon2xPath = path.join(assetsPath, 'icon_blue-16@2x.png');
      if (fs.existsSync(icon2xPath)) {
        processingIcon.addRepresentation({ scaleFactor: 2.0, dataURL: nativeImage.createFromPath(icon2xPath).toDataURL() });
      }
    }
  } catch (e) {
    console.error('[Tray] Failed to load tray icons:', e);
  }
  
  // Fallback to system icons if custom icons fail to load
  if (!baseIcon || baseIcon.isEmpty()) {
    try { baseIcon = nativeImage.createFromNamedImage('NSStatusAvailable', [16, 18, 22]); } catch {}
  }
  if (!baseIcon || baseIcon.isEmpty()) {
    try { baseIcon = nativeImage.createFromNamedImage('NSApplicationIcon'); } catch {}
  }
  if (!baseIcon || baseIcon.isEmpty()) {
    baseIcon = nativeImage.createEmpty();
  }
  
  // Use base icon as fallback for colored icons if they fail to load
  if (!recordingIcon || recordingIcon.isEmpty()) recordingIcon = baseIcon;
  if (!processingIcon || processingIcon.isEmpty()) processingIcon = baseIcon;
  
  trayBaseIcon = baseIcon;
  trayRecordingIcon = recordingIcon;
  trayProcessingIcon = processingIcon;
  
  // ONLY set template image on the base white icon
  // Colored icons should NOT be template images (they need to show color!)
  try {
    baseIcon?.setTemplateImage(true);
  } catch (e) {
    console.error('[Tray] Failed to set template images:', e);
  }
  
  if (tray) {
    // Update existing tray
    tray.setImage(baseIcon);
  } else {
    // Create new tray
    tray = new Tray(baseIcon);
    tray.setToolTip('Memo');
  }
  
  updateMenuState();
  void refreshAudioInputDevices();
}

/**
 * Copy last transcript to clipboard
 */
function copyLastTranscript() {
  if (lastTranscript) {
    clipboard.writeText(lastTranscript);
  }
}

/**
 * Open main window
 */
function openMainWindow() {
  openMainWindowHandler?.();
}

function openSettings() {
  openMainWindow();
  mainWindow?.webContents.send('settings:open');
}

/**
 * Update tray menu state based on current application state
 */
export function updateMenuState() {
  if (!tray) return;
  
  // If menu is open, defer the update until it closes
  if (menuIsOpen) {
    pendingMenuUpdate = true;
    return;
  }
  
  const s = loadSettings();
  const quickToggle = (label: string, key: keyof DictationQuickSettings, enabled = true): Electron.MenuItemConstructorOptions => ({
    label,
    type: 'checkbox',
    checked: s[key],
    enabled,
    click: (item) => {
      void setDictationSetting(key, item.checked).catch(error => {
        dialog.showErrorBox('Could not change dictation setting', error instanceof Error ? error.message : String(error));
      });
    },
  });
  const groqCleanupEnabled = isGroqCleanupEnabled();
  
  // Lead with the active capture gesture while idle so the tray is immediately instructive.
  const statusText = isProcessing
    ? 'Processing dictation…'
    : isRecording
      ? 'Recording…'
      : s.handsFreeMode
        ? 'Speak to dictate'
        : `Hold ${recordingHotkeyLabel(persistentStore.get('hotkey'))} to dictate`;
  // Update tray icon based on state
  // Priority: Processing > Recording > Base
  try {
    if (isProcessing && trayProcessingIcon) {
      tray.setImage(trayProcessingIcon);
    } else if ((isRecording || (notchUnavailable && captureStatus?.state === 'capturing')) && trayRecordingIcon) {
      tray.setImage(trayRecordingIcon);
    } else if (trayBaseIcon) {
      tray.setImage(trayBaseIcon);
    }
  } catch (e) {
    console.error('[Tray] Failed to set icon:', e);
  }
  
  const selectedSystemMic = persistentStore.get('selectedSystemMicName') || null;
  const availableSystemMics = audioInputService.getDevices();
  const defaultSystemMic = audioInputService.getDefaultDevice();
  const lastMic = persistentStore.get('lastSystemMicDevice') as string | null | undefined;
  const lastRate = persistentStore.get('lastSystemMicSampleRate') as number | null | undefined;
  let currentInputSummary = defaultSystemMic
    ? `System Default — ${defaultSystemMic.name}`
    : 'System Default';
  if (selectedSystemMic && availableSystemMics.some((device) => device.name === selectedSystemMic)) {
    currentInputSummary = selectedSystemMic;
  } else if (selectedSystemMic) {
    currentInputSummary = `${selectedSystemMic} (unavailable)`;
  } else if (!defaultSystemMic && lastMic) {
    currentInputSummary = lastRate ? `${lastMic} @ ${lastRate} Hz` : lastMic;
  }

  const systemMicrophoneItems: Electron.MenuItemConstructorOptions[] = [
    {
      label: defaultSystemMic
        ? `System Default — ${defaultSystemMic.name}`
        : 'System Default',
      type: 'radio',
      checked: !selectedSystemMic,
      click: () => { void selectSystemInput(null); },
    },
    ...availableSystemMics.map((device): Electron.MenuItemConstructorOptions => ({
      label: device.name,
      type: 'radio',
      checked: selectedSystemMic === device.name,
      click: () => { void selectSystemInput(device.name); },
    })),
  ];
  if (availableSystemMics.length === 0) {
    systemMicrophoneItems.push({ label: 'Loading audio inputs…', enabled: false });
  }

  const contextMenu = Menu.buildFromTemplate([
    { label: statusText, enabled: false },
    { label: 'Open Memo', click: () => openMainWindow() },
    ...(captureStatus ? [{
      label: captureStatus.settings.enabled ? 'Turn Capture Off' : 'Turn Capture On…',
      enabled: captureStatus.state !== 'stopping',
      click: () => {
        void toggleCapture?.().catch(error => dialog.showErrorBox('Could not change Capture', String(error)));
      },
    }] : []),
    { label: 'Settings…', click: () => openSettings() },
    { type: 'separator' },
    {
      label: 'Options',
      submenu: [
        quickToggle('Hands free', 'handsFreeMode', !isRecording && !isProcessing && !changingHandsFreeMode),
        quickToggle('Send immediately', 'sendImmediately'),
        quickToggle('Say “Enter” to submit', 'sayEnterToPressEnter'),
        ...(process.platform === 'win32' ? [] : [quickToggle(
          groqCleanupEnabled ? 'Email formatting (experimental)' : 'Email formatting (requires Groq cleanup)',
          'experimentalEmailFormatting', groqCleanupEnabled,
        )]),
      ],
    },
    { type: 'separator' },
    { label: 'Copy Last Dictation', click: () => copyLastTranscript(), enabled: !!lastTranscript },
    {
      label: 'Microphone',
      submenu: [
        {
          label: `Current: ${currentInputSummary}`,
          enabled: false,
        },
        { type: 'separator' },
        ...systemMicrophoneItems,
        { type: 'separator' },
        {
          label: 'Refresh Audio Inputs',
          click: () => { void refreshAudioInputsFromMenu(); },
        },
      ]
    },
    { type: 'separator' },
    { label: 'Quit Memo', role: 'quit', accelerator: 'Command+Q' },
  ]);
  
  tray.setContextMenu(contextMenu);
  
  // Track menu open/close events to prevent rebuilding while open
  contextMenu.on('menu-will-show', () => {
    menuIsOpen = true;
  });
  
  contextMenu.on('menu-will-close', () => {
    menuIsOpen = false;
    // If there was a pending update, apply it now
    if (pendingMenuUpdate) {
      pendingMenuUpdate = false;
      // Small delay to ensure menu is fully closed before rebuilding
      setTimeout(() => {
        updateMenuState();
      }, 50);
    }
  });
}

/**
 * Update recording state
 */
export function setRecordingState(recording: boolean) {
  isRecording = recording;
  updateMenuState();
}

/**
 * Update processing state
 */
export function setProcessingState(processing: boolean) {
  isProcessing = processing;
  updateMenuState();
}

/**
 * Get tray instance
 */
export function getTray(): Tray | null {
  return tray;
}
