const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { buildSync } = require('esbuild');

test('hover opens without focus, follows updates, resizes and closes after pointer exit', async () => {
  let point = { x: 755, y: 5 };
  let panel, tick, now = 1000;
  const sent = [];
  const screen = {
    getCursorScreenPoint: () => point,
    getDisplayMatching: () => ({ bounds: { x: 0, y: 0, width: 1512 },
      workArea: { y: 32, width: 1512, height: 900 } }),
  };
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      panel = this;
      const ipc = new EventEmitter();
      ipc.handle = (name, fn) => { ipc[name] = fn; };
      this.webContents = Object.assign(new EventEmitter(), {
        ipc, mainFrame: {}, setWindowOpenHandler() {}, isDestroyed: () => false,
        send: (...args) => sent.push(args),
      });
    }
    setBounds(frame) { this.frame = frame; }
    getBounds() { return this.frame; }
    showInactive() { this.shown = true; }
    focus() { this.focused = true; }
    hide() { this.shown = false; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    async loadFile() {}
    isDestroyed() { return false; }
    destroy() { this.emit('closed'); }
  }
  const js = buildSync({ entryPoints: ['electron/main/services/CaptureFeed.ts'], bundle: true,
    platform: 'node', format: 'cjs', external: ['electron', './SettingsService'], write: false }).outputFiles[0].text;
  const mod = {};
  const mocks = {
    electron: { app: { getAppPath: () => '/fixture' }, BrowserWindow, screen },
    './SettingsService': { store: { get() {}, set() {} } },
  };
  new Function('module','require','setInterval','Date',js)(mod, id => mocks[id] || require(id),
    fn => { tick = fn; }, { now: () => now });
  const notch = Object.assign(new EventEmitter(), {
    getBounds: () => ({ x: 605, y: 0, width: 301, height: 32 }),
    isVisible: () => true, isDestroyed: () => false,
  });
  const demand = [];
  const refresh = mod.exports.attachCaptureFeed(notch, () => [{ text: 'synthetic' }], open => demand.push(open));
  await Promise.resolve();
  tick();
  assert.equal(refresh.isVisible(), true);
  assert.equal(panel.shown, true);
  assert.ok(!panel.focused);
  assert.deepEqual(panel.frame, { x: 591, y: 0, width: 330, height: 222 });
  const { ipc, mainFrame } = panel.webContents;
  assert.deepEqual(ipc['feed:search']({ senderFrame: {} }, '', 0), []);
  assert.equal(ipc['feed:search']({ senderFrame: mainFrame }, '', 0)[0].text, 'synthetic');
  point = { x: 600, y: 200 };
  tick(); now += 600; tick();
  refresh();
  assert.equal(sent.at(-1)[0], 'feed:changed');
  ipc.emit('feed:searching', {}, true);
  assert.equal(refresh.isVisible(), false);
  ipc.emit('feed:searching', {}, false);
  assert.equal(refresh.isVisible(), true);
  ipc.emit('feed:resize', {}, 300, true);
  assert.equal(panel.frame.height, 332);
  point = { x: 550, y: 400 };
  tick(); now += 449; tick();
  assert.equal(sent.at(-1)[0], 'feed:changed');
  now += 1; tick();
  assert.equal(sent.at(-1)[1].visible, false);
  assert.equal(refresh.isVisible(), false);
  assert.deepEqual(ipc['feed:search']({ senderFrame: mainFrame }, '', 0), []);
  notch.emit('closed');
  assert.deepEqual(demand, [true, false, true, false]);
});
