// Local voice connections require Unix sockets and POSIX ownership/permissions.
const test = process.platform === 'win32' ? require('node:test').skip : require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const Module = require('node:module');
const vm = require('node:vm');
const { buildSync, transformSync } = require('esbuild');

function load(file) {
  const compiled = buildSync({ entryPoints: [file], bundle: true, platform: 'node', format: 'cjs', write: false });
  const loaded = new Module(__filename, module);
  loaded._compile(compiled.outputFiles[0].text, __filename);
  return loaded.exports;
}
const { VoiceAssistantRegistry } = load('electron/main/services/VoiceAssistantRegistry.ts');
const { VoiceAssistantService } = load('electron/main/services/VoiceAssistantService.ts');

async function fixture(t) {
  const root = fs.mkdtempSync('/tmp/om-voice-');
  fs.chmodSync(root, 0o700);
  const events = [], services = [], servers = [];
  const glass = { id: 'glass', name: 'Glass', directory: path.join(root, 'glass') };
  const registry = new VoiceAssistantRegistry(root, glass);
  async function bridge(id, name, respond = () => ({})) {
    const directory = path.join(root, id);
    fs.mkdirSync(directory, { mode: 0o700 });
    const token = crypto.randomBytes(32).toString('hex');
    const requests = [];
    const server = net.createServer(socket => {
      let body = '';
      socket.on('error', () => {});
      socket.on('data', async chunk => {
        body += chunk;
        if (!body.includes('\n')) return;
        const request = JSON.parse(body.split('\n')[0]);
        body = '';
        assert.equal(request.token, token);
        events.push(`${id}:${request.op}`);
        requests.push(request);
        socket.end(JSON.stringify({ ok: true, ready: true, accepted: true, active: true, microphone: false, ...await respond(request) }) + '\n');
      });
    });
    await new Promise(resolve => server.listen(path.join(directory, 'bridge.sock'), resolve));
    servers.push(server);
    fs.chmodSync(path.join(directory, 'bridge.sock'), 0o600);
    const file = path.join(directory, 'bridge.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, protocol: 'memo-voice-v1', name, pid: process.pid, token, socket: path.join(directory, 'bridge.sock') }), { mode: 0o600 });
    return { id, name, directory, file, requests };
  }
  function service(id) {
    const value = new VoiceAssistantService(
      async paused => events.push(`${id}:mic:${paused}`),
      active => events.push(`${id}:overlay:${active}`),
      message => events.push(`${id}:error:${message}`),
      path.join(root, 'session.json'), registry.resolve(id),
      async () => ({ appName: 'Safari', bundleId: 'com.apple.Safari', windowTitle: 'Original page', documentUrl: 'https://example.org/original' }),
    );
    services.push(value);
    return value;
  }
  t.after(async () => {
    for (const value of services) {
      clearInterval(value.timer);
      await value.cancel();
    }
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, registry, events, bridge, service };
}

function settingsHarness(f, { enabled = true, restart = async () => {} } = {}) {
  const values = { voiceAssistantId: 'glass', glassVoiceEnabled: enabled, handsFreeMode: false, selectedSystemMicName: null };
  const context = {
    process: { platform: 'darwin' },
    isRecording: false, isDictationProcessing: false, capturingRecordingHotkey: false,
    changingRecordingHotkey: false, changingVoiceAssistant: false,
    voiceAssistantRegistry: f.registry,
    voiceAssistantService: f.service('glass'),
    createVoiceAssistantService: id => f.service(id),
    store: { get: key => values[key], set: (key, value) => { f.events.push(`store:${key}:${value}`); values[key] = value; } },
    memoSttService: { restart: async () => { f.events.push('restart'); await restart(); } },
    logger: { error() {} },
  };
  const source = fs.readFileSync('electron/main/index.ts', 'utf8');
  const begin = source.indexOf('async function voiceAssistantStatus(');
  const end = source.indexOf("ipcMain.handle('voice-assistant:get'", begin);
  vm.runInNewContext(transformSync(source.slice(begin, end), { loader: 'ts', format: 'cjs' }).code, context);
  return { values, context, select: id => context.selectVoiceAssistant(id), status: () => context.voiceAssistantStatus() };
}

test('Glass stays available without registration; compatible apps register without a Memo code change', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.registry.list().map(x => x.id), ['glass']);
  await f.bridge('other-assistant', 'Other Assistant');
  assert.deepEqual(f.registry.list().map(({ id, name }) => ({ id, name })), [
    { id: 'glass', name: 'Glass' }, { id: 'other-assistant', name: 'Other Assistant' },
  ]);
  for (const id of ['../escape', '/tmp/outside', '.', 'foo/bar', '']) assert.throws(() => f.registry.resolve(id));
});

