// Dub Whole Series' "Name the folder and videos after the title": once the series is exported, its
// folder and videos take the cover's Khmer title (POST /api/episodes/rename-exports in
// backend/routes/episodes.js; titleRenames / renameToTitle in frontend/js/studio-main.js).
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const TITLE = 'ស្នេហ៍ចៅហ្វាយ';
const post = async (url, body) => (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();

describe('POST /api/episodes/rename-exports', () => {
    const createRouter = require('../backend/routes/episodes');
    let root, server, base;
    before(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'title-name-'));
        const app = express();
        app.use(express.json());
        app.use('/api/episodes', createRouter({ episodeJoiner: {} }));
        server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        base = `http://127.0.0.1:${server.address().port}/api/episodes`;
    });
    after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

    const make = (dir, names) => {
        fs.mkdirSync(dir, { recursive: true });
        for (const n of names) fs.writeFileSync(path.join(dir, n), n);
        return names.map((n) => path.join(dir, n));
    };

    test('the files and then the folder take the title; the paths answered are the new ones', async () => {
        const dir = path.join(root, 'Drama_Dubbed');
        const [t1, t2, full, list, cover] = make(dir, ['p01_Khmer_Dubbed.mp4', 'p02_Khmer_Dubbed.mp3', 'Drama_Dubbed_full.mp4', 'Drama_Dubbed_full_episodes.txt', 'Drama_Dubbed_full_cover.jpg']);
        const r = await post(`${base}/rename-exports`, {
            dir,
            folderName: TITLE,
            files: [{ from: t1, to: `${TITLE}_01` }, { from: t2, to: `${TITLE}_02` }, { from: full, to: TITLE }, { from: list, to: `${TITLE}_episodes` }, { from: cover, to: `${TITLE}_cover` }],
        });
        assert.equal(r.success, true);
        assert.equal(r.folderError, null);
        const now = path.join(root, TITLE);
        assert.equal(r.dir, now);
        assert.equal(fs.existsSync(dir), false);
        assert.deepEqual(fs.readdirSync(now).sort(), [`${TITLE}.mp4`, `${TITLE}_01.mp4`, `${TITLE}_02.mp3`, `${TITLE}_cover.jpg`, `${TITLE}_episodes.txt`].sort(), 'extension kept');
        assert.deepEqual(r.files.map((f) => f.path), [`${TITLE}_01.mp4`, `${TITLE}_02.mp3`, `${TITLE}.mp4`, `${TITLE}_episodes.txt`, `${TITLE}_cover.jpg`].map((n) => path.join(now, n)));
        assert.equal(fs.readFileSync(path.join(now, `${TITLE}.mp4`), 'utf8'), 'Drama_Dubbed_full.mp4', 'the same file, renamed');
    });

    test('nothing is overwritten: a name taken gets (2), and so does a folder', async () => {
        const dir = path.join(root, 'Other_Dubbed');
        const [full] = make(dir, ['Other_Dubbed_full.mp4', 'Taken.mp4']);
        make(path.join(root, 'Taken'), ['keep.txt']); // a folder of that name already there
        const r = await post(`${base}/rename-exports`, { dir, folderName: 'Taken', files: [{ from: full, to: 'Taken' }] });
        assert.equal(r.dir, path.join(root, 'Taken (2)'));
        assert.equal(r.files[0].path, path.join(root, 'Taken (2)', 'Taken (2).mp4'));
        assert.equal(fs.readFileSync(path.join(root, 'Taken (2)', 'Taken.mp4'), 'utf8'), 'Taken.mp4', 'the other file kept');
        assert.deepEqual(fs.readdirSync(path.join(root, 'Taken')), ['keep.txt']);
    });

    test('only files straight inside the folder, only media / covers / lists; a missing file is "gone"', async () => {
        const dir = path.join(root, 'Safe_Dubbed');
        const [inside, script] = make(dir, ['a.mp4', 'run.bat']);
        make(path.join(dir, 'sub'), ['b.mp4']);
        const [outside] = make(path.join(root, 'elsewhere'), ['c.mp4']);
        const r = await post(`${base}/rename-exports`, {
            dir,
            files: [
                { from: outside, to: 'x' },
                { from: path.join(dir, 'sub', 'b.mp4'), to: 'y' },
                { from: script, to: 'z' },
                { from: path.join(dir, 'gone.mp4'), to: 'w' },
                { from: `${dir}${path.sep}..${path.sep}elsewhere${path.sep}c.mp4`, to: 'v' },
                { from: inside, to: '../../evil' },
            ],
        });
        assert.deepEqual(r.files.slice(0, 5).map((f) => f.error), ['refused', 'refused', 'refused', 'gone', 'refused']);
        assert.ok(fs.existsSync(outside) && fs.existsSync(script) && fs.existsSync(path.join(dir, 'sub', 'b.mp4')));
        // The name's slashes are no way out: it stays in the folder.
        assert.equal(path.dirname(r.files[5].path), dir);
        assert.equal(r.dir, dir, 'no folderName: the folder keeps its name');
    });

    test('a folder that is not there, or not on this computer, is refused', async () => {
        assert.equal((await post(`${base}/rename-exports`, { dir: path.join(root, 'nope'), files: [] })).success, false);
        assert.equal((await post(`${base}/rename-exports`, { dir: 'relative/dir', files: [] })).success, false);
    });

    test('names Windows and macOS accept', () => {
        const { safeFileName } = require('../backend/routes/episodes');
        assert.equal(safeFileName('ស្នេហ៍: "ចៅហ្វាយ"?'), 'ស្នេហ៍ ចៅហ្វាយ');
        assert.equal(safeFileName('Title. . '), 'Title');
        assert.equal(safeFileName('   '), '');
        assert.equal(Array.from(safeFileName('ក'.repeat(300))).length, 100);
    });
});

