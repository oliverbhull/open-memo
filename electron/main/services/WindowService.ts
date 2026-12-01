import { app, BrowserWindow, screen } from 'electron';
import type { Display } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { overlayBounds } from './overlayPosition';
import { hideOverlayGlass, showOverlayGlass } from './OverlayGlassService';
import { store } from './SettingsService';

let overlayWindow: BrowserWindow | null = null;
let externalOverlay = false;
let overlayRecordingState = false; // Track last recording state to prevent unnecessary updates

/**
 * BrowserWindow size must stay above ~162px width on macOS external displays or
 * Chromium composites an opaque white backing (Electron #44884 / #38630). The
 * visible waveform stays smaller; extra area is fully transparent padding.
 */
const OVERLAY_WINDOW_WIDTH = 200;
const OVERLAY_WINDOW_HEIGHT = 32;
const OVERLAY_MARGIN = 5;
const OVERLAY_PILL_WIDTH = 80;
const OVERLAY_PILL_HEIGHT = 27;

function getActiveDisplay(): Display {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

function getOverlayBounds(width: number, height: number, display = getActiveDisplay()) {
  return overlayBounds(width, height, display.bounds, display.workArea, OVERLAY_MARGIN);
}

function destroyOverlay() {
  const previousOverlay = overlayWindow;
  overlayWindow = null;
  hideOverlayGlass();
  if (previousOverlay && !previousOverlay.isDestroyed()) {
    // Use destroy() so the new window can be created immediately on the
    // current display without inheriting the previous display's transparency
    // context (macOS does not reliably re-evaluate transparency on move).
    previousOverlay.destroy();
  }
}

/**
 * Create overlay window for recording indicator
 */
function createOverlayWindow() {
  const activeDisplay = getActiveDisplay();

  console.log('[Overlay] Display info:', {
    displayId: activeDisplay.id,
    screenWidth: activeDisplay.bounds.width,
    workArea: activeDisplay.workArea,
  });

  const overlayWidth = OVERLAY_WINDOW_WIDTH;
  const overlayHeight = OVERLAY_WINDOW_HEIGHT;

  // Position at bottom center
  const { x, y } = getOverlayBounds(overlayWidth, overlayHeight, activeDisplay);

  console.log('[Overlay] Position calculated:', { x, y, margin: OVERLAY_MARGIN });

  const newOverlayWindow = new BrowserWindow({
    width: overlayWidth,
    height: overlayHeight,
    x: x,
    y: y,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    hasShadow: false,
    roundedCorners: false,
    focusable: false, // Prevent window from becoming active
    show: false, // Create hidden, we'll show it inactive later
    backgroundColor: '#00000000', // Transparent - will be styled by HTML
    webPreferences: {
      preload: app.isPackaged
        ? path.join(app.getAppPath(), 'dist', 'overlay-preload.cjs')
        : path.join(process.cwd(), 'dist', 'overlay-preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  
  overlayWindow = newOverlayWindow;
  newOverlayWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  newOverlayWindow.setBackgroundColor('#00000000');
  newOverlayWindow.setHasShadow(false);
  
  // Add error handler to log if HTML fails to load
  newOverlayWindow.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL) => {
    console.error('[Overlay] Failed to load HTML:', errorCode, errorDescription, validatedURL);
  });

  // Load the overlay HTML - try multiple paths like main window
  const baseAppPath = app.getAppPath ? app.getAppPath() : process.cwd();
  const overlayHtmlDev = path.join(baseAppPath, 'electron', 'renderer', 'overlay.html');
  const overlayHtmlPaths = [
    overlayHtmlDev,
    path.join(process.resourcesPath || '', 'app.asar', 'electron', 'renderer', 'overlay.html'),
    path.join(process.resourcesPath || '', 'electron', 'renderer', 'overlay.html'),
  ];
  
  const overlayHtmlPath = overlayHtmlPaths.find(p => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  }) || overlayHtmlDev;
  
  console.log('[Overlay] Loading overlay HTML from:', overlayHtmlPath);
  const overlayUrl = pathToFileURL(overlayHtmlPath).toString();
  newOverlayWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl !== overlayUrl) event.preventDefault();
  });
  // Explicitly prevent window from getting focus or becoming active
  newOverlayWindow.setFocusable(false);
  // Keep Memo's foreground app identity when recreating the recording overlay.
  // Electron's default process transformation briefly removes the entire app
  // from the Dock, even though only this non-activating window needs all Spaces.
  newOverlayWindow.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  
  newOverlayWindow.setIgnoreMouseEvents(true);
  
  // Ensure window never becomes active
  newOverlayWindow.on('focus', () => {
    newOverlayWindow.blur();
  });

  newOverlayWindow.on('closed', () => {
    if (overlayWindow !== newOverlayWindow) return;
    overlayWindow = null;
    hideOverlayGlass();
  });

  void newOverlayWindow.loadFile(overlayHtmlPath).then(() => {
    // A short recording may have ended, or a new one may have started during loading.
    if (overlayWindow !== newOverlayWindow || newOverlayWindow.isDestroyed()) return;

    // Keep the bars above the separate native glass panel.
    newOverlayWindow.setAlwaysOnTop(true, 'screen-saver');
    const windowBounds = newOverlayWindow.getBounds();
    const nativeGlass = showOverlayGlass({
      x: windowBounds.x + (windowBounds.width - OVERLAY_PILL_WIDTH) / 2,
      y: windowBounds.y + (windowBounds.height - OVERLAY_PILL_HEIGHT) / 2,
      width: OVERLAY_PILL_WIDTH,
      height: OVERLAY_PILL_HEIGHT,
    });
    newOverlayWindow.webContents.send('memo:status', {
      isRecording: true,
      primaryColor: store.get('overlayAccentColor') ?? undefined,
      nativeGlass,
    });
    newOverlayWindow.showInactive();
  }).catch(error => {
    if (overlayWindow !== newOverlayWindow) return;
    console.error('[Overlay] Failed to show recording overlay:', error);
    destroyOverlay();
  });
}

/**
 * Update overlay window visibility based on recording state
 */
export function updateOverlayVisibility(isRecording: boolean) {
  // Only update if recording state actually changed
  if (overlayRecordingState === isRecording) {
    return; // No change, skip update
  }
  overlayRecordingState = isRecording;
  
  if (isRecording && !externalOverlay) {
    // Always recreate fresh on the active display so transparency works
    // correctly on whichever monitor the user is currently looking at.
    destroyOverlay();
    createOverlayWindow();
  } else {
    destroyOverlay();
  }
}

/**
 * Send audio levels to overlay window
 */
export function sendAudioLevels(levels: number[]) {
  if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.webContents && !overlayWindow.webContents.isDestroyed()) {
    try {
      overlayWindow.webContents.send('memo:audioLevels', levels);
    } catch (e) {
      // Silently ignore errors
    }
  }
}

/** Exact center of the existing floating recording pill. */
export function recordingOverlayAnchor(): { x: number; y: number } {
  const bounds = overlayWindow?.getBounds() ?? getOverlayBounds(OVERLAY_WINDOW_WIDTH, OVERLAY_WINDOW_HEIGHT);
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}
export function setExternalOverlay(active: boolean): void {
  externalOverlay = active; destroyOverlay();
  if (!active && overlayRecordingState) createOverlayWindow();
}
