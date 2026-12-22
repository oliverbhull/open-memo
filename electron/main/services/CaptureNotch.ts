import { setNotchUnavailable } from './TrayService';
import { app, BrowserWindow, screen } from 'electron';
import path from 'node:path';

let notch: BrowserWindow | undefined;

function position() {
  const display = screen.getAllDisplays().find(d => d.internal) ?? screen.getPrimaryDisplay();
  const { bounds, workArea } = display;
  // Electron doesn't expose the physical camera cutout. Reserve its center
  // on tall built-in displays and use a compact pill elsewhere.
  const camera = display.internal && (workArea.y - bounds.y >= 30 || bounds.width / bounds.height < 1.58);
  const width = camera ? 360 : 180;
  return {
    x: Math.round(bounds.x + (bounds.width - width) / 2),
    y: camera ? bounds.y : workArea.y + 4,
    width,
    height: camera ? 32 : 24,
  };
}

function reposition() {
  notch?.setBounds(position());
}

export function setCaptureNotch(active: boolean) {
  if (process.platform !== 'darwin') return;
  if (!active) {
    const previous = notch;
    notch = undefined;
    previous?.destroy();
    setNotchUnavailable(false);
    return;
  }
  if (notch) return;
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
  win.once('ready-to-show', () => {
    if (notch !== win) return;
    win.showInactive();
    setNotchUnavailable(false);
  });
  win.loadFile(path.join(root, 'electron/renderer/capture-notch.html')).catch(() => {
    if (!win.isDestroyed()) win.destroy();
  });
}

export function updateCaptureNotch(mic: number, system: number) {
  if (notch && !notch.webContents.isDestroyed()) {
    notch.webContents.send('capture:levels', mic, system);
  }
}
