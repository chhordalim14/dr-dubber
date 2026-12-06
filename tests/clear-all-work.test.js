// Clear All Data (header menu) and Dub Whole Series' "Clear all old work" clear every bit of work
// in the app, not only the project tabs: the planned series, the export list, Batch transcribe,
// Translate subtitles and Character names (which every transcription is told to use, so an old
// series' names leaked into the next one). Checked on the source, like the other window tests.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'frontend', f), 'utf8').replace(/\r\n/g, '\n');
const main = read('js/studio-main.js');
const studio = read('js/dai-transcribe-studio.js');
const html = read('index.html');

test('Clear All Data and Clear all old work are the same clear', () => {
    assert.match(main, /if \(btnClear\) btnClear\.addEventListener\("click", \(\) => clearAllWorkspace\(\)\);/);
    assert.match(main, /\$\("ds-clear-all"\)\.addEventListener\("click", async \(\) => \{\n\s+if \(seriesRun\) return;/);
    assert.match(html, /<button id="ds-clear-all" class="hidden [^"]*"[^>]*>Clear all old work<\/button>/);
});

test('the clear reaches the series plan, the export list and the batch window', () => {
    const body = main.slice(main.indexOf('clearAllWorkspace = async () => {'), main.indexOf('if (btnClear) btnClear.addEventListener'));
    assert.match(body, /forgetSeriesPlan\(\);\n\s+window\.seriesRenderApi\?\.clear\?\.\(\);\n\s+window\.daiStudio\?\.clearAllWork\?\.\(\);/);
    // Not while a series or the export queue works.
    assert.match(body, /if \(seriesRun\) \{/);
    assert.match(body, /if \(window\.seriesRenderApi\?\.isRunning\?\.\(\)\) \{/);
});

test('forgetting the series also deletes its unexported parts\' checkpoints', () => {
    assert.match(main, /if \(plan\) ckDelete\(plan\.parts\.flatMap\(\(p, i\) => \[ckKey\(i, "tabs"\), ckKey\(i, "export"\)\]\)\);/);
    assert.match(main, /forgetSeriesPlan = forgetPlan;/);
});

test('the export list is emptied only while it is not rendering', () => {
    const fn = main.slice(main.indexOf('const clearRenderQueue = () => {'), main.indexOf('window.seriesRenderApi = {'));
    assert.match(fn, /if \(queueRunning\) return false;\n\s+renderQueue = \[\];/);
    assert.match(main, /isRunning: \(\) => queueRunning, clear: clearRenderQueue \};/);
});

test('the batch window drops its list, the translator and the character names', () => {
    const fn = studio.slice(studio.indexOf('function clearAllWork() {'), studio.indexOf('function updateTranslatorButtons() {'));
    assert.match(fn, /if \(state\.isBatchRunning\) stopBatch\(\);/);
    assert.match(fn, /state\.queue = \[\];/);
    assert.match(fn, /clearSubtitleTranslator\(\);/);
    assert.match(fn, /tabJobs: \[\]/);
    assert.match(fn, /localStorage\.removeItem\('aiDubberGlossary'\);\n\s+localStorage\.removeItem\('aiDubberDramaGlossary'\);/);
    assert.match(studio, /removeGlossaryItem,\n\s+clearAllWork,/);
});
