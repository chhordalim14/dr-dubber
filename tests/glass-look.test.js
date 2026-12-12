// Settings › Theme › Style: Glass (css/glass.css, scoped to <html class="glass-ui">) or Solid.
// look-boot.js sets the class in <head> from aiDubberLook before the first paint; the Style
// tiles in studio-main.js save the pick and flip the class. Checked on the source, like the
// other window tests.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'frontend', f), 'utf8').replace(/\r\n/g, '\n');
const html = read('index.html');
const main = read('js/studio-main.js');
const css = read('css/glass.css');

function bootClass(stored, throws = false) {
  const classes = new Set();
  vm.runInNewContext(read('js/look-boot.js'), {
    localStorage: { getItem: () => { if (throws) throw new Error('blocked'); return stored; } },
    document: { documentElement: { classList: { add: (c) => classes.add(c) } } },
  });
  return classes.has('glass-ui');
}

test('Glass unless Solid was picked, even when storage is blocked', () => {
  assert.equal(bootClass(null), true);
  assert.equal(bootClass('glass'), true);
  assert.equal(bootClass('solid'), false);
  assert.equal(bootClass(null, true), true);
});

test('look-boot.js runs in <head> before the page paints; glass.css loads last', () => {
  const head = html.slice(0, html.indexOf('</head>'));
  assert.match(head, /<script src="js\/look-boot\.js"><\/script>/);
  assert.match(head, /<link rel="stylesheet" href="css\/glass\.css" \/>\n\s+<script src="app\.js">/);
});

test('both Style tiles are wired: drawn, marked and saved', () => {
  assert.match(html, /data-look-pick="glass"/);
  assert.match(html, /data-look-pick="solid"/);
  assert.match(main, /\[data-mini-look\]"\)\.forEach\(\(el\) => \{\n\s+el\.innerHTML = themeMini\(themeFor\(mode\)\);/);
  assert.match(main, /localStorage\.setItem\("aiDubberLook", look\);/);
  assert.match(main, /document\.documentElement\.classList\.toggle\("glass-ui", look === "glass"\);/);
});

test('every glass rule is scoped, so Solid is exactly the old look', () => {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+\{/g).map((s) => s.slice(0, -1).trim());
  // Top-level commas only: not inside :is(...) or [...], and not escaped (.bg-\[var\(...\)\]).
  const splitList = (sel) => {
    const out = [''];
    let depth = 0;
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (ch === '\\') { out[out.length - 1] += ch + sel[++i]; continue; }
      if (ch === '(' || ch === '[') depth++;
      if (ch === ')' || ch === ']') depth--;
      if (ch === ',' && depth === 0) out.push('');
      else out[out.length - 1] += ch;
    }
    return out.map((s) => s.trim()).filter(Boolean);
  };
  const unscoped = rules.filter((sel) => !sel.startsWith('@') && splitList(sel).some((s) =>
    !s.startsWith(':root.glass-ui') && !s.includes('theme-mini--glass')));
  assert.deepEqual(unscoped, []);
});

test('windows, toasts and Settings get the glass look too', () => {
  for (const sel of ['#modal-dai-transcribe .dai-window', '#modal-dub-series .ds-window', '#modal-intro-outro .io-window', '#queue-drawer', '.toast-item', '#modal-settings::before']) {
    assert.ok(css.includes(sel), sel);
  }
});
