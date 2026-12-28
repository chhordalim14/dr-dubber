// Dub Whole Series, several folders: one is dubbed after another, by itself with Hands-free. The
// list (frontend/js/series-queue.js), and the real code of frontend/js/studio-main.js that runs it
// (withRun, continueSeries, the folder list block) against fakes of the dubbing itself.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const SeriesQueue = require('../frontend/js/series-queue.js');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n');
const src = read('frontend/js/studio-main.js');
const cut = (from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a > 0 && b > a, `markers moved - update this test: ${from}`);
  return src.slice(a, b);
};

describe('the list', () => {
  test('folders are added once, in order, however their path is written', () => {
    const q = SeriesQueue.create(null);
    assert.equal(q.add(['D:\\A', 'D:\\B', 'd:/a/', 'D:\\A\\']).length, 2);
    assert.deepEqual(q.items.map((it) => it.folder), ['D:\\A', 'D:\\B']);
    // Upper and lower case are two folders outside Windows.
    assert.equal(SeriesQueue.create(null).add(['/v/A', '/v/a']).length, 2);
  });

  test('two folders with the same name never share an export folder', () => {
    const q = SeriesQueue.create(null);
    const [a, b, c] = q.add(['D:\\Love\\Episodes', 'D:\\War\\Episodes', 'E:\\War\\Episodes']);
    a.name = q.nameFor(a.id, 'Episodes', a.folder);
    b.name = q.nameFor(b.id, 'episodes', b.folder);
    c.name = q.nameFor(c.id, 'Episodes', c.folder);
    assert.deepEqual([a.name, b.name, c.name], ['Episodes', 'War episodes', 'War Episodes (2)']);
  });

  test('what would stop the next folder too holds the list; a folder\'s own trouble does not', () => {
    for (const m of ["Choose a 'Temporary voice folder' in Settings ➔ Voice.", 'Start the VoxCPM2 server first.', 'The render queue was stopped. Press Continue to export the rest.',
      'Google reports the daily free Gemini quota used up for key …abcd', 'ENOSPC: no space left on device', 'The open tabs were not closed.']) assert.equal(SeriesQueue.holdsList(m), true, m);
    for (const m of ['No part could be joined.', 'Part 2: 5 of 7 tab(s) exported (2 failed). The render queue shows why - fix it, then press Continue to try them again.',
      '12 line(s) still have no voice after 3 tries. Press Continue to try them again.']) assert.equal(SeriesQueue.holdsList(m), false, m);
  });

  test('saved and read back; ids are not used twice', () => {
    const q = SeriesQueue.create(null);
    q.add(['/a', '/b']);
    q.items[0].state = 'done';
    const back = SeriesQueue.create(JSON.parse(JSON.stringify(q)));
    assert.deepEqual(back.items, q.items);
    assert.equal(back.next().folder, '/b');
    assert.equal(back.add(['/c'])[0].id, 3);
  });
});

const blocks = {
  state: cut('      let plan = null; // persisted', '      // Color filter: a Color Studio preset'),
  withRun: cut('      async function withRun(fn) {', '      // ── Steps ──'),
  resume: cut('      async function continueSeries(opts) {', '      $("btn-dub-series")?.addEventListener'),
  list: cut('      // ── The folder list ──', '      $("ds-start").addEventListener("click"'),
  forget: cut('      function forgetPlan(', '      forgetSeriesPlan = forgetPlan;'),
};

