// Dub Whole Series' Zoom and Mirror: every tab of each part opens mirrored / zoomed (and is
// exported so), and matched subtitles sit on the row of the video's own subtitles where the zoom
// moves it (setTabFraming / marginForScreenRow in frontend/js/studio-main.js).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'frontend', 'js', 'studio-main.js'), 'utf8').replace(/\r\n/g, '\n');
const html = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');
const cut = (from, to) => {
    const a = src.indexOf(from), b = src.indexOf(to, a);
    assert.ok(a > 0 && b > a, `markers moved - update this test: ${from}`);
    return src.slice(a, b);
};

const setTabFraming = new Function(`${cut('    function setTabFraming(', '    // The open tab shows its mirror and zoom again')}; return setTabFraming;`)();

describe('setTabFraming', () => {
    const tab = () => ({ isFlippedH: false, videoZoom: 1.2, videoScaleX: 1.2, videoScaleY: 1.2, videoPan: { x: 0, y: 3 } });

    test('mirror and zoom set; the zoom in videoScaleX/Y, which the preview and the export scale by', () => {
        const p = tab();
        setTabFraming(p, { mirror: true, zoom: 1.1 });
        assert.equal(p.isFlippedH, true);
        // videoZoom mirrors the zoom slider, which shows 110% too.
        assert.deepEqual([p.videoZoom, p.videoScaleX, p.videoScaleY], [1.1, 1.1, 1.1]);
        assert.deepEqual(p.videoPan, { x: 0, y: 3 }, 'pan kept');
    });

    test('"No change" (null) leaves the tab as it opened', () => {
        const p = tab();
        setTabFraming(p, { mirror: null, zoom: null });
        assert.deepEqual(p, tab());
        setTabFraming(p, {});
        assert.deepEqual(p, tab());
    });

    test('"Not mirrored" undoes a mirror; 100% undoes a zoom', () => {
        const p = { ...tab(), isFlippedH: true };
        setTabFraming(p, { mirror: false, zoom: 1 });
        assert.equal(p.isFlippedH, false);
        assert.deepEqual([p.videoZoom, p.videoScaleX, p.videoScaleY], [1, 1, 1]);
    });
});

describe('marginForScreenRow follows the zoom', () => {
    const fn = cut('    function marginForScreenRow(', '    // A matched tab\'s subtitles drawn on the row');
    // A line box of 4% of the height, so margin = 100 - (row middle) - 2.
    const margin = new Function('mainVideo', 'window', 'globalSubtitleSize', `${fn}; return marginForScreenRow;`)(
        { videoWidth: 1080, videoHeight: 1920 },
        { SubtitleLayout: { scaledFontSize: () => 1920 * 0.04, CSS_FONT_RATIO: 1, CSS_LINE_HEIGHT: 1 } },
        40,
    );
    // The video's own subtitles in the middle at 80% of the height.
    const tb = { width: 1080, height: 1920, row: { textY: 78, textH: 4 } };

    test('without a tab, or a tab with no zoom: as before', () => {
        assert.equal(margin(tb), 18);
        assert.equal(margin(tb, { videoZoom: 1, videoScaleX: 1, videoScaleY: 1, videoPan: { x: 0, y: 0 } }), 18);
        assert.equal(margin(null), null);
    });

    test('zoomed 120%: the row moves down from 80% to 86%', () => {
        assert.equal(margin(tb, { videoZoom: 1, videoScaleY: 1.2 }), 12);
        // The slider sets both to 1.2: still 120%, not 144%.
        assert.equal(margin(tb, { videoZoom: 1.2, videoScaleX: 1.2, videoScaleY: 1.2 }), 12);
    });

    test('mirroring left-right does not move it; a vertical flip and the pan do', () => {
        assert.equal(margin(tb, { isFlippedH: true }), 18);
        assert.equal(margin(tb, { isFlippedV: true }), 50); // the row is now at 20%: kept to the middle at most
        assert.equal(margin(tb, { isFlippedV: true, videoPan: { y: 40 } }), 38); // at 60%
        assert.equal(margin(tb, { videoPan: { y: -5 } }), 23);
    });

    test('zoomed off the bottom: on the bottom edge, not below it', () => {
        assert.equal(margin({ ...tb, row: { textY: 93, textH: 4 } }, { videoScaleY: 1.3 }), 0);
    });
});

describe('the series window', () => {
    test('has Zoom and Mirror, with No change first', () => {
        for (const id of ['ds-zoom', 'ds-mirror']) {
            const m = html.match(new RegExp(`<select id="${id}">\\s*<option value="">No change</option>`));
            assert.ok(m, `${id} starts with No change`);
        }
    });

    test('each part opens its tabs with them, and they are remembered', () => {
        assert.ok(src.includes('{ videoColorAdj: preset?.adj, framing: seriesFraming() }'));
        assert.ok(src.includes('if (opts.framing) setTabFraming(proj, opts.framing);'));
        assert.ok(src.includes('setSelect(zoomSel, prefs.zoom);') && src.includes('prefs.zoom = zoomSel.value;'));
        assert.ok(src.includes('setSelect(mirrorSel, prefs.mirror);') && src.includes('prefs.mirror = mirrorSel.value;'));
    });

    test('the framing is applied after the auto-apply video preset, which sets its own', () => {
        const load = cut('    async function loadVideoFiles(', '    btnLoadVideo.addEventListener(');
        assert.ok(load.indexOf('proj.isFlippedH = s.isFlippedH') < load.indexOf('setTabFraming(proj, opts.framing)'));
    });
});
