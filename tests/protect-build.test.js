// Release builds ship protected code (scripts/protect-build.js): obfuscated JS, the main
// process as V8 bytecode, Python without comments; the installed app has no DevTools, and
// Electron fuses stop debugging, run-as-node and edits to app.asar. Checks the parts that
// can be checked without building: the config, the guards and the strippers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8').replace(/\r\n/g, '\n');
const { stripCssComments, stripHtmlComments, frontendOptions, backendOptions } = require('../scripts/protect-build.js');
const checkProtected = require('../scripts/check-protected.js');

const PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const hasPython = spawnSync(PY, ['-c', 'import ast, tokenize'], { windowsHide: true }).status === 0;

test('every build script protects the code before electron-builder packs it', () => {
    for (const name of ['pack', 'dist', 'dist:mac', 'dist:win']) {
        assert.match(pkg.scripts[name], /npm run protect && electron-builder/, name);
    }
    assert.equal(pkg.scripts.protect, 'node scripts/protect-build.js');
    assert.equal(pkg.build.beforePack, 'scripts/check-protected.js');
});

test('the app code is packed only from build/protected, never from the source', () => {
    const files = pkg.build.files;
    const fromProtected = files.find((f) => typeof f === 'object' && f.from === 'build/protected');
    assert.ok(fromProtected, 'a file set from build/protected');
    assert.deepEqual(fromProtected.filter.slice(1), ['!package.json', '!.protected.json']);
    for (const f of files.filter((x) => typeof x === 'string')) {
        assert.doesNotMatch(f, /^(main\.js|preload\.js|frontend|whisper_engine|backend\/\*\*|backend\/(lib|routes|python)\b)/, f);
    }
    // Python and the whisper engine run outside Electron, so they must be unpacked.
    assert.ok(pkg.build.asarUnpack.includes('build/protected/backend/python/**/*'));
    assert.ok(pkg.build.asarUnpack.includes('build/protected/whisper_engine/**/*'));
    assert.ok(pkg.dependencies.bytenode, 'bytenode ships: the main.js loader needs it');
});

test('Electron fuses: no run-as-node, NODE_OPTIONS or --inspect; app.asar checked and required', () => {
    assert.deepEqual(pkg.build.electronFuses, {
        runAsNode: false,
        enableNodeOptionsEnvironmentVariable: false,
        enableNodeCliInspectArguments: false,
        enableEmbeddedAsarIntegrityValidation: true,
        onlyLoadAppFromAsar: true,
        resetAdHocDarwinSignature: true,
    });
});

test('the installed app has no DevTools and closes when started with a debugger switch', () => {
    assert.match(main, /devTools: !app\.isPackaged,/);
    const guard = main.slice(main.indexOf('if (app.isPackaged) {'), main.indexOf('// Prefer IPv4'));
    for (const s of ['remote-debugging-port', 'remote-debugging-pipe', 'inspect', 'inspect-brk']) assert.ok(guard.includes(`'${s}'`), s);
    assert.match(guard, /if \(DEBUG_SWITCHES\.some\(asked\)\) process\.exit\(0\);/);
    // Before the backend loads, so nothing runs first.
    assert.ok(main.indexOf('DEBUG_SWITCHES') < main.indexOf("require('./backend/lib/security')"));
});

test('obfuscation: page scripts keep global names; backend strings are encoded', () => {
    const a = frontendOptions(1);
    const b = frontendOptions(2);
    assert.equal(a.renameGlobals, false, 'inline onclick handlers and cross-file globals still resolve');
    assert.notEqual(a.identifiersPrefix, b.identifiersPrefix, 'two page scripts never share helper names');
    const back = backendOptions(1);
    assert.deepEqual(back.stringArrayEncoding, ['base64']);
    assert.equal(back.stringArrayThreshold, 1, 'every string (the prompts) is encoded before bytecode');
    for (const opts of [a, back]) {
        assert.equal(opts.selfDefending, false);
        assert.equal(opts.debugProtection, false);
        assert.equal(opts.controlFlowFlattening, false);
    }
});

test('CSS comments go; strings, urls and escaped quotes stay', () => {
    const css = `a{color:red}/* note */b{content:"/* not a comment */"}c{content:'it\\'s /* x */'}d{background:url("x/*y")}`;
    assert.equal(stripCssComments(css), `a{color:red}b{content:"/* not a comment */"}c{content:'it\\'s /* x */'}d{background:url("x/*y")}`);
});

test('HTML comments go, inline handlers stay exactly as they were (the CSP hashes them)', () => {
    const html = `<div><!-- how this works -->\n<button onclick="closeSettingsModal()">x</button><style>a{b:c}/* why */</style></div>`;
    const out = stripHtmlComments(html);
    assert.ok(!out.includes('how this works') && !out.includes('why'));
    assert.ok(out.includes('<button onclick="closeSettingsModal()">x</button>'));
});

test('the build stops when the bytecode was made for another OS or CPU', async () => {
    const marker = path.join(ROOT, 'build', 'protected', '.protected.json');
    if (!fs.existsSync(marker)) return; // nothing protected yet on this machine
    const made = JSON.parse(fs.readFileSync(marker, 'utf8'));
    const other = made.platform === 'win32' ? 'darwin' : 'win32';
    await assert.rejects(checkProtected({ electronPlatformName: other, arch: 1 }), /V8 bytecode only runs where it was made/);
});

test('Python: comments and docstrings go, the code and strings with # stay', { skip: !hasPython && 'no python' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-py-'));
    const file = path.join(dir, 'sample.py');
    fs.writeFileSync(file, [
        '#!/usr/bin/env python3',
        '# -*- coding: utf-8 -*-',
        '"""Module notes ខ្មែរ."""',
        'import os  # why os',
        'def f():',
        '    """Only a docstring, ends after Khmer ខ្មែរ"""',
        '# a full-line comment',
        'def g():',
        '    s = "# kept"  # gone',
        "    return s, f'{s} # kept too'",
        'print(g(), f())',
        '',
    ].join('\n'));
    const r = spawnSync(PY, ['-I', path.join(ROOT, 'scripts', 'strip_py.py'), file], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    const out = fs.readFileSync(file, 'utf8');
    for (const gone of ['Module notes', 'why os', 'Only a docstring', 'full-line', '# gone']) assert.ok(!out.includes(gone), gone);
    assert.ok(out.startsWith('#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\n'));
    const run = spawnSync(PY, ['-I', file], { encoding: 'utf8', windowsHide: true });
    assert.equal(run.stdout.trim(), "('# kept', '# kept # kept too') None");
    fs.rmSync(dir, { recursive: true, force: true });
});
