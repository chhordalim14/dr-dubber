// The video cover (frontend/js/cover-maker.js): a 9:16 picture with a Khmer title, saved beside
// the exported video by POST /api/save-cover (backend/routes/render.js). Checks the pure layout
// (where the frame goes, how the title wraps) and that the route only ever writes a JPEG named
// "<video>_cover.jpg" into a folder on this computer.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const CM = require('../frontend/js/cover-maker.js');

const COMBINING = /[\u17B4-\u17D3\u17DD]/;
const COENG = '\u17D2';
// A stand-in for canvas measureText: 10 px a character.
const measure = (t) => t.length * 10;

describe('cover layout', () => {
    test('the cover is 1080 x 1920 and a missing or broken setting gets its default', () => {
        assert.equal(CM.W, 1080);
        assert.equal(CM.H, 1920);
        const c = CM.normalize({ size: 'big', zoom: 9, panX: -1, color: 'red', y: 2, fit: 'stretch', time: '12.5', enabled: undefined });
        assert.equal(c.size, CM.DEFAULTS.size);
        assert.equal(c.zoom, 3);
        assert.equal(c.panX, 0);
        assert.equal(c.color, '#ffffff');
        assert.equal(c.y, 0.95);
        assert.equal(c.fit, 'fill');
        assert.equal(c.time, 12.5);
        assert.equal(c.enabled, true);
        assert.equal(CM.normalize(null).time, null, 'no frame chosen yet');
        assert.equal(CM.normalize({ title: 'x'.repeat(1000) }).title.length, 300);
    });

    test('Fill cuts a 16:9 frame to 9:16, centred; pan moves it across', () => {
        const box = CM.imageBox(1920, 1080, { fit: 'fill' });
        assert.equal(box.dh, 1920, 'as tall as the cover');
        assert.ok(Math.abs(box.dw - 3413.33) < 0.01);
        assert.ok(Math.abs(box.dx - (1080 - box.dw) / 2) < 0.01, 'centred');
        assert.equal(box.dy, 0);
        assert.ok(Object.is(CM.imageBox(1920, 1080, { fit: 'fill', panX: 0 }).dx + 0, 0), 'pan 0: the left of the frame');
        const right = CM.imageBox(1920, 1080, { fit: 'fill', panX: 1 });
        assert.ok(Math.abs(right.dx + right.dw - 1080) < 0.01, 'pan 1: the right of the frame');
    });

    test('Whole frame fits a 16:9 frame across the width, and zoom makes it bigger', () => {
        const box = CM.imageBox(1920, 1080, { fit: 'whole' });
        assert.equal(box.dw, 1080);
        assert.equal(box.dh, 607.5);
        assert.equal(box.dy, (1920 - 607.5) / 2);
        assert.equal(CM.imageBox(1920, 1080, { fit: 'whole', zoom: 2 }).dw, 2160);
        assert.equal(CM.imageBox(0, 0, {}), null);
        // A video that is already 9:16 fills the cover exactly either way.
        assert.deepEqual(CM.imageBox(720, 1280, { fit: 'fill' }), CM.imageBox(720, 1280, { fit: 'whole' }));
    });

    test('a long Khmer title wraps between words, never tearing a letter cluster', () => {
        const title = 'ខ្ញុំមិនដែលគិតថាអ្នកជាមនុស្សបែបនេះសោះ ហេតុអ្វីបានជាធ្វើបែបនេះដាក់ខ្ញុំ';
        const lines = CM.wrapTitle(title, 200, measure);
        assert.ok(lines.length > 1, 'wrapped');
        assert.equal(lines.join('').replace(/\s/g, ''), title.replace(/\s/g, ''), 'no letters lost or added');
        for (const line of lines) {
            assert.ok(measure(line) <= 200, `fits: ${line}`);
            assert.ok(!COMBINING.test(line[0]), `starts on a consonant: ${line}`);
            assert.notEqual(line[line.length - 1], COENG, `keeps its subscript: ${line}`);
        }
        assert.ok(!lines.includes('មនុ') && !lines.some((l) => l.startsWith('ស្ស')), 'មនុស្ស is not split');
    });

    test('Enter starts a new line; empty lines and extra spaces are dropped; English wraps at spaces', () => {
        assert.deepEqual(CM.wrapTitle('ភាគ ១\n\n  ស្នេហ៍  ពិត  ', 1000, measure), ['ភាគ ១', 'ស្នេហ៍ ពិត']);
        assert.deepEqual(CM.wrapTitle('The Billionaire Secret Wife', 160, measure), ['The Billionaire', 'Secret Wife']);
        assert.deepEqual(CM.wrapTitle('', 100, measure), []);
        // One word longer than the line is cut between clusters rather than running off the cover.
        const long = CM.wrapTitle('ក'.repeat(30), 100, measure);
        assert.ok(long.every((l) => measure(l) <= 100));
        assert.equal(long.join(''), 'ក'.repeat(30));
    });

    test('a title on two lines gets two lines of about the same length', () => {
        const title = 'ប្រពន្ធសម្ងាត់របស់មហាសេដ្ឋី';
        const greedy = CM.wrapTitle(title, 230, measure);
        const even = CM.balancedTitle(title, 230, measure);
        assert.equal(even.length, greedy.length, 'no more lines than needed');
        assert.equal(even.join(''), title);
        const spread = (ls) => Math.max(...ls.map(measure)) - Math.min(...ls.map(measure));
        assert.ok(spread(even) <= spread(greedy), `${greedy.join(' | ')} -> ${even.join(' | ')}`);
        assert.ok(even.every((l) => measure(l) <= 230));
        assert.deepEqual(CM.balancedTitle('ភាគ ១', 1000, measure), ['ភាគ ១'], 'one line stays as it is');
    });

    test('the title block is centred on its position and kept inside the cover', () => {
        const mid = CM.titleBox([500, 300], { y: 0.5, size: 100, outlineW: 8 });
        assert.equal(mid.w, 516);
        assert.equal(mid.x, (1080 - 516) / 2);
        assert.ok(Math.abs(mid.y + mid.h / 2 - 960) < 0.01);
        const low = CM.titleBox([500, 300, 300, 300], { y: 0.95, size: 200 });
        assert.ok(low.y + low.h <= 1920 - 1080 * 0.03 + 0.01, 'not off the bottom');
        assert.equal(CM.titleBox([], {}), null);
    });

    test('the cover is named after the video', () => {
        assert.equal(CM.coverName('Ep 01_Khmer_Dubbed.mp4'), 'Ep 01_Khmer_Dubbed_cover.jpg');
        assert.equal(CM.coverName('C:\\Export\\AIDubber\\clip.v2.mp4'), 'clip.v2_cover.jpg');
        assert.equal(CM.coverName(''), 'video_cover.jpg');
    });
});