// disk: { folder: number of episodes | Error }. dub(plan, app): the work of one folder's run
// (default: everything is dubbed and exported). store: localStorage, kept over a "restart".
function makeApp({ disk, dub, store = {}, handsFree = true, wait = 0 }) {
  const env = { log: [], toasts: [], confirms: [], store, answer: true, wait };
  const localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
  const elements = {};
  const el = (id) => (elements[id] ||= { value: '', checked: false, classList: { add() { }, remove() { }, toggle() { }, contains: () => false }, addEventListener() { }, options: [] });
  const postJson = async (url, { folder }) => {
    const n = disk[folder];
    if (n === undefined) return { success: false, error: 'Folder not found' };
    return { success: true, folder, seriesName: folder.split('/').pop(), warnings: [], files: Array.from({ length: n }, (_, i) => ({ path: `${folder}/${i + 1}.mp4`, episode: i + 1, duration: 60 })) };
  };
  const app = new Function('env', 'window', 'localStorage', '$', 'postJson', 'dub', 'handsFreeOn', `
    const SERIES_KEY = "aiDubberSeriesRun", API = "";
    let scan = null, seriesRun = null, allTabsJob = null, allTabsJobLabel = "", lostExportsNote = "", tabsCkWriting = null;
    let earlyRun = null, earlyMatch = null, activeDramaGenre = "modern", autoResume = null;
    const earlyPreps = new Set(), seriesExports = new Map(), genreSel = null;
    let projects = [];
    const modal = $("modal");
    const console = { error() { } };
    const setInterval = (fn, ms) => globalThis.setInterval(fn, ms).unref(); // a run left open (the app "closed") doesn't keep the test alive
    const nop = () => { };
    const render = nop, setLabel = nop, updateTranscribeAllButtonState = nop, saveTabsCheckpoint = nop, showFolder = nop, setStats = nop, savePrefs = nop;
    const stopSeriesEarlyPrep = nop, stopSeriesEarlyTranscribe = nop, stopSeriesBackgroundIsolate = nop, stopSeriesBackgroundExport = nop, cancelBackgroundJoin = nop, cancelAutoResume = nop, ckDelete = nop, ckKey = nop;
    const sleep = () => Promise.resolve(), esc = String, pill = nop, fmtDur = String;
    const handsFree = () => handsFreeOn, preflight = async () => true, otherJobRunning = () => !!allTabsJob;
    const scheduleAutoResume = () => env.wait;
    const showToast = (m) => env.toasts.push(m);
    const customConfirm = async (m) => { env.confirms.push(m); return env.answer; };
    const setDramaGenre = (g) => { activeDramaGenre = g; };
    const closeProjectTab = (k) => projects.splice(k, 1);
    const closeOpenTabs = async (why) => { if (!projects.length) return true; if (!(await customConfirm(why))) return false; projects = []; return true; };
    const restoreLostExports = async () => { }, lastDoneTabsOpen = () => false;
    const unfinishedIndex = () => (plan && plan.current != null ? plan.current : -1);
    const nextPartIndex = () => (plan ? plan.parts.findIndex((p) => p.status === "joined") : -1);
    const joiningIndices = () => [], partsToJoin = () => [], unfinishedExports = () => [], mergesToRetry = () => [];
    const exportPending = () => false, piecesOpen = () => false, seriesCoverWhere = () => "";
    const wholeToRetry = () => !!plan?.fullMergeError;
    const seriesFinished = () => plan.parts.every((p) => p.status === "done" && p.exported);
    const ensureNextPartJoined = async () => { }, startBackgroundJoin = async () => { }, exportAndContinue = async () => { }, retryMerges = async () => { };
    const runPart = async () => { env.log.push("continue " + plan.folder); await dub(plan, app); };
    ${blocks.state}
    async function startSeries() {
      if (!scan || seriesRun || openingFolder || !(await preflight())) return;
      plan = { id: Date.now(), folder: scan.folder, queueId: scan.queueId, seriesName: $("ds-name").value, parts: [{ status: "joined" }], current: null, lastDone: null };
      scan = null;
      folderStarted();
      savePlan();
      env.log.push("start " + plan.folder + " as " + plan.seriesName + " / " + activeDramaGenre);
      await withRun(() => dub(plan, app));
    }
    ${blocks.withRun}
    ${blocks.resume}
    ${blocks.list}
    ${blocks.forget}
    const app = {
      addFolders, startSeries, continueSeries, continueFolder, startNextFolder, forgetPlan, readGlossary, writeGlossary, folders,
      get plan() { return plan; }, get scan() { return scan; }, get run() { return seriesRun; }, get goingOn() { return goingOn; },
      get projects() { return projects; }, set projects(v) { projects = v; },
      settle: async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); },
    };
    return app;
  `)(env, { SeriesQueue, daiStudio: null }, localStorage, el, postJson, dub || finish, handsFree);
  return { app, env };
}
const finish = async (plan) => { plan.parts.forEach((p) => Object.assign(p, { status: 'done', exported: true })); plan.current = null; };
const states = (app) => app.folders.items.map((it) => it.state);

