// Settings ➔ GPU or CPU: the first builds saved "CPU" as a Mac's default, and every series tab's
// voices and music then came off on the CPU (2026-12-21/22: 3-6 min a tab, a part waiting 16 min
// for Isolate BGM). The startup code in frontend/js/studio-main.js moves that to the GPU once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8').replace(/\r\n/g, '\n');
const a = src.indexOf('    if (isMac && !localStorage.getItem("aiDubberMacGpuReset")) {');
const b = a >= 0 ? src.indexOf('\n    }\n', a) : -1;
const block = a >= 0 && b > a ? src.slice(a, b + 6) : null;

function startUp(isMac, saved) {
  const store = new Map(Object.entries(saved));
  const toasts = [];
  const localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  new Function('isMac', 'localStorage', 'showToast', 'setTimeout', block)(isMac, localStorage, (m) => toasts.push(m), (fn) => fn());
  return { gpu: localStorage.getItem('aiDubberUseGPU'), toasts: toasts.length };
}

test('the block is found in studio-main.js', () => {
  assert.ok(block, 'Mac GPU reset block not found - update the marker in this test');
});

test('a Mac with the old saved "CPU" moves to the GPU once, and says so', () => {
  assert.deepEqual(startUp(true, { aiDubberUseGPU: 'false' }), { gpu: 'true', toasts: 1 });
});

test('"CPU" chosen after the move stays; GPU or nothing saved is left alone; Windows is untouched', () => {
  assert.deepEqual(startUp(true, { aiDubberUseGPU: 'false', aiDubberMacGpuReset: '1' }), { gpu: 'false', toasts: 0 });
  assert.deepEqual(startUp(true, { aiDubberUseGPU: 'true' }), { gpu: 'true', toasts: 0 });
  assert.deepEqual(startUp(true, {}), { gpu: null, toasts: 0 });
  assert.deepEqual(startUp(false, { aiDubberUseGPU: 'false' }), { gpu: 'false', toasts: 0 });
});
