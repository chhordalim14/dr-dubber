/*
 * electron-builder "beforePack" hook: the app is packed from build/protected
 * (scripts/protect-build.js). Stops the build when that copy is missing, older
 * than the source, or its bytecode was made for another OS, CPU or Electron:
 * that app would not start, so it must never be packed.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'build', 'protected');
const ARCH_NAMES = ['ia32', 'x64', 'armv7l', 'arm64', 'universal']; // electron-builder's Arch enum

// Binaries, models and environments are packed straight from the repo, so only
// source files count.
const NOT_SOURCE = new Set(['node_modules', '__pycache__', 'venv', '.venv', 'demucs-env', 'spleeter-env', 'python_env', 'bin', 'models', 'pretrained_models']);

function newestSource(dir, newest = 0) {
    for (const name of fs.readdirSync(dir)) {
        if (NOT_SOURCE.has(name)) continue;
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (st.isDirectory()) newest = newestSource(p, newest);
        else if (/\.(js|py|html|css)$/.test(name)) newest = Math.max(newest, st.mtimeMs);
    }
    return newest;
}

module.exports = async function checkProtected(context) {
    const markerFile = path.join(OUT, '.protected.json');
    if (!fs.existsSync(markerFile)) {
        throw new Error('build/protected is missing: run "node scripts/protect-build.js" first (npm run dist / pack do it).');
    }
    const made = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    const platform = context.electronPlatformName;
    const arch = ARCH_NAMES[context.arch] || String(context.arch);
    const electron = require('electron/package.json').version;

    if (made.platform !== platform || made.arch !== arch || made.electron !== electron) {
        throw new Error(
            `The protected code was made for ${made.platform}-${made.arch} (Electron ${made.electron}), ` +
            `but this build is ${platform}-${arch} (Electron ${electron}). V8 bytecode only runs where it was made: ` +
            `build the ${platform} app on a ${platform} ${arch} computer.`,
        );
    }

    const sourceTime = Math.max(
        ...['main.js', 'preload.js'].map((f) => fs.statSync(path.join(ROOT, f)).mtimeMs),
        newestSource(path.join(ROOT, 'backend')),
        newestSource(path.join(ROOT, 'frontend')),
        newestSource(path.join(ROOT, 'whisper_engine')),
    );
    if (sourceTime > fs.statSync(markerFile).mtimeMs) {
        throw new Error('build/protected is older than the source: run "node scripts/protect-build.js" again.');
    }
};
