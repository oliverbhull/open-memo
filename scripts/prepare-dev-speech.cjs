// Keep an installed private Conomo runtime paired with its verified model in dev.
// The public runtime remains the fallback on machines without that installation.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const resources = '/Applications/Memo.app/Contents/Resources';
const source = path.join(resources, 'conomo');
async function main() {
  if (!fs.existsSync(path.join(source, 'runtime/model_assets.py'))) {
    const result = spawnSync('bash', [path.join(root, 'scripts/shell/build-conomo.sh')], { stdio: 'inherit' });
    process.exitCode = result.status ?? 1; return;
  }
  const contract = JSON.parse(fs.readFileSync(path.join(resources, 'model-assets.json'), 'utf8'));
  const version = contract.assets.conomo.version;
  if (!/^[a-f0-9]{64}$/.test(version)) throw Error('Invalid installed speech model version');
  const model = path.join(os.homedir(), 'Library/Application Support/Memo/model-assets/conomo', version);
  const check = spawnSync(path.join(source, 'conomo'), ['--worker'], {
    env: { ...process.env, CONOMO_MODEL_DIR: model }, input: '', encoding: 'utf8', timeout: 120000,
  });
  if (check.status !== 0 || !check.stdout.startsWith('READY')) throw Error('Installed speech runtime verification failed: ' + check.stderr);
  const destination = path.join(root, '.build/conomo');
  const stamp = JSON.stringify({ version, manifest: fs.readFileSync(path.join(source, 'model-pack.json'), 'utf8') });
  const receipt = path.join(destination, '.dev-installed-runtime');
  if (fs.existsSync(receipt) && fs.readFileSync(receipt, 'utf8') === stamp) return;
  const staged = path.join(root, '.build/conomo-dev-staged');
  if (fs.existsSync(staged)) fs.rmSync(staged, { recursive: true });
  await fs.promises.cp(source, staged, { recursive: true });
  await fs.promises.cp(model, path.join(staged, 'model'), { recursive: true });
  fs.writeFileSync(path.join(staged, '.dev-installed-runtime'), stamp);
  if (fs.existsSync(destination)) fs.renameSync(destination, destination + '-before-dev-' + Date.now());
  fs.renameSync(staged, destination);
  console.log('Development speech ready: installed Conomo runtime and matching verified model.');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
