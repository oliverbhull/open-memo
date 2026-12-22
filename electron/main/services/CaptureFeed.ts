import { app, BrowserWindow, screen, type Rectangle, type Point } from 'electron';
import path from 'node:path';
import type { CaptureEntry } from '../../shared/capture';
import { store } from './SettingsService';

type Search = (query: string, offset: number) => CaptureEntry[];

function inside({ x, y }: Point, rect: Rectangle) {
  return x >= rect.x - 1 && x <= rect.x + rect.width + 1 &&
    y >= rect.y - 1 && y <= rect.y + rect.height + 1;
}

// The compact window stays click-through, including over the hardware camera.
// Only the expanded history receives mouse events. Hover never activates Memo.
export function attachCaptureFeed(notch: BrowserWindow, search: Search, onVisibility?: (visible: boolean) => void) {
  const root = app.getAppPath();
  let height = store.get('captureHistoryHeight') || 190;
  function bounds() {
    const compact = notch.getBounds();
    const { bounds: display, workArea } = screen.getDisplayMatching(compact);
    const width = Math.min(330, workArea.width - 24);
    return {
      x: Math.round(display.x + (display.width - width) / 2), y: display.y, width,
      height: Math.min(height + compact.height, workArea.y + workArea.height - display.y - 12),
    };
  }
  const panel = new BrowserWindow({
    ...bounds(), type: 'panel', frame: false, transparent: true, show: false,
    backgroundColor: '#00000000', movable: false, resizable: false, skipTaskbar: true,
    hasShadow: false, roundedCorners: false, enableLargerThanScreen: true,
    webPreferences: {
      preload: path.join(root, 'electron/preload/capture-feed.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  panel.setAlwaysOnTop(true, 'status', 1);
  panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  const contents = panel.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  let live: CaptureEntry[] = [];
  let ready = false;
  let visible = false;
  let interacting = false;
  let searching = false;
  let dismissed = false;
  let outsideSince = 0;
  let hide: NodeJS.Timeout | undefined;

  function reveal(open: boolean) {
    if (open === visible || panel.isDestroyed()) return;
    visible = open;
    onVisibility?.(open);
    clearTimeout(hide);
    outsideSince = 0;
    const frame = bounds();
    const compact = notch.getBounds();
    if (open) {
      panel.setBounds(frame);
      panel.showInactive();
    } else {
      interacting = searching = false;
      hide = setTimeout(() => { if (!visible && !panel.isDestroyed()) panel.hide(); }, 225);
    }
    contents.send('feed:reveal', {
      visible, compact: { x: compact.x - frame.x, width: compact.width, height: compact.height },
    });
    if (open) contents.send('feed:live', live);
  }

  // Scope all history access to the dedicated local feed renderer.
  contents.ipc.handle('feed:search', (event, query: string, offset: number) => {
    if (!visible || event.senderFrame !== contents.mainFrame) return [];
    return search(query, offset);
  });
  contents.ipc.on('feed:focus', () => { if (visible) panel.focus(); });
  contents.ipc.on('feed:interacting', (_, value) => { interacting = visible && value === true; });
  contents.ipc.on('feed:searching', (_, value) => {
    if (!visible) return;
    searching = value === true;
    onVisibility?.(!searching);
  });
  contents.ipc.on('feed:close', () => { dismissed = true; reveal(false); });
  contents.ipc.on('feed:resize', (_, next, finished) => {
    if (!visible || !Number.isFinite(next)) return;
    height = Math.max(190, Math.round(next));
    const frame = bounds();
    height = Math.max(190, frame.height - notch.getBounds().height);
    panel.setBounds(frame);
    if (finished) store.set('captureHistoryHeight', height);
  });
  panel.on('blur', () => { interacting = false; });
  const poll = setInterval(() => {
    if (!ready || notch.isDestroyed() || !notch.isVisible() || panel.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    const overNotch = inside(cursor, notch.getBounds());
    if (!overNotch) dismissed = false;
    if (overNotch && !dismissed) reveal(true);
    if (!visible || overNotch || inside(cursor, panel.getBounds()) || interacting || searching) {
      outsideSince = 0;
    } else {
      outsideSince ||= Date.now();
      if (Date.now() - outsideSince >= 450) reveal(false);
    }
  }, 40);
  panel.once('closed', () => {
    clearInterval(poll);
    clearTimeout(hide);
    if (visible) onVisibility?.(false);
  });
  notch.once('closed', () => { if (!panel.isDestroyed()) panel.destroy(); });
  notch.on('move', () => { if (visible) reveal(false); });
  void panel.loadFile(path.join(root, 'electron/renderer/capture-feed.html')).then(() => {
    ready = true;
  }).catch(() => { if (!panel.isDestroyed()) panel.destroy(); });
  function refresh(entries?: CaptureEntry[]) {
    if (entries) live = entries;
    if (!visible || contents.isDestroyed()) return;
    if (entries) contents.send('feed:live', entries);
    else contents.send('feed:changed');
  }
  return Object.assign(refresh, { isVisible: () => visible && !searching && !panel.isDestroyed() });
}
