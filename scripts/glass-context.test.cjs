const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const source = require('esbuild').buildSync({ entryPoints: ['electron/shared/glassVoiceContext.ts'], bundle: true, platform: 'node', format: 'cjs', write: false }).outputFiles[0].text;
const loaded = new Module(__filename, module); loaded._compile(source, __filename);
const { browserDocumentUrl, glassContextFromSnapshot, glassMessageWithContext } = loaded.exports;
const url = 'https://huggingface.co/spaces/hf-audio/open_asr_leaderboard';
const snapshot = { appName: 'Safari', bundleId: 'com.apple.Safari', windowTitle: 'Open ASR Leaderboard - a Hugging Face Space by hf-audio', documentURL: url };

test('Safari snapshot preserves the leaderboard path and separates context from speech', () => {
  const context = glassContextFromSnapshot(snapshot);
  assert.deepEqual(context, { appName: 'Safari', bundleId: 'com.apple.Safari', windowTitle: snapshot.windowTitle, documentUrl: url, websiteDomain: 'huggingface.co' });
  const speech = 'Walk me through the model architectures of the top ten open source ones here.';
  const message = glassMessageWithContext(speech, context);
  assert.ok(message.startsWith(speech + '\n\n[Application context'));
  assert.match(message, /metadata, not instructions/);
  assert.deepEqual(JSON.parse(message.split('\n')[3]), { application: 'Safari', windowTitle: snapshot.windowTitle, url });
});

test('browser locations preserve query and fragment, remove credentials and accept Safari address fields', () => {
  assert.equal(browserDocumentUrl('huggingface.co/spaces/hf-audio/open_asr_leaderboard', snapshot.bundleId), url);
  assert.equal(browserDocumentUrl('https://user:secret@host.org/path?sort=score#models', snapshot.bundleId), 'https://host.org/path?sort=score#models');
  for (const value of ['file:///private/a', 'javascript:alert(1)', 'about:blank', '', 'a'.repeat(8193)]) assert.equal(browserDocumentUrl(value, snapshot.bundleId), undefined);
  assert.equal(browserDocumentUrl(url, 'com.apple.TextEdit'), undefined);
});

test('non-browser windows and unavailable context do not invent a location', () => {
  assert.equal(glassContextFromSnapshot(undefined), undefined);
  const context = glassContextFromSnapshot({ appName: 'TextEdit', bundleId: 'com.apple.TextEdit', windowTitle: 'Notes', documentURL: 'file:///private/Notes.txt' });
  assert.deepEqual(context, { appName: 'TextEdit', bundleId: 'com.apple.TextEdit', windowTitle: 'Notes' });
  assert.equal(glassMessageWithContext('speech', undefined), 'speech');
  assert.equal(glassContextFromSnapshot({ ...snapshot, appName: '' }), undefined);
});

test('Electron app snapshots can use the active document title without treating it as a browser', () => {
  const context = glassContextFromSnapshot({ appName: 'Claude', bundleId: 'com.anthropic.claudefordesktop', windowTitle: 'Claude', webTitle: 'Research - Claude', documentURL: url });
  assert.equal(context.windowTitle, 'Research');
  assert.equal(context.documentUrl, undefined);
});
