import { isCaptureFeedVisible, setCaptureNotch, updateCaptureNotch, updateLiveFeed } from './services/CaptureNotch';
import { captureForegroundApplicationContext } from './services/BrowserContextService';
import path from 'node:path';
import { app, dialog, ipcMain, type BrowserWindow } from 'electron';
import type { MemoSttService } from './services/MemoSttService';
import type { CaptureSettings, CaptureStatus } from '../shared/capture';
import { CaptureService } from './services/CaptureService';
import { setCaptureTray } from './services/TrayService';

export function setupCapture(getWindow: () => BrowserWindow | null, getRecorder: () => MemoSttService | null) {
  let previewWindow: BrowserWindow | null = null;
  function previewVisible() {
    return (previewWindow && previewWindow === getWindow() &&
      !previewWindow.isDestroyed() && previewWindow.isVisible() && !previewWindow.isMinimized());
  }

  function syncPreviews(feedOpen = isCaptureFeedVisible()) {
    if (closing || service.status().state !== 'capturing') return;
    getRecorder()?.setCapturePreviews(feedOpen || !!previewVisible());
  }
  function recorder() {
    const current = getRecorder();
    if (!current) throw new Error('Complete dictation setup before enabling Capture.');
    return current;
  }
  const service = new CaptureService(
    async (settings, receive, signal) => {
      let pending = Promise.resolve();
      const stop = await recorder().openCapture(settings, event => {
        if (event.type === 'levels') {
          if (!signal.aborted && !closing) updateCaptureNotch(event.mic, event.system);
          return;
        }
        if (event.type === 'preview') {
          pending = pending.then(() => { if (!signal.aborted && (isCaptureFeedVisible() || previewVisible())) receive(event); });
          return;
        }
        if (event.type !== 'utterance') return receive(event);
        const snapshot = captureForegroundApplicationContext().catch(() => undefined);
        pending = pending.then(async () => {
          const context = await snapshot;
          if (context && context.appName === event.app) event.title = context.windowTitle || '';
          receive(event);
        });
      }, signal);
      return async () => { await stop(); await pending; };
    },
    changed,
    pcm => recorder().transcribeCapture(pcm),
    entries => {
      if (closing) return;
      updateLiveFeed(entries);
      const window = getWindow();
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('capture:live-changed', entries);
      }
    },
  );
  let closing = false;
  let confirming = false;

  let lastState: CaptureStatus['state'] | undefined;
  function changed(status: CaptureStatus) {
    if (closing) return;
    setCaptureNotch(status.state === 'capturing', (query, offset) => service.search(query, offset), syncPreviews);
    if (lastState !== status.state) syncPreviews();
    lastState = status.state;
    setCaptureTray(status, () => configure({ enabled: !service.status().settings.enabled }));
    const window = getWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('capture:changed', status);
    }
  }

  async function configure(patch: Partial<CaptureSettings>) {
    if (closing || confirming) throw new Error('Capture is busy.');
    const current = service.status().settings;
    const next = { ...current, ...patch };
    if (next.enabled && (!current.enabled || (next.mic && !current.mic) ||
        (next.system && !current.system) || (next.saveAudio && !current.saveAudio))) {
      confirming = true;
      try {
        const sources = [next.mic && 'your dictation microphone', next.system && 'system audio'].filter(Boolean).join(' and ');
        const { response } = await dialog.showMessageBox({
          type: 'question', message: 'Allow background capture?',
          detail: `Memo will transcribe ${sources} while open, including after relaunch. It saves transcripts, app names and available window titles${next.saveAudio ? ', plus speech audio' : ''} locally. Get permission from everyone involved. Turn Capture off from the menu bar at any time.`,
          buttons: ['Cancel', 'Allow Capture'], defaultId: 0, cancelId: 0,
        });
        if (response !== 1 || closing) return service.status();
      } finally {
        confirming = false;
      }
    }
    return service.configure(patch);
  }

  function handle(channel: string, action: (...args: any[]) => unknown) {
    ipcMain.handle('capture:' + channel, (event, ...args) => {
      const window = getWindow();
      if (closing || !window || window.isDestroyed() || event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame) throw new Error('Capture unavailable.');
      return action(...args);
    });
  }
  handle('preview-visible', visible => {
    previewWindow = visible === true ? getWindow() : null;
    syncPreviews();
  });
  handle('mcp', () => {
    const base = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), '.build');
    return {
      command: path.join(base, 'conomo/device-runtime/bin/python3.12'),
      args: ['-IB', path.join(app.isPackaged ? base : path.join(app.getAppPath(), 'runtimes'), 'mcp/open_memo.py')],
    };
  });
  handle('live', () => service.live());
  handle('status', () => service.status());
  handle('configure', configure);
  handle('search', (query, offset) => service.search(query, offset));
  handle('delete', id => service.delete(id));
  handle('audio', id => service.audio(id));
  changed(service.status());
  return {
    resetPreviewWindow: () => {
      previewWindow = null;
      syncPreviews();
    },
    restart: (restart: () => Promise<void>) => service.withRecorderRestart(restart),
    start: () => closing ? Promise.resolve() : service.start(),
    shutdown: () => {
      closing = true;
      setCaptureNotch(false);
      return service.shutdown();
    },
  };
}
