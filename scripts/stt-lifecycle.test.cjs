const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const compiled = transformSync(fs.readFileSync('electron/main/services/MemoSttService.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code;
const vocabularyModule = { exports: {} };
const compiledVocabulary = transformSync(fs.readFileSync('electron/main/services/asrVocabulary.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code;
vm.runInNewContext(compiledVocabulary, { module: vocabularyModule });
function harness(vocabWords = []) {
  const children = [];
  const commands = [];
  const module = { exports: {} };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const spawn = () => {
    const child = new EventEmitter();
    Object.assign(child, { exitCode: null, signalCode: null, killed: false });
    child.stdin = new EventEmitter();
    child.stdin.writable = true;
    child.stdin.write = command => { commands.push(command); return true; };
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => true;
    children.push(child); return child;
  };
  vm.runInNewContext(compiled, { module, exports: module.exports, Buffer, process,
    setTimeout: (fn, ms) => setTimeout(fn, ms === 500 ? 0 : ms), clearTimeout,
    require: name => {
      if (name === 'child_process') return { spawn, spawnSync: () => ({ status: 0 }) };
      if (name === 'fs') return { existsSync: () => true };
      if (name === 'electron') return { app: { isPackaged: false } };
      if (name === '../utils/logger') return { logger };
      if (name === './SettingsService') return { loadSettings: () => ({ vocabWords }), store: { get() {} } };
      if (name === './asrVocabulary') return vocabularyModule.exports;
      if (name === './windowsRuntime') return { windowsDictationPath: () => '/test-dictation.exe', configureWindowsSpeech() {} };
      if (name === './conomoRuntime') return { configureConomo(env) { env.MEMO_ASR_BACKEND = 'conomo'; env.MEMO_ASR_WORKER = '/conomo-worker'; } };
      if (name === './ModelPackService') return { resolveModelPackPath: () => '/test-conomo' };
      if (name.includes('transcription') || name.includes('textProcessing')) return {};
      return require(name);
    } });
  const service = new module.exports.MemoSttService();
  service.on('error', () => {});
  const lines = [];
  service.processLine = async line => { lines.push(line); };
  return { service, children, lines, commands };
}
test('keeps valid recognition hints when saved vocabulary exceeds the decoder limits', async () => {
  const longPhrase = 'x'.repeat(161);
  const unicodePhrase = '𐐀'.repeat(160);
  const vocabWords = [longPhrase, ' OpenMemo ', unicodePhrase, 'OpenMemo', ...Array.from({ length: 256 }, (_, i) => `Term ${i}`)];
  const { service, children, commands } = harness(vocabWords);
  await service.start();
  const payload = JSON.parse(commands.find(command => command.startsWith('VOCAB:')).slice(6));
  assert.equal(payload.boostWords.length, 256);
  assert.deepEqual(payload.boostWords.slice(0, 2), ['OpenMemo', unicodePhrase]);
  assert.equal(payload.boostWords.at(-1), 'Term 253');
  const stop = service.stop();
  children[0].emit('close', 0, null);
  await stop;
});
test('stop drains split output after exit and restart waits for stream close', async () => {
  const { service, children, lines } = harness();
  await service.start();
  const first = children[0];
  first.stdout.emit('data', Buffer.from('completed '));
  let stopped = false;
  const stop = service.stop().then(() => { stopped = true; });
  const restart = service.start();
  first.exitCode = 0; first.emit('exit', 0, null);
  await new Promise(setImmediate);
  assert.equal(stopped, false);
  assert.equal(children.length, 1);
  first.stdout.emit('data', Buffer.from('dictation\npartial'));
  assert.deepEqual(lines, ['completed dictation']);
  first.emit('close', 0, null);
  await stop; await restart;
  assert.equal(children.length, 2);
  assert.equal(service.buffer, '');
  first.stdin.emit('close');
  first.stdout.emit('data', Buffer.from('stale\n'));
  first.stderr.emit('data', Buffer.from('Error: Audio too short'));
  assert.equal(service.stdinClosed, false);
  assert.deepEqual(lines, ['completed dictation']);
  const finalStop = service.stop(); children[1].emit('close', 0, null); await finalStop;
});
test('failed spawn settles stop on close even without an exit event', async () => {
  const { service, children } = harness();
  await service.start();
  const child = children[0];
  child.emit('error', Object.assign(new Error('spawn failed'), { code: 'ENOENT' }));
  const stop = service.stop();
  child.emit('close', -2, null);
  await stop;
  await service.stop();
  assert.equal(service.process, null);
});
test('already closed child does not leave a pending stop', async () => {
  const { service, children } = harness();
  await service.start();
  children[0].emit('close', 0, null);
  await service.stop();
  assert.equal(service.process, null);
});
test('a bundled model startup failure reports the model error without microphone recovery', async () => {
  const { service, children } = harness();
  const errors = [];
  const micErrors = [];
  service.on('error', error => errors.push(error.message));
  service.on('micDeviceError', error => micErrors.push(error));
  await service.start();
  children[0].stderr.emit('data', Buffer.from("ModuleNotFoundError: No module named 'tokenizers'\n"));
  children[0].emit('close', 1, null);
  assert.equal(service.getStatus(), 'error');
  assert.equal(micErrors.length, 0);
  assert.match(errors[0], /included speech model could not start.*tokenizers/i);
});

test('Capture reuses dictation, isolates results and drains before stopping', async () => {
  const { service, children, commands } = harness();
  delete service.processLine;
  await service.start();
  service.updateReadiness({ hotkey: true, microphone: true, model: true });
  const events = [];
  const close = await service.openCapture({ mic: true, system: false }, event => events.push(event.type));
  const child = children[0];
  assert.equal(commands.at(-2), 'CAPTURE_SAVE_AUDIO:0\n');
  assert.equal(commands.at(-1), 'CAPTURE_START:1:0\n');
  const send = line => child.stdout.emit('data', Buffer.from(line + '\n'));
  send('CAPTURE_EVENT:{"type":"ready"}');
  const before = commands.length;
  send('CAPTURE_EVENT:{"type":"dictation","recordingId":"fn1","source":"mic","text":"test"}');
  assert.equal(commands.length, before);
  service.setCapturePreviews(false);
  service.setCapturePreviews(true);
  assert.deepEqual(commands.slice(-2), ['CAPTURE_PREVIEWS:0\n', 'CAPTURE_PREVIEWS:1\n']);
  const result = service.transcribeCapture('AQACAA==');
  assert.equal(commands.at(-1), 'CAPTURE_AUDIO:1:AQACAA==\n');
  send('CAPTURE_RESULT:2:"stale"');
  send('CAPTURE_RESULT:1:"background: speech"');
  assert.equal(await result, 'background: speech');
  const drain = close();
  assert.equal(commands.at(-1), 'CAPTURE_STOP\n');
  send('CAPTURE_EVENT:{"type":"utterance"}');
  send('CAPTURE_EVENT:{"type":"stopped"}');
  await drain;
  send('CAPTURE_EVENT:{"type":"utterance"}');
  assert.deepEqual(events, ['ready', 'dictation', 'utterance']);
  for (const mic of [true, false]) {
    const stop = await service.openCapture({ mic, system: true, saveAudio: true }, () => {});
    assert.equal(commands.at(-2), 'CAPTURE_SAVE_AUDIO:' + Number(mic) + '\n');
    const done = stop();
    send('CAPTURE_EVENT:{"type":"stopped"}');
    await done;
  }
  assert.equal(children.length, 1);
  child.emit('close', 0);
});

test('cancelling while waiting for dictation never starts capture', async () => {
  const { service, children, commands } = harness();
  await service.start();
  const cancel = new AbortController();
  const opening = service.openCapture({ mic: true, system: false }, () => {}, cancel.signal);
  cancel.abort();
  await assert.rejects(opening);
  service.updateReadiness({ hotkey: true, microphone: true, model: true });
  assert.equal(commands.some(command => command.startsWith('CAPTURE_START:')), false);
  children[0].emit('close', 0);
});
