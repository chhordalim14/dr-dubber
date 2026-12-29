// Dub Whole Series, hands-free: the real export code of frontend/js/studio-main.js - the series
// side (exportAndContinue and its helpers, and what happens to a lost export when the app
// starts) and the render queue side (renderSeriesItems) - run against a fake render queue and
// fake parts. A finished part renders while the next part is dubbed; exports stay in order.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'studio-main.js'), 'utf8');
const cut = (from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  return a > 0 && b > a ? src.slice(a, b) : null;
};
const loadBlock = cut('      // Hands-free exports of this session:', '      // Remembered settings.');
const exportBlock = cut('      // Hands-free: export each finished part through', '      async function startBackgroundJoin(indices) {');
const renderBlock = cut('        const renderSeriesItems = async (items) => {', '        window.seriesRenderApi = {');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Waits until cond() is true. Tests that press Stop at a given moment wait for that moment
// instead of sleeping a fixed time: on a busy machine (the whole suite at once, or CI)
// Windows timers wake 15 ms or more late, and the moment would already have passed.
const waitFor = async (cond, what, ms = 10000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting until ' + what);
    await sleep(1);
  }
};
const renderingNow = (env, tab) => env.renderQueue.some((i) => i.tab === tab && i.status === 'running');

// parts: how many parts the series has; part 1 is dubbed and its 3 tabs are open (as at the
// app start, so not marked autoExport: that would be an export lost when the app closed).
// outcome(item): 'done' or 'error' for one render of a queue item ({ tab, tries }).
// merge: "Join into one video" is on; joinError: the join of every part fails with it.
// tabsOpen: false - the app was just opened again, no tab is open. checkpoints: the server's
// series checkpoints ({ key: data }); files: the exported videos on disk (paths).
function makeSeries({ parts = 3, outcome = () => 'done', renderMs = 10, dubMs = 15, plan = null, merge = false, joinError = null, scope = 'part', tabsOpen = true, checkpoints = {}, files = [] } = {}) {
  const env = { log: [], toasts: [], saves: 0, renderQueue: [], joins: [], checkpoints, ckDeleted: [] };
  const tabsOf = (k) => [1, 2, 3].map((t) => ({ name: `part${k + 1}_tab${t}` }));
  plan = plan || {
    outDir: 'D:\\out',
    seriesName: 'Show',
    parts: Array.from({ length: parts }, (_, k) => (k === 0 ? { status: 'done' } : { status: 'joined' })),
    lastDone: { index: 0 },
  };
  const projects = plan.lastDone && tabsOpen ? tabsOf(plan.lastDone.index) : [];
  const factory = new Function('env', 'plan', 'projects', 'tabsOf', 'outcome', 'renderMs', 'dubMs', 'sleep', 'merge', 'joinError', 'scope', 'files', `
    const savePlan = () => { env.saves++; env.saved = JSON.parse(JSON.stringify(plan)); };
    const render = () => { };
    const setLabel = () => { };
    const showToast = (m, type) => env.toasts.push({ m, type });
    const modal = { classList: { remove: () => { }, contains: () => true } };
    let seriesRun = { stopped: false };
    const stoppedError = () => Object.assign(new Error('stopped'), { seriesStopped: true });
    const checkStop = () => { if (!seriesRun || seriesRun.stopped) throw stoppedError(); };
    const handsFree = () => true;
    const workedText = () => 'in 1:00 of work'; // the series' working time (shown in the last toast)
    const nextPartIndex = () => plan.parts.findIndex((p) => p.status === 'joined');
    const joiningIndices = () => [];
    const partsToJoin = () => [];
    const ensureNextPartJoined = async () => { };
    const startBackgroundJoin = async () => { };
    // Join Episodes' server side, for "Join into one video".
    const API = 'api';
    const dirOf = (p) => p.slice(0, p.lastIndexOf('/'));
    // The app's export folder setting (seriesExportDir): unset, so the series keeps its parts' folder.
    let exportPath = '';
    const pathJoin = (...p) => p.join('/');
    const mergeWanted = () => merge;
    const mergeScope = () => scope;
    const brandPreset = () => ''; // Intro & Outro: the preset Export Settings uses
    // Cover (js/series-cover.js): saved once the series is exported (beside the full video).
    const saveSeriesCover = async () => { env.log.push('save cover' + (plan.fullMerged ? ' beside ' + plan.fullMerged : '')); };
    // "Name the folder and videos after the title" (tests/series-title-name.test.js): last.
    const renameToTitle = async () => { env.log.push('name after title'); };
    // The logo-only full video over 4 GB split into pieces (tests/split-under-size.test.js): after the naming.
    const splitLogoCopy = async () => { env.log.push('split logo'); };
    const logoFullName = () => plan.fullMergedLogo.split('/').pop();
    // "Delete the joined and split working files" (off unless the test turns it on).
    const cleanWorkingWanted = () => !!env.clean;
    const keepFullOnlyWanted = () => !!env.keepFullOnly;
    // "Also make a logo-only full video" (off unless the test turns it on); a logo-only copy's queue item.
    const logoCopyWanted = () => !!env.logoCopy && merge && scope === 'series';
    const isLogoCopy = (it) => !!it?.config?.lineup?.logoOnly;
    const logoKeepMusicWanted = () => logoCopyWanted() && !!env.logoKeepMusic;
    const postJson = async (url, body) => {
      if (/delete-working/.test(url)) {
        env.deleted = (env.deleted || []).concat(body.paths);
        env.log.push('delete working files');
        return { success: true, deleted: body.paths.length, freed: body.paths.length * 1e9, refused: 0 };
      }
      if (/delete-part-exports/.test(url)) {
        env.partExportsDeleted = (env.partExportsDeleted || []).concat({ paths: body.paths, keepFile: body.keepFile });
        env.log.push('delete part exports');
        return { success: true, deleted: body.paths.length, freed: body.paths.length * 5e8, refused: 0 };
      }
      env.joins.push(body);
      env.log.push('join part' + body.partNumbers[0] + (body.fileName ? ' ' + body.fileName : ''));
      return { success: true, jobId: String(env.joins.length - 1) };
    };
    const getJson = async (url) => {
      await sleep(renderMs);
      const body = env.joins[Number(decodeURIComponent(url.split('jobId=')[1]))];
      const err = env.joinError !== undefined ? env.joinError : joinError; // env.joinError: changed mid-test
      return err
        ? { success: true, status: 'finished_with_errors', parts: [{ status: 'error', error: err }] }
        : { success: true, status: 'done', parts: [{ status: 'done', percent: 100, outPath: body.outDir + '/' + (body.fileName ? body.fileName : body.seriesName + '_part0' + body.partNumbers[0]) + '.mp4' }] };
    };
    const closeProjectTab = (k) => { env.log.push('close ' + projects[k].name); projects.splice(k, 1); };
    // Dubbing a part: its tabs open, it takes a while, then it is done (like the real runPart).
    const runPart = async (i) => {
      env.log.push('dub part' + (i + 1));
      projects.push(...tabsOf(i));
      plan.current = i;
      await sleep(dubMs);
      checkStop();
      plan.current = null;
      plan.parts[i].status = 'done';
      plan.parts[i].autoExport = true;
      plan.lastDone = { index: i };
      savePlan();
    };

    // The render queue as the app runs it: two items at once, in queue order; a part asking while a
    // run is going joins it (queueWanted); Stop cancels what hasn't finished.
    const renderQueue = env.renderQueue;
    let queueRunning = false, queueStops = 0, queueStopRequested = false, queueWorkers = 0;
    const queueWanted = new Set();
    const cancelItemRender = async (item) => { item._stopRequested = true; };
    // The server: cancel-render, and the series checkpoints (backend/routes/series-checkpoint.js).
    const fetch = async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      const answer = (data) => ({ json: async () => data });
      if (/series-checkpoint\\/files-exist/.test(url)) return answer({ success: true, exists: body.paths.map((p) => files.includes(p)) });
      if (/series-checkpoint\\/delete/.test(url)) { env.ckDeleted.push(...body.keys); body.keys.forEach((k) => delete env.checkpoints[k]); return answer({ success: true }); }
      if (/series-checkpoint\\?key=/.test(url)) return answer({ success: true, data: env.checkpoints[decodeURIComponent(url.split('key=')[1])] || null });
      if (/series-checkpoint$/.test(url)) { env.checkpoints[body.key] = body.data; return answer({ success: true }); }
    };
    const renderQueueList = () => { };
    const updateQueueBadge = () => { };
    const queueWorker = async () => {
      for (;;) {
        const item = queueStopRequested ? null : renderQueue.find((i) => i.status === 'pending' && queueWanted.has(i));
        if (!item) {
          queueWorkers--;
          if (queueWorkers === 0) { queueRunning = false; queueStopRequested = false; queueWanted.clear(); }
          return;
        }
        item.status = 'running';
        item._stopRequested = false;
        item.tries = (item.tries || 0) + 1;
        const tab = item.tab || item.projectLabel; // a queue item made from a checkpoint has no fake tab
        env.log.push('render ' + tab);
        await sleep(renderMs);
        item.status = queueStopRequested || item._stopRequested ? 'cancelled' : outcome(item);
        if (item.status === 'done') item.outputPath = 'D:/out/' + tab + '.mp4';
      }
    };
    const runRenderQueue = async (only) => {
      while (queueRunning && queueStopRequested) await sleep(1);
      const asked = renderQueue.filter((i) => i.status === 'pending' && (!only || only.has(i)));
      if (!asked.length) return;
      asked.forEach((i) => queueWanted.add(i));
      if (!queueRunning) { queueRunning = true; queueStopRequested = false; }
      const start = Math.min(2, renderQueue.filter((i) => i.status === 'pending' && queueWanted.has(i)).length) - queueWorkers;
      for (let k = 0; k < start; k++) { queueWorkers++; queueWorker(); }
      while (asked.some((i) => i.status === 'pending' || i.status === 'running')) await sleep(1);
    };
    const stopRenderQueue = async () => {
      if (!queueRunning) return;
      queueStopRequested = true;
      queueStops++;
      renderQueue.forEach((i) => { if (i.status === 'pending') i.status = 'cancelled'; });
      queueWanted.clear();
    };
    ${renderBlock}
    const window = { seriesRenderApi: {
      queueAllTabs: (tag, pieces, dir, logoCopies) => {
        // logoCopies: each tab's logo-only copy right after it (as the real queueAllTabsForSeries).
        const items = projects.flatMap((p) => [
          { status: 'pending', tab: p.name, tag, projectLabel: p.name, config: { outputFileName: p.name + '.mp4' } },
          ...(logoCopies ? [{ status: 'pending', tab: p.name + '_logo', tag, projectLabel: p.name, config: { outputFileName: p.name + '_logo.mp4', lineup: { logoOnly: true } } }] : []),
        ]);
        env.log.push('queue ' + tag);
        renderQueue.push(...items);
        return items;
      },
      renderItems: renderSeriesItems,
      stop: stopRenderQueue,
      stops: () => queueStops,
      stopItems: stopSeriesItems, // the real one (in renderBlock)
      restoreItems: restoreSeriesItems, // the real one (in renderBlock)
    } };

    let stopSeriesBackgroundExport = () => { };
    ${loadBlock}
    ${exportBlock}
    return {
      exportAndContinue, runPart, retryMerges, mergesToRetry, wholeToRetry, lostNote: () => lostExportsNote,
      restoreLostExports, unfinishedExports,
      stop: () => { seriesRun.stopped = true; stopSeriesBackgroundExport(); }, // the series' Stop
      stopQueue: () => stopRenderQueue(), // the render queue's own Stop button
      newRun: () => { seriesRun = { stopped: false }; },
    };
  `);
  const api = factory(env, plan, projects, tabsOf, outcome, renderMs, dubMs, sleep, merge, joinError, scope, files);
  return { env, plan, projects, api };
}

