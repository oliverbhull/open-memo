const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { promisify } = require('node:util');
const { buildSync } = require('esbuild');
const compiled = buildSync({ entryPoints: ['electron/main/services/MacUpdateInstaller.ts'], bundle: true,
  platform: 'node', format: 'cjs', external: ['electron', './ModelAssets'], write: false }).outputFiles[0].text;
function fixture(t, failure, { packaged = true, commands = '', installed = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memo-installer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'Memo.app');
  fs.mkdirSync(target);
  const zip = path.join(root, 'update.zip');
  fs.writeFileSync(zip, 'fixture');
  const events = [];
  function execFile() { throw new Error('Expected promisified execution'); }
  execFile[promisify.custom] = async (command, args) => {
    events.push(path.basename(command));
    if (command === '/bin/ps') return { stdout: typeof commands === 'function' ? commands(root) : commands, stderr: '' };
    if (command.endsWith('/ditto')) {
      fs.mkdirSync(path.join(args[3], 'Memo.app', 'Contents', 'MacOS'), { recursive: true });
      fs.writeFileSync(path.join(args[3], 'Memo.app', 'Contents', 'MacOS', 'Memo'), 'fixture');
    }
    if (command.endsWith('/defaults')) return { stdout: '2.0.0\n', stderr: '' };
    if (command.endsWith('/codesign') && args[0] === '--verify' && failure === 'signature') throw new Error('Invalid signature');
    if (command.endsWith('/codesign') && args[0] === '--display') return { stdout: '', stderr: `TeamIdentifier=${failure === 'team' && args.at(-1).includes('extracted') ? 'OTHER' : 'MEMO'}\nIdentifier=com.memo.desktop\nCDHash=fixture\n` };
    return { stdout: '', stderr: '' };
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, { module, exports: module.exports, process: { platform: 'darwin', execPath: '/Applications/Memo.app/Contents/MacOS/Memo', pid: process.pid, kill: process.kill }, require(name) {
    if (name === 'electron') return { app: { isPackaged: packaged, getPath: () => root, quit() { events.push('quit'); } } };
    if (name === './ModelAssets') return { prepareModelAssets: async () => {
      events.push('models');
      if (failure === 'models') throw new Error('Model download failed');
    } };
    if (name === 'node:fs' && installed) return { ...fs, promises: { ...fs.promises,
      realpath: async file => file === target ? '/Applications/Memo.app' : fs.promises.realpath(file) } };
    if (name === 'node:child_process') return { execFile, spawn: () => { events.push('helper'); const child = new EventEmitter(); child.unref = () => {}; queueMicrotask(() => child.emit('spawn')); return child; } };
    return require(name);
  } });
  return { root, zip, events, installer: new module.exports.MacUpdateInstaller(target), Installer: module.exports.MacUpdateInstaller,
    helper: module.exports.updateHelperScript };
}
test('preparation verifies signing before models and does not restart the app', async t => {
  const f = fixture(t);
  const update = await f.installer.prepare(f.zip, '2.0.0');
  assert.ok(f.events.indexOf('codesign') < f.events.indexOf('models'));
  assert.ok(f.events.indexOf('spctl') < f.events.indexOf('models'));
  assert.equal(f.events.includes('helper'), false);
  await update.install();
  assert.deepEqual(f.events.slice(-2), ['helper', 'quit']);
});
for (const failure of ['signature', 'team', 'models']) test(`failed ${failure} retains the installed app and removes staging`, async t => {
  const f = fixture(t, failure);
  await assert.rejects(f.installer.prepare(f.zip, '2.0.0'));
  assert.equal(f.events.includes('helper'), false);
  assert.equal(f.events.includes('quit'), false);
  if (failure !== 'models') assert.equal(f.events.includes('models'), false);
  assert.equal(fs.readdirSync(f.root).some(name => name.startsWith('prepared-update-')), false);
});
test('pruning keeps live preparations and rollback copies', async t => {
  const f = fixture(t);
  for (const [name, pid] of [['dead', 2147483647], ['live', process.pid], ['rollback', 2147483647]]) {
    const directory = path.join(f.root, `prepared-update-${name}`);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'owner.json'), JSON.stringify({ pid }));
    if (name === 'rollback') fs.mkdirSync(path.join(directory, 'Previous Memo.app'));
  }
  await f.installer.prune();
  assert.equal(fs.existsSync(path.join(f.root, 'prepared-update-dead')), false);
  assert.equal(fs.existsSync(path.join(f.root, 'prepared-update-live')), true);
  assert.equal(fs.existsSync(path.join(f.root, 'prepared-update-rollback')), true);
});

