const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const vm = require('node:vm');
const { buildSync, transformSync } = require('esbuild');

const source = buildSync({ entryPoints: ['electron/main/services/ApplicationLauncherService.ts'], bundle: true,
  platform: 'node', format: 'cjs', write: false }).outputFiles[0].text;
const loaded = new Module(__filename, module);
loaded._compile(source, __filename);
const { ApplicationLauncherService } = loaded.exports;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-app-shortcut-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const system = path.join(root, 'Applications');
  const personal = path.join(root, 'User Applications');
  const builtIn = path.join(root, 'System Applications');
  for (const folder of [system, personal, builtIn]) fs.mkdirSync(folder);
  const launches = [];
  const launcher = new ApplicationLauncherService([system, personal, builtIn, path.join(root, 'missing')], async app => { launches.push(app); });
  const add = (folder, name) => {
    const bundle = path.join(folder, name + '.app');
    fs.mkdirSync(path.join(bundle, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'Contents/Info.plist'), '<plist><dict/></plist>');
    return bundle;
  };
  return { root, system, personal, builtIn, launcher, launches, add };
}

test('picker lists system, personal, nested and linked apps without bundled helpers or hidden copies', async t => {
  const f = fixture(t);
  const chatgpt = f.add(f.system, 'ChatGPT');
  f.add(f.personal, 'My App');
  f.add(f.builtIn, 'Notes');
  f.add(path.join(f.system, 'Utilities'), 'Utility');
  f.add(path.join(chatgpt, 'Contents/Frameworks'), 'Hidden Helper');
  f.add(path.join(f.system, '.update-backup'), 'Backup');
  const backup = f.add(f.personal, 'Renamed');
  fs.renameSync(backup, backup + '.previous');
  f.add(path.join(backup + '.previous', 'Contents/Frameworks'), 'Backup Helper');
  fs.mkdirSync(path.join(f.system, 'Invalid.app'));
  fs.writeFileSync(path.join(f.system, 'README'), 'not an app');
  const safari = f.add(path.join(f.root, 'External'), 'Safari');
  fs.symlinkSync(safari, path.join(f.system, 'Safari.app'));
  fs.symlinkSync(chatgpt, path.join(f.personal, 'ChatGPT.app'));
  fs.symlinkSync(f.system, path.join(f.system, 'Cycle'));
  const apps = await f.launcher.list();
  assert.deepEqual(apps.map(app => app.name), ['ChatGPT', 'My App', 'Notes', 'Safari', 'Utility']);
  assert.equal(apps.find(app => app.name === 'ChatGPT').path, chatgpt);
});

test('a fresh scan detects installed and removed apps and retains distinct duplicate names', async t => {
  const f = fixture(t);
  const one = f.add(f.system, 'Editor');
  const two = f.add(f.personal, 'Editor');
  assert.deepEqual((await f.launcher.list()).map(app => app.path).sort(), [one, two].sort());
  fs.rmSync(one, { recursive: true });
  const three = f.add(f.builtIn, 'New App');
  assert.deepEqual((await f.launcher.list()).map(app => app.path).sort(), [two, three].sort());
});

test('only apps discovered in the application folders can launch; removed selections fail cleanly', async t => {
  const f = fixture(t);
  const target = f.add(f.system, 'App With Spaces');
  await f.launcher.open(target);
  assert.deepEqual(f.launches, [target]);
  await assert.rejects(f.launcher.open('/bin/sh'), /no longer available/);
  fs.rmSync(target, { recursive: true });
  await assert.rejects(f.launcher.open(target), /no longer available/);
  assert.deepEqual(f.launches, [target]);
});

