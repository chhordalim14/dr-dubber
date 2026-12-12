#!/usr/bin/env node
/*
 * Release builds ship a protected copy of the app's own code, made here into
 * build/protected (electron-builder packs it from there: package.json "files").
 * The repo is never changed; `npm start` and the tests keep using the source.
 *
 *   main.js + backend JS  obfuscated (strings encoded too) and then compiled to
 *                         V8 bytecode (.jsc): no source ships at all. Each .js
 *                         becomes a one-line loader for its .jsc.
 *   preload.js            obfuscated (a sandboxed preload can't load bytecode).
 *   frontend JS           obfuscated; comments stripped from HTML and CSS.
 *   Python                comments and docstrings stripped (scripts/strip_py.py).
 *
 * Bytecode only runs on the Electron build and CPU it was made on, so it is
 * made with this machine's Electron, and scripts/check-protected.js stops a
 * build for another OS or CPU instead of letting it ship an app that won't start.
 *
 *   node scripts/protect-build.js            (the dist / pack scripts run it)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'build', 'protected');

// What ships from the source tree (big binaries and models still come straight
// from the repo: package.json "files").
const SOURCES = ['main.js', 'preload.js', 'backend', 'frontend', 'whisper_engine'];
const SKIP_NAMES = new Set(['node_modules', '__pycache__', 'venv', '.venv', 'voice_anchors', 'clean_clips']);
const SKIP_PATHS = new Set(['backend/demucs-env', 'backend/spleeter-env', 'backend/python_env', 'backend/bin', 'backend/models', 'backend/pretrained_models']);
const FRONTEND_VENDORED = path.join('frontend', 'lib'); // third-party, already minified

const OBFUSCATE_BASE = {
    compact: true,
    simplify: true,
    identifierNamesGenerator: 'hexadecimal',
    stringArray: true,
    stringArrayRotate: true,
    stringArrayShuffle: true,
    stringArrayIndexShift: true,
    stringArrayWrappersCount: 1,
    // Kept off: they slow the app (control flow, dead code) or can break it.
    controlFlowFlattening: false,
    deadCodeInjection: false,
    selfDefending: false,
    debugProtection: false,
    disableConsoleOutput: false,
    splitStrings: false,
    transformObjectKeys: false,
    unicodeEscapeSequence: false,
};

// Page scripts share one global scope (inline onclick="..." handlers, globals
// like showToast used across files): global names stay, and each file's helper
// names get their own prefix so two files can't overwrite each other's.
const frontendOptions = (i) => ({
    ...OBFUSCATE_BASE,
    target: 'browser',
    renameGlobals: false,
    stringArrayThreshold: 0.75,
    stringArrayEncoding: [],
    identifiersPrefix: `_d${i.toString(36)}`,
});

// CommonJS modules: nothing is global, so every name goes, and every string is
// encoded so prompts don't show as plain text inside the bytecode.
const backendOptions = (i) => ({
    ...OBFUSCATE_BASE,
    target: 'node',
    renameGlobals: true,
    stringArrayThreshold: 1,
    stringArrayEncoding: ['base64'],
    identifiersPrefix: `_b${i.toString(36)}`,
});

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

function copyTree(src, dest) {
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
        if (SKIP_NAMES.has(path.basename(src)) || SKIP_PATHS.has(rel(src))) return;
        fs.mkdirSync(dest, { recursive: true });
        for (const name of fs.readdirSync(src)) {
            if (name === '.DS_Store' || name.endsWith('.pyc')) continue;
            copyTree(path.join(src, name), path.join(dest, name));
        }
    } else {
        fs.copyFileSync(src, dest);
    }
}

function walk(dir, test, out = []) {
    for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        if (fs.statSync(p).isDirectory()) walk(p, test, out);
        else if (test(p)) out.push(p);
    }
    return out;
}

// /* ... */ comments out of CSS, leaving strings and url(...) alone.
function stripCssComments(css) {
    let out = '';
    for (let i = 0; i < css.length; i++) {
        const ch = css[i];
        if (ch === '"' || ch === "'") {
            let j = i + 1;
            while (j < css.length && css[j] !== ch) j += css[j] === '\\' ? 2 : 1;
            out += css.slice(i, j + 1);
            i = j;
        } else if (ch === '/' && css[i + 1] === '*') {
            const end = css.indexOf('*/', i + 2);
            i = end === -1 ? css.length : end + 1;
        } else {
            out += ch;
        }
    }
    return out;
}

// <!-- ... --> out of HTML, and CSS comments out of its <style> blocks. Inline
// <script> blocks are left as they are (the page's CSP doesn't run them anyway).
function stripHtmlComments(html) {
    return html
        .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, open, css, close) => open + stripCssComments(css) + close)
        .replace(/<!--[\s\S]*?-->/g, '');
}