describe('one folder after another', () => {
  test('three folders: each starts by itself when the one before is finished', async () => {
    const { app, env } = makeApp({ disk: { '/v/A': 3, '/v/B': 4, '/v/C': 2 } });
    app.addFolders(['/v/A', '/v/B', '/v/C']);
    await app.settle();
    assert.equal(app.scan.folder, '/v/A', 'the first one is in the window, waiting for Start');
    assert.deepEqual(env.log, []);
    assert.equal(app.folders.items[1].info.episodes, 4, 'the others were counted');
    await app.startSeries();
    assert.deepEqual(env.log, ['start /v/A as A / modern', 'start /v/B as B / modern', 'start /v/C as C / modern']);
    assert.deepEqual(states(app), ['done', 'done', 'done']);
    assert.ok(env.toasts.includes('All 3 folders are done ✓'));
    assert.deepEqual(env.confirms, [], 'nothing asked in the night');
  });

  test('a folder added while one is dubbed is dubbed too', async () => {
    const { app, env } = makeApp({ disk: { '/v/A': 1, '/v/B': 1 }, dub: async (plan, a) => { if (plan.folder === '/v/A') a.addFolders(['/v/B']); await finish(plan); } });
    app.addFolders(['/v/A']);
    await app.settle();
    await app.startSeries();
    assert.equal(env.log.length, 2);
  });

  test('one folder alone works as before: no list messages', async () => {
    const { app, env } = makeApp({ disk: { '/v/A': 1 } });
    app.addFolders(['/v/A']);
    await app.settle();
    await app.startSeries();
    assert.equal(app.plan.folder, '/v/A');
    assert.deepEqual(env.toasts, []);
  });

  test('an empty or missing folder is skipped', async () => {
    const { app, env } = makeApp({ disk: { '/v/A': 1, '/v/B': 0, '/v/D': 1 } });
    app.addFolders(['/v/A', '/v/B', '/v/C', '/v/D']);
    await app.settle();
    await app.startSeries();
    assert.deepEqual(env.log.map((l) => l.split(' ')[1]), ['/v/A', '/v/D']);
    assert.deepEqual(states(app), ['done', 'failed', 'failed', 'done']);
    assert.match(app.folders.items[2].note, /Folder not found/);
  });

  test('a folder with its own trouble is put aside, the list goes on, and Continue picks it up', async () => {
    let broken = true;
    const { app, env } = makeApp({
      disk: { '/v/A': 1, '/v/B': 1 },
      dub: async (plan) => {
        if (plan.folder !== '/v/A' || !broken) return finish(plan);
        plan.current = 0;
        plan.pieces = ['/v/A/1.mp4'];
        throw new Error('No part could be joined.');
      },
    });
    app.addFolders(['/v/A', '/v/B']);
    await app.settle();
    await app.startSeries();
    assert.deepEqual(states(app), ['failed', 'done']);
    const a = app.folders.items[0];
    assert.equal(a.note, 'No part could be joined.');
    assert.equal(a.plan.current, 0, 'its plan is kept');
    broken = false;
    await app.continueFolder(a);
    assert.equal(env.log.at(-1), 'continue /v/A');
    assert.deepEqual(states(app), ['done', 'done']);
    assert.equal(a.plan, undefined);
  });

  test('a join that failed after the export does not hold the next folder up', async () => {
    const { app } = makeApp({ disk: { '/v/A': 1, '/v/B': 1 }, dub: async (plan) => { await finish(plan); if (plan.folder === '/v/A') plan.fullMergeError = 'it failed'; } });
    app.addFolders(['/v/A', '/v/B']);
    await app.settle();
    await app.startSeries();
    assert.deepEqual(states(app), ['failed', 'done']);
    assert.equal(app.folders.items[0].note, 'it failed');
  });

  test('Stop, a wait for Google, and a missing setting do not start the next folder', async () => {
    for (const [what, error, wait] of [['stop', Object.assign(new Error('stopped'), { seriesStopped: true }), 0], ['wait', new Error('Google is busy'), 60000], ['setting', new Error('Choose a folder in Settings ➔ Voice.'), 0]]) {
      const { app, env } = makeApp({ disk: { '/v/A': 1, '/v/B': 1 }, dub: async () => { throw error; }, wait });
      app.addFolders(['/v/A', '/v/B']);
      await app.settle();
      await app.startSeries();
      assert.equal(env.log.length, 1, what);
      assert.equal(app.plan.folder, '/v/A', what);
    }
    // Stop in the last moments of a run that then ends without an error.
    const { app, env } = makeApp({ disk: { '/v/A': 1, '/v/B': 1 }, dub: async (plan, a) => { a.run.stopped = true; await finish(plan); } });
    app.addFolders(['/v/A', '/v/B']);
    await app.settle();
    await app.startSeries();
    assert.equal(env.log.length, 1);
  });

  test('without Hands-free the next folder waits for its button', async () => {
    const { app, env } = makeApp({ disk: { '/v/A': 1, '/v/B': 1 }, handsFree: false });
    app.addFolders(['/v/A', '/v/B']);
    await app.settle();
    await app.startSeries();
    assert.equal(env.log.length, 1);
    await app.continueSeries({});
    assert.equal(env.log.length, 2);
  });

  test('tabs that are not the series\' own are never closed without asking', async () => {
    const { app, env } = makeApp({ disk: { '/v/A': 1, '/v/B': 1 }, dub: async (plan, a) => {
      await finish(plan);
      plan.lastDone = { index: 0, pieces: ['/v/A/1.mp4'] };
      a.projects = [{ videoFilePath: '/v/A/1.mp4' }, { videoFilePath: '/mine.mp4' }];
    } });
    env.answer = false;
    app.addFolders(['/v/A', '/v/B']);
    await app.settle();
    await app.startSeries();
    assert.equal(env.confirms.length, 1);
    assert.deepEqual(app.projects.map((p) => p.videoFilePath), ['/mine.mp4']);
    assert.equal(app.plan.folder, '/v/A', 'the list waits');
  });
});