function controller(f, options = {}) {
  const values = { shortcutAppPath: options.selected ?? null, glassVoiceEnabled: options.legacy ?? false, voiceAssistantId: 'glass' };
  const events = [];
  const context = {
    GLASS_VOICE_TARGET: 'glass-voice',
    selectVoiceAssistant: async id => {
      events.push(`voice:${id}`);
      values.glassVoiceEnabled = true; values.voiceAssistantId = id; values.shortcutAppPath = null;
    },
    process: { platform: 'darwin' },
    applicationLauncher: f.launcher,
    voiceAssistantRegistry: { resolve: () => ({ name: 'Glass' }) },
    store: { get: key => values[key], set: (key, value) => { events.push(`save:${key}`); values[key] = value; } },
    voiceAssistantService: { recover: async () => events.push('recover'), cancel: async () => { events.push('cancel'); if (options.cancelFails) throw Error('microphone busy'); } },
    memoSttService: { restart: async () => { events.push('restart'); if (options.restartFails) { options.restartFails = false; throw Error('restart failed'); } } },
    changingVoiceAssistant: false, openingShortcutApp: false, isRecording: false, isDictationProcessing: false,
    capturingRecordingHotkey: false, changingRecordingHotkey: false, isQuitting: false,
    logger: { error() {} },
  };
  const main = fs.readFileSync('electron/main/index.ts', 'utf8');
  const begin = main.indexOf('async function appShortcutStatus(');
  const end = main.indexOf("ipcMain.handle('app-shortcut:get'", begin);
  vm.runInNewContext(transformSync(main.slice(begin, end), { loader: 'ts', format: 'cjs' }).code, context);
  return { context, values, events, select: app => context.selectShortcutApplication(app), open: () => context.openShortcutApplication(), status: () => context.appShortcutStatus() };
}

test('selecting an app saves it without opening it; the native shortcut opens only the saved target', async t => {
  const f = fixture(t);
  const target = f.add(f.personal, 'ChatGPT');
  const h = controller(f);
  const state = await h.select(target);
  assert.equal(state.selectedPath, target);
  assert.equal(state.applications.length, 1);
  assert.deepEqual(f.launches, []);
  assert.deepEqual(h.events, ['recover', 'cancel', 'save:shortcutAppPath', 'save:glassVoiceEnabled', 'restart']);
  await h.open();
  assert.deepEqual(f.launches, [target]);
  await h.select(null);
  await h.open();
  assert.equal(h.values.shortcutAppPath, null);
  assert.equal(f.launches.length, 1);
});

test('old Glass voice is visible until a selection safely ends it; selecting Off disables it too', async t => {
  const f = fixture(t);
  const target = f.add(f.system, 'Glass');
  const h = controller(f, { legacy: true });
  assert.equal((await h.status()).legacyVoiceName, 'Glass');
  await h.select(target);
  assert.equal((await h.status()).legacyVoiceName, undefined);
  assert.equal(h.values.glassVoiceEnabled, false);
  assert.ok(h.events.indexOf('cancel') < h.events.indexOf('save:shortcutAppPath'));
  const other = controller(f, { legacy: true });
  await other.select(null);
  assert.equal(other.values.glassVoiceEnabled, false);
});

test('failed app selection or recorder restart preserves previous configuration', async t => {
  const f = fixture(t);
  const previous = f.add(f.system, 'Previous');
  const next = f.add(f.personal, 'Next');
  const h = controller(f, { selected: previous, restartFails: true });
  await assert.rejects(h.select(next), /restart failed/);
  assert.equal(h.values.shortcutAppPath, previous);
  assert.equal(h.context.changingVoiceAssistant, false);
  await assert.rejects(h.select(''), /no longer available/);
  await assert.rejects(h.select({}), /Choose an app/);
  assert.equal(h.values.shortcutAppPath, previous);
  const busy = controller(f, { legacy: true, cancelFails: true });
  await assert.rejects(busy.select(next), /microphone busy/);
  assert.equal(busy.values.glassVoiceEnabled, true);
  assert.equal(busy.values.shortcutAppPath, null);
});

test('dictation, shortcut editing, launching and shutdown prevent conflicting actions', async t => {
  const f = fixture(t);
  const target = f.add(f.system, 'App');
  const h = controller(f, { selected: target });
  for (const flag of ['isRecording', 'isDictationProcessing', 'capturingRecordingHotkey', 'changingRecordingHotkey', 'changingVoiceAssistant', 'openingShortcutApp']) {
    h.context[flag] = true;
    await assert.rejects(h.select(null), /Finish the current/);
    h.context[flag] = false;
  }
  h.context.isQuitting = true;
  await h.open();
  assert.deepEqual(f.launches, []);
});

test('Glass voice is selectable again after using a launcher app', async t => {
  const f = fixture(t);
  const target = f.add(f.system, 'ChatGPT');
  const h = controller(f, { selected: target });
  const state = await h.select('glass-voice');
  assert.deepEqual(h.events, ['voice:glass']);
  assert.equal(state.selectedPath, null);
  assert.equal(state.voiceAssistantId, 'glass');
  assert.equal(state.legacyVoiceName, 'Glass');
});