function findPython() {
    const isWin = process.platform === 'win32';
    const candidates = [
        process.env.PYTHON,
        path.join(ROOT, 'backend', 'python_env', isWin ? 'python.exe' : path.join('bin', 'python3')),
        isWin ? 'python' : 'python3',
        'python',
    ].filter(Boolean);
    for (const py of candidates) {
        try {
            const v = execFileSync(py, ['-c', 'import sys; print(sys.version_info >= (3, 8))'], { encoding: 'utf8' }).trim();
            if (v === 'True') return py;
        } catch (e) { /* next */ }
    }
    throw new Error('Python 3.8+ is needed to strip the Python files (set PYTHON=path/to/python).');
}

async function main() {
    const started = Date.now();
    const JavaScriptObfuscator = require('javascript-obfuscator');
    const bytenode = require('bytenode');
    const electronPath = require('electron');
    const electronVersion = require('electron/package.json').version;

    fs.rmSync(OUT, { recursive: true, force: true });
    fs.mkdirSync(OUT, { recursive: true });
    for (const src of SOURCES) copyTree(path.join(ROOT, src), path.join(OUT, src));

    const obfuscate = (file, options) => {
        const code = fs.readFileSync(file, 'utf8');
        fs.writeFileSync(file, JavaScriptObfuscator.obfuscate(code, options).getObfuscatedCode());
    };

    // 1. Frontend: page scripts obfuscated, HTML and CSS comments stripped.
    const vendored = path.join(OUT, FRONTEND_VENDORED) + path.sep;
    const pageScripts = walk(path.join(OUT, 'frontend'), (p) => p.endsWith('.js') && !p.startsWith(vendored));
    pageScripts.forEach((file, i) => obfuscate(file, frontendOptions(i)));
    for (const file of walk(path.join(OUT, 'frontend'), (p) => p.endsWith('.html'))) {
        fs.writeFileSync(file, stripHtmlComments(fs.readFileSync(file, 'utf8')));
    }
    for (const file of walk(path.join(OUT, 'frontend'), (p) => p.endsWith('.css'))) {
        fs.writeFileSync(file, stripCssComments(fs.readFileSync(file, 'utf8')));
    }
    console.log(`[protect] frontend: ${pageScripts.length} scripts obfuscated`);

    // 2. Preload: obfuscated only (sandboxed preloads can't require bytenode).
    obfuscate(path.join(OUT, 'preload.js'), { ...backendOptions(0), identifiersPrefix: '_p' });

    // 3. Main process: obfuscated, then V8 bytecode with a one-line loader.
    const mainFiles = [path.join(OUT, 'main.js'), ...walk(path.join(OUT, 'backend'), (p) => p.endsWith('.js'))];
    for (const [i, file] of mainFiles.entries()) {
        obfuscate(file, backendOptions(i + 1));
        await bytenode.compileFile({ filename: file, output: file.replace(/\.js$/, '.jsc'), electronMain: true, electronPath });
        fs.writeFileSync(file, `require('bytenode');module.exports=require('./${path.basename(file, '.js')}.jsc');\n`);
    }
    console.log(`[protect] main process: ${mainFiles.length} files compiled to bytecode`);

    // 4. Python: comments and docstrings stripped (any Python 3 still runs them).
    const pyFiles = [...walk(path.join(OUT, 'backend'), (p) => p.endsWith('.py')), ...walk(path.join(OUT, 'whisper_engine'), (p) => p.endsWith('.py'))];
    if (pyFiles.length) execFileSync(findPython(), ['-I', path.join(__dirname, 'strip_py.py'), ...pyFiles], { stdio: 'inherit' });
    console.log(`[protect] python: ${pyFiles.length} files stripped`);

    // So `electron build/protected` runs this copy for a check. Not packed: the
    // installer gets electron-builder's own package.json (package.json "files").
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(OUT, 'package.json'));

    // What the bytecode was made for: check-protected.js compares it with the build target.
    fs.writeFileSync(path.join(OUT, '.protected.json'), JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        electron: electronVersion,
        madeAt: new Date().toISOString(),
    }, null, 2));

    // Never ship a readable copy by mistake.
    const leftovers = mainFiles.filter((p) => !fs.readFileSync(p, 'utf8').startsWith("require('bytenode')") || !fs.existsSync(p + 'c'));
    if (leftovers.length) throw new Error(`Not compiled: ${leftovers.map(rel).join(', ')}`);

    console.log(`[protect] done in ${Math.round((Date.now() - started) / 1000)}s -> ${rel(OUT)}`);
}

module.exports = { stripCssComments, stripHtmlComments, frontendOptions, backendOptions };

if (require.main === module) {
    main().catch((err) => {
        console.error('[protect] FAILED:', err && err.stack ? err.stack : err);
        process.exit(1);
    });
}
