import { attachCaptureFeed } from './CaptureFeed';
import { execFile } from 'node:child_process';
import { setNotchUnavailable } from './TrayService';
import { app, BrowserWindow, screen } from 'electron';
import path from 'node:path';

let notch: BrowserWindow | undefined;

let refreshFeed: ReturnType<typeof attachCaptureFeed> | undefined;
export function isCaptureFeedVisible() {
  return refreshFeed?.isVisible() ?? false;
}
export function updateLiveFeed(entries: import('../../shared/capture').CaptureEntry[]) {
  refreshFeed?.(entries);
}
let revision = 0;

// Use the same 58pt wings as Capture, measured from the actual AppKit cutout.
function position(camera?: { left: number; right: number; height: number }) {
  const display = screen.getAllDisplays().find(d => d.internal) ?? screen.getPrimaryDisplay();
  const { bounds, workArea } = display;
  if (display.internal && camera && camera.left > 0 && camera.right > 0 &&
      camera.left + camera.right < bounds.width && camera.height > 0 && camera.height < 100) {
    return {
      x: Math.round(bounds.x + camera.left - 58),
      y: bounds.y,
      width: Math.round(bounds.width - camera.left - camera.right + 116),
      height: Math.round(camera.height),
    };
  }
  return {
    x: Math.round(bounds.x + bounds.width / 2 - 58), y: bounds.y,
    width: 116, height: workArea.y - bounds.y || 24,
  };
}

function reposition() {
  const win = notch;
  if (!win) return;
  const current = ++revision;
  const root = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), '.build');
  execFile(path.join(root, 'dictation', 'memo-dictation'), ['--notch-geometry'],
    { timeout: 1500, encoding: 'utf8' }, (error, output) => {
      if (current !== revision || win !== notch || win.isDestroyed()) return;
      let camera;
      try { if (!error) camera = JSON.parse(output); } catch { /* Standard menu bar */ }
      const frame = position(camera);
      win.setBounds(frame);
      // A failed probe can put a standard menu-bar meter behind the camera.
      // An explicit null means AppKit confirmed there is no cutout.
      setNotchUnavailable(camera !== null && frame.width === 116);
      if (!win.webContents.isLoading() && !win.isVisible()) {
        win.showInactive();
      }
    });
}

export function setCaptureNotch(active: boolean, search?: Parameters<typeof attachCaptureFeed>[1], onVisibility?: (visible: boolean) => void) {
  if (process.platform !== 'darwin') return;
  if (!active) {
    const previous = notch;
    notch = undefined;
    refreshFeed = undefined;
    previous?.destroy();
    setNotchUnavailable(false);
    return;
  }
  if (notch) { refreshFeed?.(); return; }
  const root = app.getAppPath();
  const win = new BrowserWindow({
    ...position(), frame: false, transparent: true, backgroundColor: '#00000000',
    show: false, focusable: false, movable: false, resizable: false, skipTaskbar: true,
    hasShadow: false, roundedCorners: false, enableLargerThanScreen: true,
    webPreferences: {
      preload: path.join(root, 'electron/preload/capture-notch.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  notch = win;
  if (search) refreshFeed = attachCaptureFeed(win, search, onVisibility);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true);
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  screen.on('display-added', reposition);
  screen.on('display-removed', reposition);
  screen.on('display-metrics-changed', reposition);
  win.once('closed', () => {
    if (notch === win) {
      notch = undefined;
      setNotchUnavailable(true);
    }
    screen.removeListener('display-added', reposition);
    screen.removeListener('display-removed', reposition);
    screen.removeListener('display-metrics-changed', reposition);
  });
  win.webContents.once('render-process-gone', () => { if (!win.isDestroyed()) win.destroy(); });
  win.loadFile(path.join(root, 'electron/renderer/capture-notch.html')).then(reposition).catch(() => {
    if (!win.isDestroyed()) win.destroy();
  });
}

export function updateCaptureNotch(mic: number, system: number) {
  if (notch && !notch.webContents.isDestroyed()) {
    notch.webContents.send('capture:levels', mic, system);
  }
}
