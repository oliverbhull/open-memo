const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');
const { setTimeout: wait } = require('node:timers/promises');

function load(name, replacements = {}) {
  const module = {};
  const { outputFiles } = buildSync({
    entryPoints: ['electron/main/services/' + name + '.ts'],
    platform: 'node', bundle: true, write: false, external: Object.keys(replacements),
  });
  new Function('require', 'module', outputFiles[0].text)(id => replacements[id] ?? require(id), module);
  return module.exports;
}

test('Capture history is opt-in, searches literal strings and expires audio separately', () => {
  const { CaptureHistory } = load('CaptureHistory');
  const history = new CaptureHistory(new DatabaseSync(':memory:'));
  assert.equal(history.settings().enabled, false);
  assert.equal(history.settings().saveAudio, false);
  const clip = { source: 'mic', startedAt: Date.now() - 8 * 86400000, app: 'Notes', title: 'Test', pcm: 'AAAAAA==' };
  history.insert(clip, '50% sample', true);
  history.insert({ ...clip, startedAt: Date.now() }, 'Hello', false);
  const [newest, oldest] = history.search('NOTES');
  assert.equal(history.search('%').length, 1);
  assert.equal(history.search('test', 1)[0].id, oldest.id);
  assert.equal(history.audio(newest.id), null);
  assert.equal(Buffer.from(history.audio(oldest.id), 'base64').length, 48);
  history.prune(history.settings());
  assert.equal(history.audio(oldest.id), null);
  assert.equal(history.search('').length, 2);
  history.prune({ ...history.settings(), retentionDays: 7 });
  assert.equal(history.search('').length, 1);
  history.insert(clip, 'delete me', true);
  const { id } = history.search('delete me')[0];
  history.delete(id);
  assert.equal(history.audio(id), null);
  assert.equal(history.search('delete me').length, 0);
  history.close();
});