describe('the files a title renames (titleRenames)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8').replace(/\r\n/g, '\n');
    const cut = (from, to) => {
        const a = src.indexOf(from), b = src.indexOf(to, a);
        assert.ok(a > 0 && b > a, `markers moved - update this test: ${from}`);
        return src.slice(a, b);
    };
    const block = cut('      // One folder however it is written', '      let titleRenaming = null;');
    const make = (plan) => new Function('plan', `const dirOf = (p) => p.replace(/[\\\\/][^\\\\/]*$/, ""); ${block}; return { titleRenames, samePath };`)(plan);
    const D = 'C:\\Export\\Drama_Dubbed';

    test('every tab in order, each joined part, the full video and its cover', () => {
        const plan = {
            parts: [
                { outputs: [`${D}\\a_Khmer_Dubbed.mp4`, `${D}\\b_Khmer_Dubbed.mp4`], merged: `${D}\\Drama_Dubbed_part01.mp4` },
                { outputs: [`${D}\\c_Khmer_Dubbed.mp4`], merged: `${D}\\Drama_Dubbed_part02.mp4` },
            ],
            fullMerged: `${D}\\Drama_Dubbed_full.mp4`,
            coverSaved: `${D}\\Drama_Dubbed_full_cover.jpg`,
        };
        assert.deepEqual(make(plan).titleRenames(TITLE, D).map((r) => [r.from.split('\\').pop(), r.to]), [
            ['a_Khmer_Dubbed.mp4', `${TITLE}_01`],
            ['b_Khmer_Dubbed.mp4', `${TITLE}_02`],
            ['c_Khmer_Dubbed.mp4', `${TITLE}_03`],
            ['Drama_Dubbed_part01.mp4', `${TITLE}_part01`],
            ['Drama_Dubbed_part01_episodes.txt', `${TITLE}_part01_episodes`],
            ['Drama_Dubbed_part02.mp4', `${TITLE}_part02`],
            ['Drama_Dubbed_part02_episodes.txt', `${TITLE}_part02_episodes`],
            ['Drama_Dubbed_full.mp4', TITLE],
            ['Drama_Dubbed_full_episodes.txt', `${TITLE}_episodes`],
            ['Drama_Dubbed_full_cover.jpg', `${TITLE}_cover`],
        ]);
    });

    test('tabs "Keep only the joined full video" removed are left out; 100+ tabs get 3 digits', () => {
        const many = { parts: [{ outputs: Array.from({ length: 120 }, (_, k) => `${D}\\t${k}.mp4`) }] };
        const r = make(many).titleRenames('T', D);
        assert.deepEqual([r[0].to, r[119].to], ['T_001', 'T_120']);
        const cleaned = { partsCleaned: true, parts: [{ outputs: [`${D}\\a.mp4`] }], fullMerged: `${D}\\Drama_Dubbed_full.mp4` };
        assert.deepEqual(make(cleaned).titleRenames('T', D).map((x) => x.to), ['T', 'T_episodes']);
    });

    test('the logo-only full video is Title_logo, its tab copies Title_01_logo...', () => {
        const plan = {
            parts: [{ outputs: [`${D}\\a_Khmer_Dubbed.mp4`, `${D}\\b_Khmer_Dubbed.mp4`], logoOutputs: [`${D}\\a_Khmer_Dubbed_logo.mp4`, `${D}\\b_Khmer_Dubbed_logo.mp4`] }],
            fullMerged: `${D}\\Drama_Dubbed_full.mp4`,
            fullMergedLogo: `${D}\\Drama_Dubbed_full_logo.mp4`,
        };
        assert.deepEqual(make(plan).titleRenames('T', D).map((r) => [r.from.split('\\').pop(), r.to]), [
            ['a_Khmer_Dubbed.mp4', 'T_01'],
            ['b_Khmer_Dubbed.mp4', 'T_02'],
            ['a_Khmer_Dubbed_logo.mp4', 'T_01_logo'],
            ['b_Khmer_Dubbed_logo.mp4', 'T_02_logo'],
            ['Drama_Dubbed_full.mp4', 'T'],
            ['Drama_Dubbed_full_episodes.txt', 'T_episodes'],
            ['Drama_Dubbed_full_logo.mp4', 'T_logo'],
            ['Drama_Dubbed_full_logo_episodes.txt', 'T_logo_episodes'],
        ]);
        const cleaned = { ...plan, partsCleaned: true, logoPartsCleaned: true };
        assert.deepEqual(make(cleaned).titleRenames('T', D).map((x) => x.to), ['T', 'T_episodes', 'T_logo', 'T_logo_episodes']);
    });

    test('the logo-only full video split under 4 GB: its pieces are Title_logo_part01, Title_logo_part02', () => {
        const plan = {
            parts: [{ outputs: [] }], partsCleaned: true, logoPartsCleaned: true,
            fullMerged: `${D}\\T.mp4`,
            fullMergedLogo: `${D}\\Old_logo.mp4`, // deleted once split: its rename comes back "gone", no failure
            logoSplit: { pieces: [`${D}\\Old_logo_part01.mp4`, `${D}\\Old_logo_part02.mp4`] },
        };
        assert.deepEqual(make(plan).titleRenames('New', D).map((r) => [r.from.split('\\').pop(), r.to]), [
            ['T.mp4', 'New'],
            ['T_episodes.txt', 'New_episodes'],
            ['Old_logo.mp4', 'New_logo'],
            ['Old_logo_episodes.txt', 'New_logo_episodes'],
            ['Old_logo_part01.mp4', 'New_logo_part01'],
            ['Old_logo_part02.mp4', 'New_logo_part02'],
        ]);
    });

    test('only files in the series folder, however its path is written', () => {
        const plan = { parts: [{ outputs: [`${D}\\a.mp4`, 'D:\\Elsewhere\\b.mp4'] }] };
        assert.deepEqual(make(plan).titleRenames('T', 'c:/Export/Drama_Dubbed/').map((x) => x.to), ['T_01']);
        assert.equal(make(plan).samePath('C:\\Export\\X', 'c:/export/x/'), true);
    });

    test('the switch, its saved setting, and the series\' finish name it', () => {
        const html = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'index.html'), 'utf8');
        assert.match(html, /<input id="ds-title-name" type="checkbox" class="ds-switch ds-switch--sm" checked>/);
        assert.ok(src.includes('prefs.titleName = $("ds-title-name").checked;'));
        assert.equal((src.match(/await saveSeriesCover\(\);\n\s*await renameToTitle\(\);/g) || []).length, 2, 'both ways a series finishes');
        // A title changed later: named again once the cover window is closed, not while typing.
        assert.ok(src.includes('if (plan && folder === plan.folder && !window.seriesCover.isOpen?.()) renameToTitle();'));
    });
});