const firstIndex = (log, re) => log.findIndex((l) => re.test(l));
const lastIndex = (log, re) => log.length - 1 - [...log].reverse().findIndex((l) => re.test(l));

describe('Dub Whole Series hands-free export', () => {
  test('the blocks are found in the source', () => {
    assert.ok(loadBlock && exportBlock && renderBlock, 'markers moved - update this test');
  });

  test('each part renders while the next part is dubbed; exports stay in part order; all exported', async () => {
    const { env, plan, api } = makeSeries({ parts: 3 });
    await api.exportAndContinue();
    const { log } = env;
    // Part 2 is being dubbed before part 1's last tab has rendered.
    assert.ok(firstIndex(log, /^dub part2/) < lastIndex(log, /^render part1_/), log.join('\n'));
    // Part 1's tabs were closed (they are in the queue) before part 2 opened.
    assert.ok(lastIndex(log, /^close part1_/) < firstIndex(log, /^dub part2/));
    // Exports start in part order (two render at once, but part 1's tabs are taken first).
    assert.ok(lastIndex(log, /^render part1_/) < firstIndex(log, /^render part2_/));
    assert.ok(lastIndex(log, /^render part2_/) < firstIndex(log, /^render part3_/));
    assert.ok(plan.parts.every((p) => p.status === 'done' && p.exported));
    assert.equal(env.renderQueue.length, 9);
    assert.ok(env.renderQueue.every((i) => i.status === 'done' && i.tries === 1));
    assert.ok(env.toasts.some((t) => /All 3 parts are dubbed and exported/.test(t.m)));
    assert.ok(env.saved.parts.every((p) => p.exported), 'saved for the next app start');
    assert.equal(env.joins.length, 0, '"Join into one video" is off');
  });

  test('Join into one video: each exported part\'s tab videos are joined in tab order; the last toast waits for it', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, merge: true });
    await api.exportAndContinue();
    assert.equal(env.joins.length, 2);
    assert.deepEqual(env.joins[0].parts, [['D:/out/part1_tab1.mp4', 'D:/out/part1_tab2.mp4', 'D:/out/part1_tab3.mp4']]);
    assert.deepEqual(env.joins[0].partNumbers, [1]);
    assert.equal(env.joins[0].outDir, 'D:/out');
    assert.equal(env.joins[0].seriesName, 'Show_Dubbed');
    assert.ok(lastIndex(env.log, /^render part1_/) < firstIndex(env.log, /^join part1/), 'joined only once every tab is exported');
    assert.deepEqual(plan.parts.map((p) => p.merged), ['D:/out/Show_Dubbed_part01.mp4', 'D:/out/Show_Dubbed_part02.mp4']);
    assert.ok(env.toasts.some((t) => /All 2 parts are dubbed and exported \(2 joined into one video each\)/.test(t.m)));
  });

  test('Join into one video fails: a warning, the part stays exported and the series goes on', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, merge: true, joinError: 'disk full' });
    await api.exportAndContinue();
    assert.ok(plan.parts.every((p) => p.exported && !p.merged && p.mergeError === 'disk full'));
    assert.ok(env.toasts.some((t) => t.type === 'warning' && /Part 1: its tabs could not be joined into one video \(disk full\)/.test(t.m)));
    assert.ok(env.toasts.some((t) => /All 2 parts are dubbed and exported ✓/.test(t.m)));
  });

  test('one video for the whole series: no join per part, one join of every tab in order after the last part', async () => {
    const { env, plan, api } = makeSeries({ parts: 3, merge: true, scope: 'series' });
    await api.exportAndContinue();
    assert.equal(env.joins.length, 1, 'one join, not one per part');
    const tabs = (k) => [1, 2, 3].map((t) => 'D:/out/part' + k + '_tab' + t + '.mp4');
    assert.deepEqual(env.joins[0].parts, [[...tabs(1), ...tabs(2), ...tabs(3)]]);
    assert.equal(env.joins[0].fileName, 'Show_Dubbed_full');
    assert.ok(lastIndex(env.log, /^render part3_/) < firstIndex(env.log, /^join /), 'joined once the last part is exported');
    assert.equal(plan.fullMerged, 'D:/out/Show_Dubbed_full.mp4');
    assert.ok(plan.parts.every((p) => !p.merged), 'no per-part videos');
    assert.deepEqual(env.saved.parts.map((p) => p.outputs.length), [3, 3, 3], "each part's videos kept in the plan (an app restart)");
    assert.ok(env.toasts.some((t) => /All 3 parts are dubbed and exported, joined into one video: Show_Dubbed_full\.mp4 ✓ in 1:00 of work$/.test(t.m)));
    // ^ how long the whole series took to make, in the last message
    assert.ok(env.log.includes('save cover beside D:/out/Show_Dubbed_full.mp4'), 'the series cover goes beside the full video');
    assert.ok(env.log.indexOf('name after title') > env.log.indexOf('save cover beside D:/out/Show_Dubbed_full.mp4'), 'named after the title last, with the cover saved');
    assert.ok(firstIndex(env.log, /^save cover/) > firstIndex(env.log, /^join /), 'once the full video is made');
  });

  test('whole series: a failed join warns, and Continue joins it again without rendering', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, merge: true, scope: 'series', joinError: 'disk full' });
    await api.exportAndContinue();
    assert.equal(plan.fullMergeError, 'disk full');
    assert.ok(env.toasts.some((t) => t.type === 'warning' && /The whole series could not be joined into one video \(disk full\)/.test(t.m)));
    assert.equal(api.wholeToRetry(), true);
    env.joinError = null;
    await api.retryMerges();
    assert.equal(plan.fullMerged, 'D:/out/Show_Dubbed_full.mp4');
    assert.equal(api.wholeToRetry(), false);
    assert.ok(env.log.includes('save cover beside D:/out/Show_Dubbed_full.mp4'), 'Continue saves the cover once the full video is joined');
    assert.equal(env.log.filter((l) => /^render /.test(l)).length, 6, 'the tabs are not rendered again');
  });

  test('"Delete the working files": only once every part is exported and the whole series joined', async () => {
    const work = (k) => [`D:/Show/DR Dubber Joined/Show_part0${k + 1}.mp4`, `D:/Show/DR Dubber Joined/DR Dubber Split/Show_part0${k + 1}_part01.mp4`];
    const { env, plan, api } = makeSeries({ parts: 2, merge: true, scope: 'series', joinError: 'disk full' });
    plan.parts.forEach((p, k) => { p.workFiles = work(k); });
    env.clean = true;
    await api.exportAndContinue();
    assert.equal(env.deleted, undefined, 'the join failed: the parts are kept to join again');
    env.joinError = null;
    await api.retryMerges();
    assert.deepEqual(env.deleted, [...work(0), ...work(1)]);
    assert.ok(lastIndex(env.log, /^join /) < firstIndex(env.log, /^delete working files$/), 'deleted after the join');
    assert.equal(plan.cleaned, true);
    assert.ok(env.toasts.some((t) => /Deleted 4 working file\(s\) - 3\.7 GB freed/.test(t.m)));
  });

  test('"Delete the working files" off (the default): nothing is deleted', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, merge: true, scope: 'series' });
    plan.parts.forEach((p, k) => { p.workFiles = [`D:/Show/DR Dubber Joined/Show_part0${k + 1}.mp4`]; });
    await api.exportAndContinue();
    assert.ok(plan.fullMerged);
    assert.equal(env.deleted, undefined);
    assert.equal(env.partExportsDeleted, undefined);
  });

  test('"Keep only the joined full video": removes part exports only after Show_Dubbed_full.mp4 succeeds', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, merge: true, scope: 'series', joinError: 'disk full' });
    env.keepFullOnly = true;
    await api.exportAndContinue();
    assert.equal(env.partExportsDeleted, undefined, 'join failed: part exports stay for Continue');
    env.joinError = null;
    await api.retryMerges();
    assert.equal(plan.fullMerged, 'D:/out/Show_Dubbed_full.mp4');
    assert.equal(plan.partsCleaned, true);
    assert.equal(env.partExportsDeleted.length, 1);
    assert.equal(env.partExportsDeleted[0].keepFile, 'D:/out/Show_Dubbed_full.mp4');
    assert.equal(env.partExportsDeleted[0].paths.length, 6);
    assert.ok(lastIndex(env.log, /^join /) < firstIndex(env.log, /^delete part exports$/));
    assert.ok(env.toasts.some((t) => /Kept Show_Dubbed_full\.mp4 and removed 6 part video\(s\)/.test(t.m)));
  });

  test('"Also make a logo-only full video": each tab twice, two full videos, the copies with only the logo', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, merge: true, scope: 'series' });
    env.logoCopy = true;
    env.keepFullOnly = true;
    await api.exportAndContinue();
    const renders = env.log.filter((l) => /^render /.test(l));
    assert.equal(renders.length, 12, '6 tabs, each with its logo-only copy');
    // The copies: the preset's logo only. The exports: placed in the joined video without the copies.
    const copies = env.renderQueue.filter((i) => i.config.lineup?.logoOnly);
    assert.equal(copies.length, 6);
    assert.ok(copies.every((i) => i.config.lineup.logoOnly === true && !('before' in i.config.lineup) && !('joined' in i.config.lineup)));
    const main = env.renderQueue.filter((i) => !i.config.lineup?.logoOnly);
    assert.deepEqual(main.map((i) => [i.config.lineup.before, i.config.lineup.after]), [[true, false], [false, false], [false, false], [false, false], [false, false], [false, true]], 'before clips on the first tab, after clips on the last');
    assert.deepEqual(main[2].config.lineup.prev, [], 'a fake tab has no video path; no copy is counted as an earlier tab');
    // Two joins after the last part: the exports, then the copies, each in tab order.
    const full = env.joins.filter((j) => /_Dubbed_full/.test(j.fileName || ''));
    assert.deepEqual(full.map((j) => j.fileName), ['Show_Dubbed_full', 'Show_Dubbed_full_logo']);
    assert.deepEqual(full[0].parts[0], [1, 2].flatMap((k) => [1, 2, 3].map((t) => `D:/out/part${k}_tab${t}.mp4`)));
    assert.deepEqual(full[1].parts[0], [1, 2].flatMap((k) => [1, 2, 3].map((t) => `D:/out/part${k}_tab${t}_logo.mp4`)));
    assert.equal(plan.fullMerged, 'D:/out/Show_Dubbed_full.mp4');
    assert.equal(plan.fullMergedLogo, 'D:/out/Show_Dubbed_full_logo.mp4');
    assert.deepEqual(plan.parts.map((p) => p.outputs.length), [3, 3], 'the copies are not part of the exports');
    // "Keep only the joined full video": the exports go beside the full one as soon as it is
    // joined - before the logo-only join, which needs their space (2026-12-10: it ran out of disk
    // with them still there) - and the copies beside the logo-only video after it.
    assert.deepEqual(env.partExportsDeleted.map((d) => [d.keepFile, d.paths.length]), [['D:/out/Show_Dubbed_full.mp4', 6], ['D:/out/Show_Dubbed_full_logo.mp4', 6]]);
    assert.ok(env.partExportsDeleted[0].paths.every((p) => !p.endsWith('_logo.mp4')));
    assert.ok(env.partExportsDeleted[1].paths.every((p) => p.endsWith('_logo.mp4')));
    const logoJoin = env.log.findIndex((l) => /^join .*_logo/.test(l));
    assert.ok(logoJoin > 0 && firstIndex(env.log, /^delete part exports$/) < logoJoin, `the exports deleted before the logo-only join: ${env.log.join(' | ')}`);
    assert.ok(lastIndex(env.log, /^join /) < firstIndex(env.log, /^save cover/), 'the cover after both joins');
    assert.ok(firstIndex(env.log, /^name after title$/) < firstIndex(env.log, /^split logo$/), 'split under 4 GB last, once the files have their names');
    assert.ok(env.toasts.some((t) => /Show_Dubbed_full\.mp4 \(and Show_Dubbed_full_logo\.mp4, logo only\)/.test(t.m)));
    assert.equal(api.wholeToRetry(), false);
  });

  test('logo-only full video: its join failing warns, and Continue joins only it again', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, merge: true, scope: 'series' });
    env.logoCopy = true;
    // The full video joins; the copy's join hits a full disk.
    Object.defineProperty(env, 'joinError', { configurable: true, get: () => (env.joins.at(-1)?.fileName === 'Show_Dubbed_full_logo' ? 'disk full' : null) });
    await api.exportAndContinue();
    assert.equal(plan.fullMerged, 'D:/out/Show_Dubbed_full.mp4');
    assert.equal(plan.fullMergedLogo, undefined);
    assert.ok(env.toasts.some((t) => t.type === 'warning' && /logo-only full video could not be joined \(disk full\)/.test(t.m)));
    assert.equal(api.wholeToRetry(), true);
    delete env.joinError;
    const joinsBefore = env.joins.length;
    await api.retryMerges();
    assert.deepEqual(env.joins.slice(joinsBefore).map((j) => j.fileName), ['Show_Dubbed_full_logo'], 'the full video is not joined again');
    assert.equal(plan.fullMergedLogo, 'D:/out/Show_Dubbed_full_logo.mp4');
    assert.equal(env.log.filter((l) => /^render /.test(l)).length, 12, 'nothing rendered again');
  });

  test('the real queueAllTabsForSeries: a logo-only copy after each video tab, none for an audio tab, never twice', () => {
    const block = cut('        const SERIES_AUDIO_FILE_RE', '        // Renders a hands-free part\'s queue items');
    assert.ok(block, 'markers moved - update this test');
    const projects = [{ file: { name: 'ep1.mp4' }, videoFilePath: 'D:/ep1.mp4' }, { file: { name: 'ep2.mp3' }, videoFilePath: 'D:/ep2.mp3' }];
    const renderQueue = [];
    const q = new Function('projects', 'renderQueue', `
      const saveCurrentProjectState = () => { }; const updateQueueBadge = () => { }; const renderQueueList = () => { };
      const targetLanguage = 'Khmer';
      const buildConfigSnapshot = (proj, fileName) => ({ config: { outputFileName: fileName, videoFilePath: proj.videoFilePath } });
      ${block} return queueAllTabsForSeries;`)(projects, renderQueue);
    const items = q('tag1', null, 'D:/out', true);
    assert.deepEqual(items.map((i) => [i.config.outputFileName, !!i.config.lineup?.logoOnly, i.config.exportPath]), [
      ['ep1_Khmer_Dubbed.mp4', false, 'D:/out'],
      ['ep1_Khmer_Dubbed_logo.mp4', true, 'D:/out'],
      ['ep2_Khmer_Dubbed.mp3', false, 'D:/out'],
    ]);
    assert.deepEqual(q('tag1', null, 'D:/out', true), items, 'asked again (a retry): the same items');
    assert.equal(renderQueue.length, 3);
    assert.equal(q('tag2', null, null, false).length, 2, 'without copies: one item per tab');
  });

  test('the real queueAllTabsForSeries: "Keep the music in the logo-only video" gives only the logo copy the BGM from before Remove music', () => {
    const block = cut('        const SERIES_AUDIO_FILE_RE', '        // Renders a hands-free part\'s queue items');
    const projects = [
      { file: { name: 'ep1.mp4' }, videoFilePath: 'D:/ep1.mp4', bgmTrack: { file: 'D:/stems/sfx.wav', fullFile: 'D:/stems/full.wav' } },
      { file: { name: 'ep2.mp4' }, videoFilePath: 'D:/ep2.mp4', bgmTrack: { file: 'D:/stems/ep2.wav', fullFile: null } }, // Remove music was off
    ];
    const make = () => new Function('projects', 'renderQueue', `
      const saveCurrentProjectState = () => { }; const updateQueueBadge = () => { }; const renderQueueList = () => { };
      const targetLanguage = 'Khmer';
      const buildConfigSnapshot = (proj, fileName) => ({ config: { outputFileName: fileName, bgmTrack: { serverPath: proj.bgmTrack.file } } });
      ${block} return queueAllTabsForSeries;`)(projects, []);
    const bgm = (items) => items.map((i) => [i.config.outputFileName, i.config.bgmTrack.serverPath]);
    assert.deepEqual(bgm(make()('t', null, null, { keepMusic: true })), [
      ['ep1_Khmer_Dubbed.mp4', 'D:/stems/sfx.wav'],
      ['ep1_Khmer_Dubbed_logo.mp4', 'D:/stems/full.wav'],
      ['ep2_Khmer_Dubbed.mp4', 'D:/stems/ep2.wav'],
      ['ep2_Khmer_Dubbed_logo.mp4', 'D:/stems/ep2.wav'],
    ]);
    assert.deepEqual(bgm(make()('t', null, null, { keepMusic: false })).map((r) => r[1]),
      ['D:/stems/sfx.wav', 'D:/stems/sfx.wav', 'D:/stems/ep2.wav', 'D:/stems/ep2.wav'], 'off: the logo copy has the same BGM');
  });

  test('sponsors: the whole series\' length goes with every export of a whole-series video, not a per-part one', async () => {
    const plan = () => ({ outDir: 'D:\\out', seriesName: 'Show', lastDone: { index: 0 },
      parts: [{ status: 'done', duration: 3600 }, { status: 'joined', duration: 3000 }] });
    const whole = makeSeries({ merge: true, scope: 'series', plan: plan() });
    whole.env.logoCopy = true;
    await whole.api.exportAndContinue();
    const main = whole.env.renderQueue.filter((i) => !i.config.lineup?.logoOnly);
    assert.ok(main.length === 6 && main.every((i) => i.config.lineup.sponsorTotal === 6600), 'every tab: the full video is 1 h 50');
    assert.ok(whole.env.renderQueue.filter((i) => i.config.lineup?.logoOnly).every((i) => !('sponsorTotal' in i.config.lineup)), 'the logo-only copies: none');
    const perPart = makeSeries({ merge: true, scope: 'part', plan: plan() });
    await perPart.api.exportAndContinue();
    assert.ok(perPart.env.renderQueue.every((i) => !('sponsorTotal' in i.config.lineup)), 'one video per part: no sponsors');
  });

  test('logo-only copy off (the default): one export per tab, one full video', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, merge: true, scope: 'series' });
    await api.exportAndContinue();
    assert.equal(env.log.filter((l) => /^render /.test(l)).length, 6);
    assert.equal(env.renderQueue.filter((i) => i.config.lineup?.logoOnly).length, 0);
    assert.deepEqual(env.joins.filter((j) => j.fileName).map((j) => j.fileName), ['Show_Dubbed_full']);
    assert.equal(plan.fullMergedLogo, undefined);
    assert.equal(api.wholeToRetry(), false);
  });

  test('a join that failed after the last part: Continue joins it again (nothing else is left to do)', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, merge: true, joinError: 'disk full' });
    await api.exportAndContinue();
    assert.deepEqual(api.mergesToRetry(), [0, 1]);
    env.joinError = null; // space freed
    await api.retryMerges();
    assert.deepEqual(plan.parts.map((p) => p.merged), ['D:/out/Show_Dubbed_part01.mp4', 'D:/out/Show_Dubbed_part02.mp4']);
    assert.ok(plan.parts.every((p) => !p.mergeError));
    assert.deepEqual(api.mergesToRetry(), []);
    assert.ok(env.toasts.some((t) => /Part 1, 2 joined into one video ✓/.test(t.m)));
    assert.equal(env.log.filter((l) => /^render /.test(l)).length, 6, 'the tabs are not rendered again');
  });

  test('a tab that fails twice in the background is rendered again before the series is joined', async () => {
    const outcome = (item) => (item.tab === 'part1_tab2' && item.tries <= 2 ? 'error' : 'done');
    const { env, plan, api } = makeSeries({ parts: 2, outcome });
    await api.exportAndContinue();
    assert.ok(plan.parts.every((p) => p.exported));
    assert.equal(env.renderQueue.find((i) => i.tab === 'part1_tab2').tries, 3);
    assert.ok(env.toasts.some((t) => t.type === 'warning' && /Part 1: 2 of 3/.test(t.m) && /before the whole series is joined/.test(t.m)));
    // Part 2 did not wait for it: its tabs rendered before part 1's third try.
    assert.ok(firstIndex(env.log, /^render part2_/) < lastIndex(env.log, /^render part1_tab2/));
  });

  test('a tab that keeps failing does not hold up the next part; the series pauses before the join; Continue finishes both', async () => {
    let broken = true;
    const outcome = (item) => (item.tab === 'part1_tab2' && broken ? 'error' : 'done');
    const { env, plan, api } = makeSeries({ parts: 2, outcome });
    await assert.rejects(api.exportAndContinue(), /Part 1: 2 of 3 tab\(s\) exported \(1 failed\)/);
    assert.equal(plan.parts[0].exported, undefined);
    assert.equal(plan.parts[1].status, 'done');
    // Part 2 was dubbed and exported anyway (the failed tab of part 1 did not hold it up).
    assert.ok(plan.parts[1].exported, 'part 2 exported');
    assert.ok(firstIndex(env.log, /^render part2_/) >= 0);
    assert.equal(firstIndex(env.log, /^join series/), -1, 'not joined with a tab missing');

    broken = false; // fixed; Continue
    api.newRun();
    await api.exportAndContinue();
    assert.ok(plan.parts.every((p) => p.exported));
    assert.equal(env.renderQueue.filter((i) => i.status === 'done').length, 6);
  });

  test('Stop while the finished part renders: the render stops too; Continue renders only the rest', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, renderMs: 60, dubMs: 240 });
    const run = api.exportAndContinue();
    // Part 1's third tab is rendering (two render at once: 1 and 2 are done), part 2 is being dubbed.
    await waitFor(() => renderingNow(env, 'part1_tab3'), "part 1's third tab renders");
    api.stop();
    await assert.rejects(run, (e) => e.seriesStopped);
    const part1 = env.renderQueue.filter((i) => /^part1_/.test(i.tab));
    assert.ok(part1.some((i) => i.status === 'cancelled'), 'not rendered on after Stop');
    assert.equal(plan.parts[0].exported, undefined);

    // Continue: part 2 is dubbed again from where it stopped, then exports go on in order.
    const doneBefore = part1.filter((i) => i.status === 'done').map((i) => i.tab);
    api.newRun();
    await api.runPart(1);
    await api.exportAndContinue();
    assert.ok(plan.parts.every((p) => p.exported));
    assert.ok(part1.every((i) => i.status === 'done'));
    part1.filter((i) => doneBefore.includes(i.tab)).forEach((i) => assert.equal(i.tries, 1, `${i.tab} was already done: not rendered again`));
    assert.ok(part1.every((i) => i.tries <= 2), 'a stopped tab is rendered once more, no more');
  });

  test('the render queue\'s own Stop while the series waits: the series pauses instead of rendering it again', async () => {
    const { env, plan, api } = makeSeries({ parts: 2, renderMs: 60, dubMs: 300 });
    const run = api.exportAndContinue();
    // Part 2 is dubbed in background; part 1's third tab renders (two render at once: 1 and 2 are done).
    // Both waited for: tab 3 starts when the first of them is done, the other can be a moment behind.
    const done = (tab) => env.renderQueue.some((i) => i.tab === tab && i.status === 'done');
    await waitFor(() => renderingNow(env, 'part1_tab3') && done('part1_tab1') && done('part1_tab2'), "only part 1's third tab renders");
    await api.stopQueue();
    await assert.rejects(run, /Part 1's export was stopped \(2 of 3 tab\(s\) exported\)\. Press Continue to export the rest\./);
    const part1 = env.renderQueue.filter((i) => /^part1_/.test(i.tab));
    assert.ok(part1.every((i) => (i.tries || 0) <= 1), 'nothing rendered again after the Stop');
    assert.ok(part1.some((i) => i.status === 'cancelled'));
    assert.equal(plan.parts[0].exported, undefined);
    assert.equal(plan.parts[1].exported, undefined);

    api.newRun(); // Continue
    await api.exportAndContinue();
    assert.ok(plan.parts.every((p) => p.exported));
  });

  test('app closed while a part was exporting: the plan is kept as it was, Continue exports the rest', () => {
    const plan = {
      outDir: 'D:\\out',
      parts: [
        { status: 'done', autoExport: true, exported: true },
        { status: 'done', autoExport: true },
        { status: 'done' }, // finished without hands-free: the user's to export
        { status: 'joined' },
      ],
      lastDone: { index: 1 },
    };
    const { env, api } = makeSeries({ plan, tabsOpen: false });
    assert.equal(plan.parts[1].status, 'done', 'not dubbed again');
    assert.equal(plan.parts[1].autoExport, true);
    assert.deepEqual(plan.lastDone, { index: 1 });
    assert.match(api.lostNote(), /Part 2 wasn't fully exported when the app closed\. Continue exports the rest\./);
    assert.equal(env.saves, 0);
  });

  test('app closed mid-export: the queue comes back from its checkpoint; only the tabs not rendered are rendered', async () => {
    const plan = { outDir: 'D:\\out', parts: [{ status: 'done', autoExport: true }, { status: 'joined' }], lastDone: { index: 0 } };
    const item = (t, status, outputPath = null) => ({ status, outputPath, projectLabel: `part1_tab${t}`, seriesTag: 'D:\\out||part1', config: { outputFileName: `part1_tab${t}.mp4` } });
    const checkpoints = { series_0_part1_export: { part: 0, items: [item(1, 'done', 'D:/out/part1_tab1.mp4'), item(2, 'running'), item(3, 'pending')] } };
    const { env, api } = makeSeries({ plan, tabsOpen: false, checkpoints, files: ['D:/out/part1_tab1.mp4'] });
    await api.restoreLostExports();
    assert.deepEqual(api.unfinishedExports(), [0]);
    await api.exportAndContinue();
    assert.ok(!env.log.includes('render part1_tab1'), 'rendered before the app closed');
    for (const t of [2, 3]) assert.ok(env.log.includes(`render part1_tab${t}`), `tab ${t}`);
    assert.ok(plan.parts.every((p) => p.exported));
    assert.ok(firstIndex(env.log, /render part1_tab3/) < firstIndex(env.log, /render part2_/), 'part 1 is exported before part 2');
    assert.ok(env.ckDeleted.includes('series_0_part1_export') && env.ckDeleted.includes('series_0_part1_tabs'), "an exported part's checkpoints go");
  });

  test('a video the checkpoint says was rendered but that is not on disk is rendered again', async () => {
    const plan = { outDir: 'D:\\out', parts: [{ status: 'done', autoExport: true }], lastDone: { index: 0 } };
    const checkpoints = { series_0_part1_export: { part: 0, items: [{ status: 'done', outputPath: 'D:/out/gone.mp4', projectLabel: 'part1_tab1', config: { outputFileName: 'part1_tab1.mp4' } }] } };
    const { env, api } = makeSeries({ plan, tabsOpen: false, checkpoints, files: [] });
    await api.restoreLostExports();
    await api.exportAndContinue();
    assert.ok(env.log.includes('render part1_tab1'));
    assert.equal(plan.parts[0].exported, true);
  });

  test('without an export checkpoint nothing is restored (Continue dubs that part again)', async () => {
    const plan = { outDir: 'D:\\out', parts: [{ status: 'done', autoExport: true }, { status: 'joined' }], lastDone: { index: 0 } };
    const { api } = makeSeries({ plan, tabsOpen: false });
    await api.restoreLostExports();
    assert.deepEqual(api.unfinishedExports(), []);
  });

  test("a part's export queue is saved when queued, and goes once the part is exported", async () => {
    const { env, api } = makeSeries({ parts: 1 });
    const run = api.exportAndContinue();
    await sleep(1);
    const saved = env.checkpoints.series_0_part1_export;
    assert.equal(saved.part, 0);
    assert.deepEqual(saved.items.map((it) => it.projectLabel), ['part1_tab1', 'part1_tab2', 'part1_tab3']);
    await run;
    assert.equal(env.checkpoints.series_0_part1_export, undefined, 'deleted once exported');
  });

  test('a normal start leaves the plan alone', () => {
    const { env, api } = makeSeries({ parts: 3 });
    assert.equal(api.lostNote(), '');
    assert.equal(env.saves, 0);
  });
});