test('Capture drains recorder output through the shared transcriber on disable, persists settings and cancels pending permissions', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capture-test-'));
  let opens = 0;
  let latestEvent;
  const openRecorder = async (settings, emit) => {
    assert.equal(settings.mic, true);
    assert.equal(settings.system, false);
    opens++;
    latestEvent = emit;
    emit({ type: 'ready' });
    await wait(5);
    return async () => {
      await wait(5);
      emit({ type: 'utterance', source: 'mic', startedAt: Date.now(), pcm: 'AAAAAA==', app: 'Fake', title: 'Synthetic' });
    };
  };
  const systemPreferences = { askForMediaAccess: async () => true };
  const { CaptureService } = load('CaptureService', {
    electron: { app: { getPath: () => dir }, systemPreferences },
  });
  let calls = 0;
  let fail = false;
  const transcribe = async pcm => {
    assert.equal(pcm, 'AAAAAA==');
    calls++;
    await wait(10);
    if (fail) throw new Error('Unavailable');
    return 'hello';
  };
  let service = new CaptureService(openRecorder, () => {}, transcribe);
  t.after(async () => { await service.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  await service.configure({ enabled: true, system: false });
  for (let i = 0; i < 200 && service.status().state === 'starting'; i++) await wait(20);
  assert.equal(service.status().state, 'capturing');
  await service.configure({ enabled: false });
  assert.equal(service.search('hello').length, 1);
  assert.equal(calls, 1);
  latestEvent({ type: 'error', message: 'Stale' });
  assert.equal(service.status().state, 'off');
  fail = true;
  await service.configure({ enabled: true });
  for (let i = 0; i < 200 && service.status().state === 'starting'; i++) await wait(20);
  await service.configure({ enabled: false });
  assert.equal(calls, 2);
  assert.equal(service.status().state, 'error');
  assert.equal(service.search('hello').length, 1);
  await service.shutdown();
  service = new CaptureService(openRecorder, () => {}, transcribe);
  assert.equal(service.status().settings.system, false);
  assert.equal(service.status().settings.enabled, false);
  let grant;
  systemPreferences.askForMediaAccess = () => new Promise(resolve => grant = resolve);
  await service.configure({ enabled: true });
  await service.configure({ enabled: false });
  grant(true);
  await wait(10);
  assert.equal(opens, 2);
  assert.equal(service.status().state, 'off');
  systemPreferences.askForMediaAccess = async () => false;
  await service.configure({ enabled: true });
  assert.equal(service.status().state, 'error');
  assert.equal(service.status().settings.enabled, false);
});

test('a recorder restart drains first and resumes only while still enabled', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capture-restart-'));
  const { CaptureService } = load('CaptureService', {
    electron: { app: { getPath: () => dir }, systemPreferences: { askForMediaAccess: async () => true } },
  });
  const order = [];
  const service = new CaptureService(async (_, emit) => {
    order.push('open');
    emit({ type: 'ready' });
    return async () => {
      order.push('close');
      emit({ type: 'utterance', source: 'mic', startedAt: Date.now(), pcm: 'AAAAAA==', app: 'Test', title: '' });
    };
  }, () => {}, async () => {
    await wait(5);
    order.push('saved');
    return 'example';
  });
  t.after(async () => { await service.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  await service.configure({ enabled: true });
  await wait(0);
  await service.withRecorderRestart(async () => { order.push('restart'); });
  await wait(0);
  assert.deepEqual(order, ['open', 'close', 'saved', 'restart', 'open']);
  await service.withRecorderRestart(async () => { await service.configure({ enabled: false }); });
  assert.equal(service.status().state, 'off');
  assert.equal(order.at(-1), 'saved');
});

test('live previews coalesce behind Fn, never persist and cannot replace the final transcript', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capture-live-'));
  const { CaptureService } = load('CaptureService', {
    electron: { app: { getPath: () => dir }, systemPreferences: { askForMediaAccess: async () => true } },
  });
  let emit, release;
  const calls = [], frames = [];
  const service = new CaptureService(async (_, receive) => {
    emit = receive;
    receive({ type: 'ready' });
    return async () => {};
  }, () => {}, async pcm => {
    calls.push(pcm);
    if (pcm === 'busy') await new Promise(resolve => { release = resolve; });
    return pcm;
  }, rows => frames.push(rows.map(row => row.text)));
  t.after(async () => { await service.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  await service.configure({ enabled: true });
  await wait(0);
  const send = (pcm, type = 'preview', source = 'system') =>
    emit({ type, source, startedAt: Date.now(), app: '', title: '', pcm });
  send('busy');
  await wait(0);
  send('stale');
  send('latest');
  send('Yeah!', 'preview', 'mic');
  release();
  await wait(0);
  assert.deepEqual(calls, ['busy', 'latest', 'Yeah!']);
  assert.deepEqual(frames.at(-1), ['latest']);
  assert.equal(service.live()[0].id, -2);
  assert.equal(service.search('').length, 0);
  send('busy');
  await wait(0);
  send('old preview');
  send('Yeah, this works.', 'utterance');
  send('Yeah, yeah.', 'utterance', 'mic');
  release();
  await wait(0);
  assert.ok(!calls.includes('old preview'));
  assert.deepEqual(frames.at(-1), []);
  assert.deepEqual(service.search('').map(row => row.text), ['Yeah, this works.']);
  send('uncommitted');
  await wait(0);
  await service.configure({ enabled: false });
  assert.deepEqual(service.live(), []);
  assert.equal(service.search('').length, 1);
});

test('Capture ignores standalone fillers and preserves meaningful speech', () => {
  const { ignoreCapture } = load('CaptureHistory');
  for (const text of ['Yeah hm', 'Mm mm.', 'THANK YOU!', 'Okay', 'Okay, hm.', 'Um…',
    'Mm-hmm', 'Mm', 'you know', 'Yeah ha ha', 'Yeah… yeah!', 'Okay. Yeah hm.']) {
    assert.equal(ignoreCapture(text), true, text);
  }
  for (const text of ['Thank you for checking.', 'Okay, go ahead.', 'Yeah, I agree.', 'What?', 'Right.', 'Hell yeah', 'You know why']) {
    assert.equal(ignoreCapture(text), false, text);
  }
});

test('standalone Yeah is hidden before paging without removing existing records', () => {
  const { CaptureHistory } = load('CaptureHistory');
  const db = new DatabaseSync(':memory:');
  const history = new CaptureHistory(db);
  const clip = { source: 'system', startedAt: Date.now(), app: 'Example', title: '', pcm: '' };
  history.insert(clip, 'Yeah, proceed.', false);
  for (let i = 0; i < 110; i++) history.insert(clip, i % 2 ? 'YEAH!' : '“yeah… yeah.”', false);
  assert.deepEqual(history.search('').map(row => row.text), ['Yeah, proceed.']);
  assert.equal(history.search('yeah').length, 100);
  history.insert(clip, 'Okay!', false);
  assert.deepEqual(history.search('').map(row => row.text), ['Yeah, proceed.']);
  assert.equal(history.search('okay').length, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM entries').get().n, 112);
  history.close();
});

test('Fn history reuses the recognized text once, independent of ambient and system decoding', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'capture-fn-'));
  const { CaptureService } = load('CaptureService', {
    electron: { app: { getPath: () => dir }, systemPreferences: { askForMediaAccess: async () => true } },
  });
  const decoded = [];
  let emit;
  const service = new CaptureService(async (_, receive) => {
    emit = receive;
    receive({ type: 'ready' });
    return async () => {};
  }, () => {}, async pcm => { decoded.push(pcm); return 'ambient ' + pcm; });
  t.after(async () => { await service.shutdown(); rmSync(dir, { recursive: true, force: true }); });
  await service.configure({ enabled: true });
  await wait(0);
  const clip = { source: 'mic', app: 'Notes', title: '', startedAt: Date.now(), pcm: 'AQACAA==' };
  const fn = { ...clip, type: 'dictation', recordingId: 'test-1', text: 'Spoken once.' };
  emit({ ...clip, type: 'utterance', pcm: 'before' });
  emit(fn);
  emit(fn);
  emit({ ...clip, type: 'utterance', source: 'system', pcm: 'speaker' });
  emit({ ...clip, type: 'utterance', pcm: 'after' });
  await wait(0);
  assert.deepEqual(decoded, ['before', 'speaker', 'after']);
  const rows = service.search('Spoken once.');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'dictation');
  assert.equal(rows[0].hasAudio, false);
  const previous = emit;
  await service.configure({ mic: false, saveAudio: true });
  await wait(0);
  previous({ ...fn, recordingId: 'late' });
  emit({ ...fn, recordingId: 'mic-off' });
  assert.equal(service.search('Spoken once.').length, 1);
  await service.configure({ mic: true });
  await wait(0);
  emit({ ...fn, recordingId: 'test-2', text: 'With audio.' });
  const saved = service.search('With audio.')[0];
  assert.equal(Buffer.from(service.audio(saved.id), 'base64').subarray(44).toString('base64'), clip.pcm);
  assert.equal(decoded.length, 3);
});