describe('POST /api/save-cover', () => {
    const createRenderRouter = require('../backend/routes/render');
    // The smallest thing that starts like a JPEG; the route checks the type and the first bytes.
    const JPEG = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]).toString('base64')}`;
    let server, base, dir;
    const post = async (body) => {
        const res = await fetch(`${base}/api/save-cover`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: res.status, ...(await res.json()) };
    };

    before(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-'));
        const app = express();
        app.use(express.json({ limit: '30mb' }));
        app.use('/api', createRenderRouter({
            upload: { any: () => (req, res, next) => next() },
            renderVideo: () => {},
            cancelRender: () => true,
            getRenderProgress: () => ({ status: 'idle' }),
        }));
        server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
        base = `http://127.0.0.1:${server.address().port}`;
    });
    after(() => {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('beside an exported video: "<video>_cover.jpg" in the same folder, replaced by the next one', async () => {
        const video = path.join(dir, 'Ep 01_Khmer_Dubbed.mp4');
        fs.writeFileSync(video, 'video');
        const r = await post({ outputPath: video, image: JPEG });
        assert.equal(r.success, true, r.error);
        assert.equal(r.path, path.join(dir, 'Ep 01_Khmer_Dubbed_cover.jpg'));
        assert.equal(fs.readFileSync(r.path)[0], 0xff);
        assert.equal((await post({ outputPath: video, image: JPEG })).success, true, 'saved again over the old one');
        assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.part')), [], 'no half-written file left');
    });

    test('into a folder: the name stays a .jpg inside that folder', async () => {
        const r = await post({ folder: dir, name: '../../escape.mp4', image: JPEG });
        assert.equal(r.success, true, r.error);
        assert.equal(path.dirname(r.path), dir);
        assert.equal(path.extname(r.path), '.jpg');
    });

    test('refused: not a JPEG, a video that is not there, a network share, a relative folder', async () => {
        const png = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}`;
        assert.equal((await post({ folder: dir, name: 'a.jpg', image: png })).status, 400);
        const fake = `data:image/jpeg;base64,${Buffer.from('hello').toString('base64')}`;
        assert.equal((await post({ folder: dir, name: 'a.jpg', image: fake })).status, 400, 'says JPEG but is not');
        assert.equal((await post({ outputPath: path.join(dir, 'missing.mp4'), image: JPEG })).status, 400);
        const notVideo = path.join(dir, 'notes.txt');
        fs.writeFileSync(notVideo, 'x');
        assert.equal((await post({ outputPath: notVideo, image: JPEG })).status, 400, 'only beside a video');
        assert.equal((await post({ folder: '\\\\server\\share', name: 'a.jpg', image: JPEG })).status, 400);
        assert.equal((await post({ outputPath: '//server/share/v.mp4', image: JPEG })).status, 400);
        assert.equal((await post({ folder: 'relative/dir', name: 'a.jpg', image: JPEG })).status, 400);
        assert.equal((await post({ folder: path.join(dir, 'nope'), name: 'a.jpg', image: JPEG })).status, 400);
    });
});