describe('each folder keeps to itself', () => {
  test('character names learned in one series do not reach the next; the user\'s own stay', async () => {
    const seen = {};
    const { app } = makeApp({ disk: { '/v/A': 1, '/v/B': 1 }, dub: async (plan, a) => {
      seen[plan.folder] = a.readGlossary().map((g) => g.original);
      a.writeGlossary([...a.readGlossary(), { original: `name of ${plan.folder}` }]);
      await finish(plan);
    } });
    app.writeGlossary([{ original: 'mine' }]);
    app.addFolders(['/v/A', '/v/B']);
    await app.settle();
    await app.startSeries();
    assert.deepEqual(seen, { '/v/A': ['mine'], '/v/B': ['mine'] });
  });

  test('each is dubbed with its own Drama Style', async () => {
    const { app, env } = makeApp({ disk: { '/v/A': 1, '/v/B': 1, '/v/C': 1 } });
    app.addFolders(['/v/A', '/v/B', '/v/C']);
    await app.settle();
    app.folders.items[1].genre = 'historical';
    await app.startSeries();
    assert.deepEqual(env.log.map((l) => l.split(' / ')[1]), ['modern', 'historical', 'modern']);
  });
});

describe('the app closing', () => {
  test('the list and the folder being dubbed come back, and the rest is dubbed after it', async () => {
    const store = {};
    const disk = { '/v/A': 1, '/v/B': 1, '/v/C': 1 };
    const first = makeApp({ disk, store, dub: (plan) => (plan.folder === '/v/B' ? new Promise(() => { }) : finish(plan)) });
    first.app.addFolders(Object.keys(disk));
    await first.app.settle();
    first.app.startSeries(); // never ends: the app closes during B
    await first.app.settle();
    assert.equal(first.app.plan.folder, '/v/B');
    const { app, env } = makeApp({ disk, store });
    assert.equal(app.plan.folder, '/v/B');
    await app.continueSeries({ auto: true });
    assert.deepEqual(env.log.map((l) => l.split(' ').slice(0, 2).join(' ')), ['continue /v/B', 'start /v/C']);
    assert.deepEqual(states(app), ['done', 'done', 'done']);
  });

  test('closed between two folders: the next one is still to be started', async () => {
    const store = {};
    const disk = { '/v/A': 1, '/v/B': 1 };
    const first = makeApp({ disk, store });
    first.app.addFolders(Object.keys(disk));
    await first.app.settle();
    const saved = first.app.folders.items[0];
    saved.state = 'done';
    store.aiDubberSeriesFolders = JSON.stringify({ items: first.app.folders.items, goingOn: true });
    const { app, env } = makeApp({ disk, store });
    assert.equal(app.goingOn, true);
    await app.continueSeries({ auto: true });
    assert.deepEqual(env.log, ['start /v/B as B / modern']);
    assert.match(src, /else if \(goingOn && handsFree\(\) && \(!plan \|\| nothingLeft\(\)\) && nextFolder\(\)\) \{/);
  });
});

test('Start over keeps the other folders, Clear all old work forgets them', async () => {
  for (const keepList of [true, false]) {
    const { app } = makeApp({ disk: { '/v/A': 1, '/v/B': 1 }, dub: async () => { throw Object.assign(new Error('x'), { seriesStopped: true }); } });
    app.addFolders(['/v/A', '/v/B']);
    await app.settle();
    await app.startSeries();
    app.forgetPlan(keepList ? { keepList } : undefined);
    assert.deepEqual(app.folders.items.map((it) => it.folder), keepList ? ['/v/B'] : []);
  }
  assert.match(src, /forgetPlan\(\{ keepList: true \}\);\n\s+showNextWaiting\(\);/);
});

test('the window has the list, and the folder dialog allows several folders', () => {
  const html = read('frontend/index.html');
  assert.match(src, /isCurrent && !seriesRun && nothingLeft\(\)/, 'not done while its videos are being joined');
  for (const id of ['ds-queue', 'ds-queue-title', 'ds-queue-list', 'ds-queue-add', 'ds-queue-hint']) assert.match(html, new RegExp(`id="${id}"`));
  assert.ok(html.indexOf('js/series-queue.js') < html.indexOf('js/studio-main.js'), 'loaded before the code that uses it');
  assert.match(read('main.js'), /opts && opts\.multi === true \? \['multiSelections'\] : \[\]/);
});
