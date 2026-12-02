// closeProjectTab (frontend/js/studio-main.js) releases the blob URLs of the tab it closes - and
// only that tab's. The tab on screen lives in the globals (subtitles, bgmTrack, pastStates); its
// p.* copies are from the last tab switch, and its p.pastStates keeps undo steps the global history
// has dropped since. A background tab's history is its own p.pastStates: the global one belongs to
// the tab on screen (sweeping it revoked that tab's BGM - ERR_FILE_NOT_FOUND).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8').replace(/\r\n/g, '\n');
const from = src.indexOf('    function closeProjectTab(index) {');
const to = src.indexOf('    // Lock the tools immediately on app boot!', from);
assert.ok(from > 0 && to > from, 'closeProjectTab markers moved - update this test');
const closeSrc = src.slice(from, to);

// The real function over a stubbed app. Returns close(index), the revoked URLs and the state after.
function app(state) {
  const revoked = [];
  const make = new Function('URL', 'state', `
    let { projects, activeProjectIndex, pastStates, subtitles, detachedAudios, bgmTrack, activeAudios } = state;
    let bgmAudio = { pause() {}, removeAttribute() {}, load() {} };
    const mainVideo = { pause() {}, removeAttribute() {}, load() {}, classList: { add() {} } };
    let currentVideoBlobUrl = null;
    const window = {};
    const saveCurrentProjectState = () => {};
    const stopDetectText = () => {};
    const restoreProjectState = () => {};
    const renderProjectTabs = () => {};
    ${closeSrc}
    return { close: closeProjectTab, after: () => ({ projects, activeProjectIndex, pastStates, activeAudios }) };
  `);
  const api = make({ revokeObjectURL: (u) => revoked.push(u) }, state);
  return { ...api, revoked };
}

const audio = () => ({ paused: false, src: 'x', pause() { this.paused = true; }, load() {} });
const snap = (bgmSrc, subs = []) => ({ subs, bgm: { src: bgmSrc } });

function twoTabs() {
  const screenTab = {
    name: 'A',
    blobUrl: 'blob:A-video',
    bgmTrack: { src: 'blob:A-bgm-at-switch' },
    subtitles: [{ id: 'a1', audioUrl: 'blob:A-line1' }],
    detachedAudios: [],
    // Kept at the last switch; the oldest step has since been dropped from the global history.
    pastStates: [snap('blob:A-undo-old', [{ id: 'a0', audioUrl: 'blob:A-undo-old-line' }])],
  };
  const otherTab = {
    name: 'B',
    blobUrl: 'blob:B-video',
    bgmTrack: { src: 'blob:B-bgm' },
    subtitles: [{ id: 'b1', audioUrl: 'blob:B-line1' }],
    detachedAudios: [{ id: 'bd', url: 'blob:B-clip' }],
    pastStates: [snap('blob:B-undo', [{ id: 'b1', audioUrl: 'blob:B-undo-line' }])],
  };
  return {
    projects: [screenTab, otherTab],
    activeProjectIndex: 0,
    // The tab on screen, live: a line voiced and a BGM set since the last switch.
    subtitles: [{ id: 'a1', audioUrl: 'blob:A-line1' }, { id: 'a2', audioUrl: 'blob:A-line2-new' }],
    detachedAudios: [{ id: 'ad', url: 'blob:A-clip-new' }],
    bgmTrack: { src: 'blob:A-bgm-now' },
    pastStates: [snap('blob:A-undo-new', [{ id: 'a1', audioUrl: 'blob:A-undo-new-line' }])],
    activeAudios: { a1: audio(), a2: audio(), b1: audio() },
  };
}

const B_BLOBS = ['blob:B-video', 'blob:B-bgm', 'blob:B-line1', 'blob:B-clip', 'blob:B-undo', 'blob:B-undo-line'];

describe('closeProjectTab: blob URLs', () => {
  test('closing the tab on screen releases its live blobs and its whole undo history', () => {
    const s = twoTabs();
    const { close, revoked, after } = app(s);
    close(0);
    for (const u of [
      'blob:A-video', 'blob:A-bgm-at-switch', 'blob:A-bgm-now', 'blob:A-line1',
      'blob:A-line2-new', 'blob:A-clip-new', // made after the last switch: only in the globals
      'blob:A-undo-new', 'blob:A-undo-new-line', // the global history
      'blob:A-undo-old', 'blob:A-undo-old-line', // dropped from the global history, kept in p.pastStates
    ]) assert.ok(revoked.includes(u), `${u} was not revoked`);
    for (const u of B_BLOBS) assert.ok(!revoked.includes(u), `${u} (the other tab) was revoked`);
    const a = after();
    assert.deepEqual(a.pastStates, []);
    assert.deepEqual(a.projects.map((p) => p.name), ['B']);
    assert.ok(!a.activeAudios.a2, 'the player of a line voiced after the switch was kept');
    assert.ok(a.activeAudios.b1, "the other tab's player was destroyed");
  });

  test("closing a background tab leaves the tab on screen alone (its BGM, lines and undo history)", () => {
    const s = twoTabs();
    const { close, revoked, after } = app(s);
    close(1);
    for (const u of B_BLOBS) assert.ok(revoked.includes(u), `${u} was not revoked`);
    assert.deepEqual(revoked.filter((u) => u.startsWith('blob:A')), []);
    const a = after();
    assert.equal(a.pastStates.length, 1, "the on-screen tab's undo history was cleared");
    assert.equal(a.pastStates[0].bgm.src, 'blob:A-undo-new');
    assert.ok(a.activeAudios.a1 && a.activeAudios.a2);
    assert.ok(!a.activeAudios.b1);
  });
});