test('discovery ignores insecure, incompatible, and redirected connections', async t => {
  const f = await fixture(t);
  const app = await f.bridge('other-assistant', 'Other Assistant');
  const saved = fs.readFileSync(app.file, 'utf8');
  fs.chmodSync(app.file, 0o644);
  assert.deepEqual(f.registry.list().map(x => x.id), ['glass']);
  fs.chmodSync(app.file, 0o600);
  for (const change of [{ protocol: 'other' }, { socket: '/tmp/elsewhere.sock' }, { name: 'Bad\nname' }, { pid: -1 }]) {
    fs.writeFileSync(app.file, JSON.stringify({ ...JSON.parse(saved), ...change }));
    assert.deepEqual(f.registry.list().map(x => x.id), ['glass']);
  }
  fs.writeFileSync(app.file, saved);
  fs.symlinkSync(app.directory, path.join(f.root, 'linked-assistant'));
  assert.equal(f.registry.list().some(x => x.id === 'linked-assistant'), false);
  fs.chmodSync(f.root, 0o755);
  assert.deepEqual(f.registry.list().map(x => x.id), ['glass']);
  fs.chmodSync(f.root, 0o700);
});

test('speech and activation context go only to the chosen background voice connection', async t => {
  const f = await fixture(t);
  const glass = await f.bridge('glass', 'Glass');
  const other = await f.bridge('other-assistant', 'Other Assistant');
  const service = f.service(other.id);
  service.begin('capture', { x: 100, y: 200 });
  await service.serial;
  assert.equal(await service.submit('capture', 'Tell me about this page.'), true);
  assert.equal(await service.submit('capture', 'duplicate'), false);
  assert.equal(glass.requests.length, 0);
  const submitted = other.requests.filter(x => x.op === 'submit');
  assert.equal(submitted.length, 1);
  assert.match(submitted[0].text, /^Tell me about this page\./);
  assert.match(submitted[0].text, /https:\/\/example.org\/original/);
  assert.deepEqual(other.requests[0].anchor, { x: 100, y: 200 });
  assert.ok(f.events.indexOf('other-assistant:mic:true') < f.events.indexOf('other-assistant:submit'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'session.json'))).assistantId, other.id);
  await service.cancel();
  assert.ok(f.events.indexOf('other-assistant:cancel') < f.events.indexOf('other-assistant:mic:false'));
});

test('existing Glass enablement is preserved and switching ends the old voice session before changing destination', async t => {
  const f = await fixture(t);
  await f.bridge('glass', 'Glass');
  await f.bridge('other-assistant', 'Other Assistant');
  const h = settingsHarness(f);
  assert.equal((await h.status()).enabled, true);
  assert.equal((await h.status()).selectedId, 'glass');
  h.context.voiceAssistantService.begin('capture', { x: 0, y: 0 });
  await h.context.voiceAssistantService.serial;
  await h.context.voiceAssistantService.submit('capture', 'first message');
  f.events.length = 0;
  assert.equal((await h.select('other-assistant')).selectedId, 'other-assistant');
  assert.ok(f.events.indexOf('glass:cancel') < f.events.indexOf('glass:mic:false'));
  assert.ok(f.events.indexOf('glass:mic:false') < f.events.indexOf('store:voiceAssistantId:other-assistant'));
  assert.equal(h.context.voiceAssistantService.assistantId, 'other-assistant');
  assert.equal(h.values.glassVoiceEnabled, true);
});

