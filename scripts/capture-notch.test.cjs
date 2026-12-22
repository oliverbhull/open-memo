const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

test('notch keeps 3pt dots, caps peaks at 24pt and stops drawing at idle', () => {
  const bars = [], listeners = {}, tasks = [];
  let now = 0, writes = 0;
  function schedule(callback, ms) { tasks.push({ callback, at: now + ms }); }
  const context = {
    require: () => ({ ipcRenderer: { on: (name, fn) => { listeners[name] = fn; } } }),
    performance: { now: () => now },
    setTimeout: schedule,
    requestAnimationFrame: callback => schedule(callback, 1000 / 120),
    window: { innerHeight: 32, innerWidth: 301, matchMedia: () => ({ matches: false }),
      addEventListener: (name, fn) => { listeners[name] = fn; } },
    document: {
      querySelector: () => ({ appendChild: bar => bars.push(bar), setAttribute() {} }),
      createElementNS: () => ({ setAttribute(name, value) {
        if (name === 'height') writes++;
        this[name] = value;
      } }),
    },
  };
  vm.runInNewContext(fs.readFileSync('electron/preload/capture-notch.cjs', 'utf8'), context);
  listeners.DOMContentLoaded();
  assert.deepEqual(bars.map(bar => bar.height), [3,3,3,3,3]);
  let max = 0;
  for (let i = 0; i < 24; i++) schedule(() => listeners['capture:levels']({}, 0, i % 2 ? 1 : 0.3), i * 40);
  while (tasks.length) {
    const task = tasks.sort((a,b) => a.at-b.at).shift();
    now = task.at;
    assert.ok(now < 2500);
    task.callback(now);
    max = Math.max(max, ...bars.map(bar => bar.height));
  }
  assert.ok(max > 15 && max <= 24);
  assert.ok(writes <= 5 * (2 + Math.ceil(now / 38)));
  assert.deepEqual(bars.map(bar => bar.height), [3,3,3,3,3]);
});