function legacy(f, name, { old = true, rollback = false } = {}) {
  const root = path.join(f.root, `prepared-update-${name}`);
  const executable = path.join(root, 'extracted', 'Memo.app', 'Contents', 'MacOS', 'Memo');
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(executable, 'fixture');
  fs.writeFileSync(path.join(root, 'install-update.sh'), f.helper);
  if (rollback) fs.mkdirSync(path.join(root, 'Previous Memo.app'));
  if (old) fs.utimesSync(root, new Date(0), new Date(0));
  return root;
}

test('packaged startup reclaims old ownerless release updates but preserves recent and unknown directories', async t => {
  const f = fixture(t);
  const old = legacy(f, 'old123');
  const recent = legacy(f, 'new123', { old: false });
  const unknown = path.join(f.root, 'prepared-update-unknown');
  fs.mkdirSync(unknown);
  fs.writeFileSync(path.join(unknown, 'keep.txt'), 'not an update');
  fs.utimesSync(unknown, new Date(0), new Date(0));
  await f.installer.prune();
  await f.installer.prune();
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(recent), true);
  assert.equal(fs.readFileSync(path.join(unknown, 'keep.txt'), 'utf8'), 'not an update');
});

test('development startup never prunes production-shaped storage', async t => {
  const f = fixture(t, undefined, { packaged: false });
  const old = legacy(f, 'old123');
  await f.installer.prune();
  assert.equal(fs.existsSync(old), true);
  assert.equal(f.events.length, 0);
});

test('active legacy helper, malformed owner, symlink and running staged app are preserved', async t => {
  const f = fixture(t, undefined, { commands: root => `/bin/sh ${path.join(root, 'prepared-update-active', 'install-update.sh')}` });
  const active = legacy(f, 'active');
  const invalid = legacy(f, 'bad123');
  fs.writeFileSync(path.join(invalid, 'owner.json'), '{broken');
  fs.utimesSync(invalid, new Date(0), new Date(0));
  const outside = path.join(f.root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(f.root, 'prepared-update-linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const running = legacy(f, 'running');
  const stagedInstaller = new f.Installer(path.join(running, 'extracted', 'Memo.app'));
  await stagedInstaller.prune();
  for (const root of [active, invalid, outside, running]) assert.equal(fs.existsSync(root), true, root);
});

test('rollback storage is retained when the current app is not an installed copy', async t => {
  const f = fixture(t);
  const rollback = legacy(f, 'old123', { rollback: true });
  await f.installer.prune();
  assert.equal(fs.existsSync(rollback), true);
});

test('abandoned rollback copies are reclaimed only after verifying an installed replacement', async t => {
  const f = fixture(t, undefined, { installed: true });
  const rollback = legacy(f, 'old123', { rollback: true });
  await f.installer.prune();
  assert.equal(fs.existsSync(rollback), true);
  await f.installer.prune({ verifiedCurrentApp: true });
  assert.equal(fs.existsSync(rollback), false);
  assert.equal(f.events.includes('codesign'), true);
});

test('failed replacement verification preserves the rollback copy', async t => {
  const f = fixture(t, 'signature', { installed: true });
  const rollback = legacy(f, 'old123', { rollback: true });
  await assert.rejects(f.installer.prune({ verifiedCurrentApp: true }), /Invalid signature/);
  assert.equal(fs.existsSync(rollback), true);
});

test('new helpers record their own live PID before waiting for the app to exit', { skip: !fs.existsSync('/bin/sh') }, t => {
  const f = fixture(t);
  const root = path.join(f.root, 'work directory with spaces');
  fs.mkdirSync(root);
  const output = require('node:child_process').execFileSync('/bin/sh', ['-c',
    f.helper.slice(0, f.helper.indexOf('while /bin/kill')) + '\nprintf "%s" "$$"',
    'fixture', String(process.pid), '/unused-stage', '/unused-target', '/unused-backup', root], { encoding: 'utf8' });
  const owner = JSON.parse(fs.readFileSync(path.join(root, 'owner.json'), 'utf8'));
  assert.equal(owner.pid, Number(output));
  assert.notEqual(owner.pid, process.pid);
  assert.equal(fs.existsSync(path.join(root, 'helper-owner.json')), false);
});
