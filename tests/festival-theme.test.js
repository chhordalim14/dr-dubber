// Settings › Theme › Khmer festivals: festival themes are colours like the ready-made
// themes (studio-main.js, festivalThemes) plus ornaments in css/festival.css, shown while
// <html data-festival> names one. Checked on the source, like the other window tests.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'frontend', f), 'utf8').replace(/\r\n/g, '\n');
const html = read('index.html');
const main = read('js/studio-main.js');
const css = read('css/festival.css');
const km = read('js/i18n-km.js');

const block = main.match(/const festivalThemes = (\{[\s\S]*?\n    \});/);
const festivals = vm.runInNewContext(`(${block[1]})`);
const KEYS = ['bgBase', 'bgPanel', 'bgHover', 'borderColor', 'borderLight', 'textBright', 'textPrimary', 'textSecondary', 'textMuted', 'accentPrimary', 'accentText'];

test('every festival has a full dark and light palette', () => {
  assert.ok(Object.keys(festivals).length >= 5);
  for (const [name, f] of Object.entries(festivals)) {
    for (const mode of ['dark', 'light']) {
      assert.deepEqual(Object.keys(f[mode]).sort(), [...KEYS].sort(), `${name} ${mode}`);
      for (const v of Object.values(f[mode])) assert.match(v, /^#[0-9a-f]{6}$/i, `${name} ${mode}`);
    }
  }
});

test('every festival has its ornaments in festival.css and Khmer text for its month', () => {
  for (const [name, f] of Object.entries(festivals)) {
    assert.match(f.km, /[ក-៿]/, `${name} has a Khmer name`);
    assert.ok(css.includes(`:root[data-festival="${f.id}"],\n[data-fest="${f.id}"] {`), `${name} colours`);
    assert.ok(css.includes(`--fest-emblem`), `${name} emblem`);
    assert.ok(km.includes(`"${f.when}":`), `${name} month in i18n-km.js`);
  }
});

test('ornaments never take taps or move fixed menus', () => {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@keyframes[^{]*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, '');
  // Motion and layer properties only on things with no children of the app's: the
  // ornament pseudo-elements, the particle layers, and the settings cards.
  const safe = (sel) => /::(before|after)$/.test(sel) || /#fest-fx|\.fest-burst/.test(sel) || sel.startsWith('#settings-panel');
  for (const [, selectors, body] of rules.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    if (!/(^|[;\s])(transform|filter|backdrop-filter|container-type|will-change)\s*:/.test(body)) continue;
    for (const sel of selectors.split(',').map((x) => x.trim())) assert.ok(safe(sel), `${sel} may not move or contain: ${body.trim()}`);
  }
  for (const sel of [':root[data-festival] .app-header::after {', ':root[data-festival] body::after {', '.fest-burst {\n  position: fixed;']) {
    const at = rules.indexOf(sel.startsWith('.') ? '#fest-fx,\n.fest-burst {' : sel);
    assert.ok(at >= 0, sel);
    assert.match(rules.slice(at, rules.indexOf('}', at)), /pointer-events: none/, sel);
  }
});

test('the particles move on transform and opacity only, and a pick throws a burst', () => {
  const fx = read('js/festival-fx.js');
  for (const [, props] of fx.matchAll(/\{ ((?:transform|opacity)[^}]*)\}/g)) {
    for (const [, prop] of props.matchAll(/(\w+):/g)) assert.ok(['transform', 'opacity', 'offset'].includes(prop), prop);
  }
  for (const f of Object.values(festivals)) assert.match(fx, new RegExp(`\\b${f.id}: \\{`), `${f.id} has a scene`);
  assert.match(html, /<script src="js\/studio-main\.js"><\/script>\r?\n<script src="js\/festival-fx\.js"><\/script>/);
  assert.match(main, /window\.FestivalFx\?\.celebrate\(btn, festivalThemes\[name\]\.id\)/);
});

test('the page loads festival.css, has the festival grid, and the cards are wired', () => {
  assert.match(html, /<link rel="stylesheet" href="css\/festival\.css" \/>/);
  assert.match(html, /id="festival-theme-grid"/);
  assert.match(main, /const allThemes = \{ \.\.\.presetThemes, \.\.\.festivalThemes \};/);
  assert.match(main, /#festival-theme-grid \.theme-card/);
  // The attribute follows the saved colours: on start, on a card, after a hand-picked colour.
  assert.ok((main.match(/syncFestival\(\);/g) || []).length >= 3);
});

test('every festival has its own illustrated scene, drawn behind the controls', () => {
  const js = read('js/festival-scenes.js');
  const sceneCss = read('css/festival-scenes.css');
  const scenes = js.slice(js.indexOf('const SCENES = {'));
  for (const f of Object.values(festivals)) {
    assert.match(scenes, new RegExp(`\\n    ${f.id}: \\{[\\s\\S]*?landmark: "\\w+"[\\s\\S]*?greet: "[\\u1780-\\u17FF ]+"[\\s\\S]*?char: \\{`), `${f.id} scene`);
    assert.ok(sceneCss.includes(`:root[data-festival="${f.id}"] {`), `${f.id} sky colours`);
  }
  // The scene never goes inside the exported frame's video: the stage art sits in
  // #preview-stage behind the frame, and the greeting hides once a video is loaded.
  assert.match(js, /stage\.insertBefore\(buildStage\(sc\), stage\.firstChild\)/);
  assert.match(sceneCss, /#video-placeholder\.hidden ~ \.fest-greet \{\s*display: none;/);
  const rules = sceneCss.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@keyframes[^{]*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, '').replace(/@container[^{]*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, '');
  const safe = (sel) => /#fest-sky|\.fest-stage|\.fest-greet|\.fs-[\w-]+$|::(before|after)$/.test(sel);
  for (const [, selectors, body] of rules.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    if (!/(^|[;\s])(transform|filter|backdrop-filter|container-type|will-change)\s*:/.test(body)) continue;
    for (const sel of selectors.split(',').map((x) => x.trim())) assert.ok(safe(sel), `${sel} may not move or contain`);
  }
  for (const sel of ['#fest-sky {', '.fest-stage {\n  position: absolute;', '.fest-greet {\n  position: absolute;']) {
    const at = rules.indexOf(sel);
    assert.ok(at >= 0, sel);
    assert.match(rules.slice(at, rules.indexOf('}', at)), /pointer-events: none/, sel);
  }
  assert.match(html, /<link rel="stylesheet" href="css\/festival-scenes\.css" \/>/);
  assert.match(html, /<script src="js\/festival-fx\.js"><\/script>\r?\n<script src="js\/festival-scenes\.js"><\/script>/);
});

test('every festival ships its painted WebP landscape, floral corners, hostess, header switcher and scroll banner', () => {
  const festDir = path.join(__dirname, '..', 'frontend', 'assets', 'festival');
  for (const f of Object.values(festivals)) {
    assert.ok(fs.existsSync(path.join(festDir, `${f.id}-scene.webp`)), `${f.id}-scene.webp exists`);
  }
  for (const asset of ['newyear-header.webp', 'newyear-character.webp', 'frangipani-corner.webp']) {
    assert.ok(fs.existsSync(path.join(festDir, asset)), `${asset} exists`);
  }
  assert.match(html, /id="hdr-festival"/);
  assert.match(html, /id="hdr-festival-menu"/);
  const js = read('js/festival-scenes.js');
  assert.match(js, /fs-scroll/);
  assert.match(js, /fs-hero/);
});