test('an unavailable destination leaves the current assistant and session intact', async t => {
  const f = await fixture(t);
  await f.bridge('glass', 'Glass');
  await f.bridge('other-assistant', 'Other Assistant', () => ({ ready: false }));
  const h = settingsHarness(f);
  h.context.voiceAssistantService.begin('capture', { x: 0, y: 0 });
  await h.context.voiceAssistantService.serial;
  const session = h.context.voiceAssistantService.session;
  await assert.rejects(h.select('other-assistant'), /Open Other Assistant/);
  assert.equal(h.context.voiceAssistantService.session, session);
  assert.equal(h.values.voiceAssistantId, 'glass');
  assert.equal(h.context.changingVoiceAssistant, false);
});

test('microphone release must be acknowledged before the assistant can change', async t => {
  const f = await fixture(t);
  let released = false;
  await f.bridge('glass', 'Glass', request => request.op === 'cancel' ? { microphone: released ? false : true } : {});
  await f.bridge('other-assistant', 'Other Assistant');
  const h = settingsHarness(f);
  h.context.voiceAssistantService.begin('capture', { x: 0, y: 0 });
  await h.context.voiceAssistantService.serial;
  await h.context.voiceAssistantService.submit('capture', 'message');
  try {
    await assert.rejects(h.select('other-assistant'), /has not released the microphone/);
    assert.equal(h.values.voiceAssistantId, 'glass');
    assert.equal(f.events.includes('glass:mic:false'), false);
  } finally { released = true; }
});

test('Off ends voice and preserves the last destination; failed restart restores configuration', async t => {
  const f = await fixture(t);
  await f.bridge('glass', 'Glass');
  await f.bridge('other-assistant', 'Other Assistant');
  let fail = false;
  const h = settingsHarness(f, { restart: async () => { if (fail) { fail = false; throw Error('restart failed'); } } });
  assert.equal((await h.select(null)).enabled, false);
  assert.equal(h.values.voiceAssistantId, 'glass');
  fail = true;
  await assert.rejects(h.select('other-assistant'), /restart failed/);
  assert.equal(h.values.voiceAssistantId, 'glass');
  assert.equal(h.values.glassVoiceEnabled, false);
  assert.equal(h.context.voiceAssistantService.assistantId, 'glass');
  assert.equal(h.context.changingVoiceAssistant, false);
});

test('selection rejects active dictation, concurrent changes, and unsupported app names', async t => {
  const f = await fixture(t);
  const h = settingsHarness(f);
  for (const key of ['isRecording', 'isDictationProcessing', 'capturingRecordingHotkey', 'changingRecordingHotkey', 'changingVoiceAssistant']) {
    h.context[key] = true;
    await assert.rejects(h.select(null), /Finish the current/);
    h.context[key] = false;
  }
  for (const value of ['ChatGPT', '../outside', '', 42, {}]) await assert.rejects(h.select(value));
  assert.equal(f.events.length, 0);
});

test('restart recovers the selected assistant and refuses to cancel a different assistant owner', async t => {
  const f = await fixture(t);
  await f.bridge('glass', 'Glass');
  await f.bridge('other-assistant', 'Other Assistant');
  const service = f.service('other-assistant');
  service.begin('capture', { x: 0, y: 0 });
  await service.serial;
  await service.submit('capture', 'message');
  clearInterval(service.timer);
  await assert.rejects(f.service('glass').recover(), /previous voice assistant/);
  const next = f.service('other-assistant');
  await next.recover();
  assert.equal(next.session, null);
  assert.equal(fs.existsSync(path.join(f.root, 'session.json')), false);
});

test('Glass voice is the fresh default and can be configured while Glass is closed', async t => {
  const { storeDefaults } = load('electron/main/services/StoreSchema.ts');
  assert.equal(storeDefaults.glassVoiceEnabled, true);
  assert.equal(storeDefaults.voiceAssistantId, 'glass');
  assert.equal(storeDefaults.shortcutAppPath, null);
  const f = await fixture(t);
  const h = settingsHarness(f, { enabled: false });
  h.values.shortcutAppPath = '/Applications/ChatGPT.app';
  const status = await h.select('glass');
  assert.equal(status.enabled, true);
  assert.equal(status.ready, false);
  assert.equal(h.values.shortcutAppPath, null);
});
