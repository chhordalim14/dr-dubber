// Video rendering pipeline (color adjustments, flips, audio tracks,
// subtitles, BGM ducking). Thin HTTP wrapper around
// render_service.js's renderVideo/cancelRender/getRenderProgress.
// Extracted verbatim out of server.js. Mounted at /api.
const express = require('express');
const fs = require('fs');
const path = require('path');
const { resolveLocalFilePath, EXPORTS_DIR, STORAGE_BASE } = require('../lib/paths');
const { isNetworkPath, safeOutputFileName, VIDEO_EXTS } = require('../lib/security');
const { EMBED_EXTS } = require('../lib/embed-cover');
const { logoCopyPlan } = require('../lib/logo-copy');

// A 1080 x 1920 JPEG at quality 0.92 is well under 2 MB; this only stops a runaway request.
const COVER_MAX_BYTES = 20 * 1024 * 1024;
// A Dub Whole Series cover waits here (series-<id>.jpg) until the series' full video is made.
const COVERS_DIR = path.join(STORAGE_BASE, 'covers');
// A JPEG by its first bytes (a cover sent or kept for the first frame).
const isJpegFile = (file) => {
    try {
        const fd = fs.openSync(file, 'r');
        const b = Buffer.alloc(3);
        try { fs.readSync(fd, b, 0, 3, 0); } finally { fs.closeSync(fd); }
        return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    } catch (e) { return false; }
};
const stashFile = (id) => {
    const safe = String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
    return safe ? path.join(COVERS_DIR, `series-${safe}.jpg`) : null;
};

// Exports at once, by default. Measured 2026-11-08 (7.6-min tab, NVENC): 1 alone 119 s, 2 side by
// side 90 s each, 3 87 s each - two is where the gain is. A small PC does one (lib/pc-profile.js).
const MAX_RENDERS = 2;
// A new export waits while a subtitle search runs (render_service.js: they slow each other down
// many times over), but never longer than this - a search that hangs must not stop the exports.
const SEARCH_HOLD_MAX_MS = 20 * 60 * 1000;

module.exports = function createRenderRouter({
    upload, renderVideo, cancelRender, getRenderProgress, audioRepair,
    renderingCount = () => (getRenderProgress().status === 'rendering' ? 1 : 0),
    renderingOutputs = () => [],
    searchBusy = () => false,
    maxRenders = () => MAX_RENDERS,
    // Why an export should wait for free RAM now (lib/memory-guard.js holdReason), or null.
    memoryHold = () => null,
    now = () => Date.now(),
    // Intro & Outro clips (lib/branding.js); null: none.
    branding = null,
    // (video, coverJpegFile) -> Promise<{ ms }>: the cover put inside the video (lib/embed-cover.js).
    embedCover = null,
    // (video, coverJpegFile, attach) -> Promise<{ ms, headSec }>: the cover on the video's first
    // frames, only its start encoded again (lib/cover-frame.js coverHead); attach: also inside it.
    coverHead = null,
}) {
    const router = express.Router();

    // Intro & Outro (its own page; lib/branding.js): the clip library, the presets, the active one.
    const brandingRoute = (fn) => async (req, res) => {
        if (!branding) return res.status(500).json({ success: false, error: 'Intro & Outro is not available.' });
        try {
            res.json({ success: true, ...(await fn(req.body || {})) });
        } catch (e) {
            res.status(e.status || 500).json({ success: false, error: e.message });
        }
    };
    router.get('/branding', (req, res) => {
        res.json({ success: true, ...(branding ? branding.get() : { clips: [], presets: [], active: null }) });
    });
    // { paths: [file] }: added to the library.
    router.post('/branding/clips', express.json(), brandingRoute(async ({ paths }) => {
        const list = (Array.isArray(paths) ? paths : [paths]).slice(0, 50).map((p) => resolveLocalFilePath(p)).filter(Boolean);
        if (!list.length) throw Object.assign(new Error('That file cannot be used.'), { status: 400 });
        return branding.addClips(list);
    }));
    router.post('/branding/clips/remove', express.json(), brandingRoute(({ id }) => branding.removeClip(String(id || ''))));
    // { id?, name, items: [{ clipId, place, at }] }: a new preset (no id) or a changed one.
    router.post('/branding/presets', express.json({ limit: '1mb' }), brandingRoute((body) => branding.savePreset(body)));
    router.post('/branding/presets/remove', express.json(), brandingRoute(({ id }) => branding.deletePreset(String(id || ''))));
    // Sponsor banner: { path } -> its size, length and background colour; { path, key } -> a
    // preview with that colour removed (a WebM the page plays through /api/audio).
    router.post('/branding/banner-inspect', express.json(), brandingRoute(({ path: p }) => {
        const file = resolveLocalFilePath(p);
        if (!file) throw Object.assign(new Error('That file cannot be used.'), { status: 400 });
        return branding.inspectBanner(file);
    }));
    router.post('/branding/banner-preview', express.json(), brandingRoute(({ path: p, key }) => {
        const file = resolveLocalFilePath(p);
        if (!file) throw Object.assign(new Error('That file cannot be used.'), { status: 400 });
        return branding.bannerPreview(file, key);
    }));
    // { id: preset or null }: what exports use when they don't name one.
    router.post('/branding/active', express.json(), brandingRoute(({ id }) => branding.setActive(id ? String(id) : null)));
    // Renders the server took but hasn't started yet (it checks the video's own audio first),
    // by token. They count as going: a page whose request was lost on the way (see
    // /render-progress) must wait for its own, not send it again - two renders of one file.
    const pendingRenders = new Map();
    // When each held export first asked (by its token, else its output file).
    const heldSince = new Map();

    router.post('/render', upload.any(), async (req, res) => {
        // Disable HTTP timeout for long render operations
        req.setTimeout(0);
        res.setTimeout(0);

        let renderOpts = { ...req.body };
        if (req.body.data) {
            try {
                const parsed = JSON.parse(req.body.data);
                renderOpts = { ...renderOpts, ...parsed };
            } catch (e) { }
        }

        // The cover for the first frame, sent with the export: gone once the render is over, or
        // with the answer when the render never starts (a busy server answers 409 and the page
        // sends it again, each time with a new copy).
        const coverUpload = (req.files || []).find((f) => f.fieldname === 'coverFrame') || null;
        let coverHandedOver = false;
        const dropCoverUpload = () => { if (coverUpload) fs.unlink(coverUpload.path, () => { }); };
        res.on('close', () => { if (!coverHandedOver) dropCoverUpload(); });

        // 1. Resolve uploaded video file or explicit path
        const uploadedVideo = (req.files || []).find(f => f.fieldname === 'videoFile' || f.fieldname === 'video');
        let videoPath = resolveLocalFilePath(renderOpts.videoPath || renderOpts.filePath || renderOpts.videoFilePath || renderOpts.sourceFilePath || (uploadedVideo ? uploadedVideo.path : null));

        const isAudioOnly = renderOpts.audioOnly === true || renderOpts.audioOnly === 'true';

        // If video export, require a valid source video
        if (!isAudioOnly) {
            if (!videoPath || !fs.existsSync(videoPath)) {
                return res.status(400).json({ success: false, error: 'Source video not found' });
            }
        }

        // Up to MAX_RENDERS at once; the page waits and sends again when all are busy.
        const renderToken = renderOpts.renderToken ? String(renderOpts.renderToken).slice(0, 64) : null;
        // A subtitle search is running: the export waits its turn (the page asks again shortly).
        const holdKey = renderToken || String(renderOpts.outputFileName || renderOpts.outputPath || '');
        if (searchBusy()) {
            const since = heldSince.get(holdKey) || now();
            heldSince.set(holdKey, since);
            if (now() - since < SEARCH_HOLD_MAX_MS) {
                return res.status(409).json({ success: false, held: 'search', error: 'Waiting for the subtitle search to finish.' });
            }
        }
        // Short of free RAM while another job of ours runs: wait for it (same 20-minute ceiling).
        const lowMemory = memoryHold();
        if (lowMemory) {
            const since = heldSince.get(holdKey) || now();
            heldSince.set(holdKey, since);
            if (now() - since < SEARCH_HOLD_MAX_MS) {
                return res.status(409).json({ success: false, held: 'memory', error: `Waiting for free memory (${lowMemory.freeMB} MB free).` });
            }
        }
        heldSince.delete(holdKey);
        for (const [k, t] of heldSince) if (now() - t > 2 * SEARCH_HOLD_MAX_MS) heldSince.delete(k);
        const renderCap = Math.max(1, Number(maxRenders()) || MAX_RENDERS);
        if (renderingCount() + pendingRenders.size >= renderCap
            || (renderToken && (pendingRenders.has(renderToken) || getRenderProgress(renderToken).status === 'rendering'))) {
            return res.status(409).json({ success: false, error: 'A render is already in progress. Wait for it to finish or cancel it first.' });
        }

        // 2. Resolve BGM file or explicit path
        const uploadedBgm = (req.files || []).find(f => f.fieldname === 'bgmFile' || f.fieldname === 'bgm');
        let bgmPath = resolveLocalFilePath(renderOpts.bgmPath || renderOpts.bgmTrack?.serverPath || (uploadedBgm ? uploadedBgm.path : null));
        const bgmVolume = renderOpts.bgmVolume !== undefined ? parseFloat(renderOpts.bgmVolume) : (renderOpts.bgmTrack?.volume !== undefined ? parseFloat(renderOpts.bgmTrack.volume) : 0.5);
        const bgmStart = renderOpts.bgmStart !== undefined ? parseFloat(renderOpts.bgmStart) : (renderOpts.bgmTrack?.start !== undefined ? parseFloat(renderOpts.bgmTrack.start) : 0) || 0;
        const bgmFadeIn = renderOpts.bgmFadeIn !== undefined ? parseFloat(renderOpts.bgmFadeIn) : (renderOpts.bgmTrack?.fadeIn !== undefined ? parseFloat(renderOpts.bgmTrack.fadeIn) : 0) || 0;
        const bgmFadeOut = renderOpts.bgmFadeOut !== undefined ? parseFloat(renderOpts.bgmFadeOut) : (renderOpts.bgmTrack?.fadeOut !== undefined ? parseFloat(renderOpts.bgmTrack.fadeOut) : 0) || 0;

        // 3. Resolve imported audio files and audioTracks / subtitles
        const importedAudioFiles = (req.files || []).filter(f => f.fieldname === 'importedAudioFiles');
        const rawAudioTracks = renderOpts.audioTracks || renderOpts.subtitles || [];
        const resolvedAudioTracks = rawAudioTracks.map(track => {
            let filePath = track.file || track.audioPath || track.url;
            if (typeof filePath === 'string') {
                const importMatch = filePath.match(/^__imported__:(\d+)$/);
                if (importMatch) {
                    const idx = parseInt(importMatch[1], 10);
                    if (importedAudioFiles[idx]) {
                        filePath = importedAudioFiles[idx].path;
                    }
                } else {
                    filePath = resolveLocalFilePath(filePath);
                }
            }
            return {
                ...track,
                file: filePath,
                audioPath: filePath,
                start: track.start !== undefined ? parseFloat(track.start) : (track.audioStart !== undefined ? parseFloat(track.audioStart) : (track.textStart !== undefined ? parseFloat(track.textStart) : (track.startTime !== undefined ? parseFloat(track.startTime) : 0))),
                duration: track.duration ? parseFloat(track.duration) : undefined,
                volume: track.volume !== undefined ? parseFloat(track.volume) : 1.0,
                speed: track.speed !== undefined ? parseFloat(track.speed) : 1.0,
                pitch: track.pitch !== undefined ? parseFloat(track.pitch) : 0,
                sourceOffset: track.sourceOffset ? parseFloat(track.sourceOffset) : 0
            };
        });

        // 4. Resolve output folder and file name
        renderOpts.audioFormat = renderOpts.audioFormat === 'wav' ? 'wav' : 'mp3';
        const ext = isAudioOnly ? renderOpts.audioFormat : 'mp4';
        const baseName = videoPath ? path.basename(videoPath, path.extname(videoPath)) : `audio_${Date.now()}`;
        const defaultOutputName = isAudioOnly ? `${baseName}_Dubbed.${ext}` : `${baseName}_DR_Dubbed.mp4`;
        // The page sends a bare file name: keep it one name with the right extension
        // so it can't point outside the export folder or at a non-media file.
        const finalName = safeOutputFileName(renderOpts.outputFileName || defaultOutputName, [`.${ext}`], defaultOutputName);
        const targetFolder = (renderOpts.exportPath && !isNetworkPath(renderOpts.exportPath)) ? renderOpts.exportPath : EXPORTS_DIR;

        try {
            if (!fs.existsSync(targetFolder)) {
                fs.mkdirSync(targetFolder, { recursive: true });
            }
        } catch (e) {
            console.error('[Render] Could not create export folder:', targetFolder, e);
        }
        const outputPath = (renderOpts.outputPath && !isNetworkPath(renderOpts.outputPath) && path.extname(renderOpts.outputPath).toLowerCase() === `.${ext}`)
            ? renderOpts.outputPath
            : path.join(targetFolder, finalName);

        const shouldShowSubs = renderOpts.showSubtitles !== undefined
            ? (renderOpts.showSubtitles === true || renderOpts.showSubtitles === 'true')
            : (renderOpts.burnSubtitles === true || renderOpts.burnSubtitles === 'true');

        // Only when the video's own audio is actually mixed in (same rule as render_service):
        // checking/repairing a 2-hour track for a muted or audio-only export is wasted time.
        // The same file already being written by the other export: both would break it.
        const sameFile = (p) => path.resolve(p).toLowerCase() === path.resolve(outputPath).toLowerCase();
        if (renderingOutputs().some(sameFile) || [...pendingRenders.values()].some((p) => sameFile(p.outputPath))) {
            return res.status(409).json({ success: false, error: 'This file is already being exported. Wait for it to finish or cancel it first.' });
        }
        const pendingKey = renderToken || `p_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        pendingRenders.set(pendingKey, { token: renderToken, outputPath });
        let originalAudioPath = null;
        try {
            originalAudioPath = (videoPath && !isAudioOnly && !(renderOpts.isOriginalAudioMuted !== undefined ? renderOpts.isOriginalAudioMuted : (renderOpts.muteOriginal !== undefined ? renderOpts.muteOriginal : true)))
                ? (await audioRepair.getAudioSource(videoPath).catch(() => ({ path: videoPath }))).path : null;
        } finally {
            pendingRenders.delete(pendingKey); // renderVideo takes over in this same tick (it marks its job first)
        }

        // Intro & Outro, from the saved setting only (an Audio Only export has no picture to join).
        // renderOpts.lineup (Dub Whole Series, a tab of a joined video): { preset, before, after,
        // offset, prev, sponsorTotal (a whole-series video's length) }, or { preset, logoOnly: true } (its logo-only copy: the logo, no clips or
        // banner); renderOpts.introOutro: the same from an export queued before presets.
        const lineup = renderOpts.lineup && typeof renderOpts.lineup === 'object' ? renderOpts.lineup : {};
        const clips = (branding && !isAudioOnly)
            ? await branding.forRender({
                preset: typeof lineup.preset === 'string' ? lineup.preset : undefined,
                before: lineup.before !== false,
                after: lineup.after !== false,
                offset: lineup.offset,
                prev: (Array.isArray(lineup.prev) ? lineup.prev : []).map((p) => resolveLocalFilePath(p)).filter(Boolean),
                which: renderOpts.introOutro,
                logoOnly: lineup.logoOnly === true,
                sponsorTotal: lineup.sponsorTotal,
            }).catch((e) => {
                console.warn(`[Render] Intro & Outro could not be read, exported without it: ${e.message}`);
                return null;
            })
            : null;
        const brandLineup = clips ? { before: clips.before, inserts: clips.inserts, after: clips.after, partOfJoin: !!lineup.joined } : null;
        const missingClips = clips ? clips.missing : [];
        if (missingClips.length) console.warn(`[Render] Intro & Outro clip not found, exported without it: ${missingClips.join(', ')}`);
        // The preset's logo, over the dubbed video (every tab of a joined video gets it).
        const brandLogo = clips ? clips.logo : null;
        const missingLogo = clips ? clips.missingLogo : null;
        if (missingLogo) console.warn(`[Render] Intro & Outro logo not found, exported without it: ${missingLogo}`);
        // The preset's sponsor banner, looping over the whole dubbed video; bannerAt: where this
        // tab starts in a joined video (the loop goes on across the tabs).
        const brandBanner = clips && clips.banner ? { ...clips.banner, at: clips.bannerAt || 0 } : null;
        const missingBanner = clips ? clips.missingBanner : null;
        if (missingBanner) console.warn(`[Render] Intro & Outro sponsor banner not found, exported without it: ${missingBanner}`);

        // The cover as the video's first frames (render_service.js coverFrameFilters): the tab's
        // cover sent with the export (a JPEG file, field "coverFrame"), or a series cover kept in
        // the app's storage (renderOpts.coverFrameStash: the first tab of a joined series video).
        // Not a JPEG, or not there: exported without it.
        let coverFrame = null;
        if (!isAudioOnly) {
            const file = coverUpload ? coverUpload.path : (renderOpts.coverFrameStash ? stashFile(renderOpts.coverFrameStash) : null);
            if (file && isJpegFile(file)) coverFrame = { path: file };
            else if (file) console.warn('[Render] The cover for the first frame is not a JPEG or not there: exported without it.');
        }

        // Dub Whole Series' logo-only copy of a tab whose export is finished (renderOpts.copyOf:
        // { path, lineup, bgmPath, coverFrameStash } of that export, sent by the page only when
        // every other setting of the two is the same). Same picture: made from the export
        // (lib/logo-copy.js) - its file copied, or its picture with this copy's own sound.
        let reuseVideoFrom = null;
        const copyOf = renderOpts.copyOf && typeof renderOpts.copyOf === 'object' ? renderOpts.copyOf : null;
        if (copyOf && lineup.logoOnly === true && !isAudioOnly && clips && branding) {
            const src = typeof copyOf.path === 'string' ? resolveLocalFilePath(copyOf.path) : null;
            const srcOk = !!src && !isNetworkPath(src) && path.extname(src).toLowerCase() === '.mp4'
                && path.resolve(src).toLowerCase() !== path.resolve(outputPath).toLowerCase() && fs.existsSync(src);
            if (srcOk) {
                const ml = copyOf.lineup && typeof copyOf.lineup === 'object' ? copyOf.lineup : {};
                const main = await branding.forRender({
                    preset: typeof ml.preset === 'string' ? ml.preset : undefined,
                    before: ml.before !== false,
                    after: ml.after !== false,
                    offset: ml.offset,
                    prev: (Array.isArray(ml.prev) ? ml.prev : []).map((p) => resolveLocalFilePath(p)).filter(Boolean),
                    which: renderOpts.introOutro,
                    sponsorTotal: ml.sponsorTotal,
                }).catch(() => null);
                const copyBgm = typeof copyOf.bgmPath === 'string' && copyOf.bgmPath ? resolveLocalFilePath(copyOf.bgmPath) : null;
                const plan = logoCopyPlan({
                    main,
                    copy: clips,
                    tabLength: parseFloat(renderOpts.videoDuration || renderOpts.duration) || 0,
                    sameCover: !coverUpload && (copyOf.coverFrameStash || null) === (renderOpts.coverFrameStash || null),
                    sameSound: (copyBgm || null) === (bgmPath || null),
                });
                if (plan === 'file') {
                    const t0 = Date.now();
                    const temp = `${outputPath}.${process.pid}.${Date.now()}.part`;
                    try {
                        // A clone on APFS (no time, no space); a plain copy elsewhere.
                        fs.copyFileSync(src, temp, fs.constants.COPYFILE_FICLONE);
                        fs.renameSync(temp, outputPath);
                        console.log(`[Render] Finished ${path.basename(outputPath)}: the same picture and sound as ${path.basename(src)}, copied in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
                        const warnings = missingLogo ? [`Exported without the logo "${missingLogo}": the image is not there any more. Choose it again in Intro & Outro.`] : [];
                        return res.json({ success: true, message: 'Render completed successfully', outputPath, madeFrom: 'file', ...(warnings.length ? { warning: warnings.join(' ') } : {}) });
                    } catch (e) {
                        try { fs.unlinkSync(temp); } catch (_) { }
                        console.warn(`[Render] Copying ${path.basename(src)} failed (${e.message}): rendering the logo-only copy instead.`);
                    }
                } else if (plan === 'video') reuseVideoFrom = src;
            }
        }

        // 5. Run render and wait for completion
        coverHandedOver = true;
        renderVideo({
            ...renderOpts,
            videoPath,
            audioOnly: isAudioOnly,
            audioFormat: renderOpts.audioFormat || 'mp3',
            audioTracks: resolvedAudioTracks,
            subtitles: Array.isArray(renderOpts.subtitles) ? renderOpts.subtitles : (Array.isArray(renderOpts.audioTracks) ? renderOpts.audioTracks : resolvedAudioTracks),
            srtContent: renderOpts.srtContent,
            showSubtitles: shouldShowSubs,
            burnSubtitles: shouldShowSubs,
            bgmPath,
            bgmVolume,
            bgmStart,
            bgmFadeIn,
            bgmFadeOut,
            duration: renderOpts.duration || renderOpts.videoDuration,
            videoDuration: renderOpts.videoDuration || renderOpts.duration,
            blurBoxes: Array.isArray(renderOpts.blurBoxes) ? renderOpts.blurBoxes : [],
            freeTexts: Array.isArray(renderOpts.freeTexts) ? renderOpts.freeTexts : [],
            videoPan: renderOpts.videoPan,
            videoZoom: renderOpts.videoZoom,
            videoScaleX: renderOpts.videoScaleX,
            videoScaleY: renderOpts.videoScaleY,
            encoder: renderOpts.encoder || (renderOpts.renderEngine === 'cpu' ? 'libx264' : 'auto'),
            duckingEnabled: renderOpts.duckingEnabled !== undefined
                ? (renderOpts.duckingEnabled === true || renderOpts.duckingEnabled === 'true' || renderOpts.duckingEnabled === 1 || renderOpts.duckingEnabled === '1')
                : true,
            duckingDepth: renderOpts.duckingDepth || 'standard',
            dialogueMastering: renderOpts.dialogueMastering === undefined ? true : !(renderOpts.dialogueMastering === false || renderOpts.dialogueMastering === 'false' || renderOpts.dialogueMastering === 0 || renderOpts.dialogueMastering === '0'),
            normalizeLoudness: renderOpts.normalizeLoudness === undefined ? true : !(renderOpts.normalizeLoudness === false || renderOpts.normalizeLoudness === 'false' || renderOpts.normalizeLoudness === 0 || renderOpts.normalizeLoudness === '0'),
            originalAudioPath,
            // Set after ...renderOpts: a request's own clip paths are never used.
            introPath: null,
            outroPath: null,
            brandLineup,
            brandLogo,
            brandBanner,
            coverFrame,
            reuseVideoFrom,
            outputPath
        },
        (progress, eta) => { },
        (outputFile, info = {}) => {
            dropCoverUpload();
            if (!res.headersSent) {
                const warnings = [...(info.warnings || [])];
                if (missingClips.length) warnings.unshift(`Exported without ${missingClips.map((n) => `"${n}"`).join(' and ')}: the clip is not there any more. Add it again in Intro & Outro.`);
                if (missingLogo) warnings.unshift(`Exported without the logo "${missingLogo}": the image is not there any more. Choose it again in Intro & Outro.`);
                if (missingBanner) warnings.unshift(`Exported without the sponsor banner "${missingBanner}": the video is not there any more. Choose it again in Intro & Outro.`);
                res.json({ success: true, message: 'Render completed successfully', outputPath: outputFile, ...(info.madeFrom ? { madeFrom: info.madeFrom } : {}), ...(warnings.length ? { warning: warnings.join(' ') } : {}) });
            }
        },
        (err) => {
            dropCoverUpload();
            if (!res.headersSent) {
                res.status(500).json({ success: false, error: err.message || 'Render failed' });
            }
        });
    });

    // A video's cover (js/cover-maker.js: a 9:16 JPEG drawn in the page) saved as
    // "<name>_cover.jpg": beside an exported video ({ outputPath }) or in a folder ({ folder, name }).
    // Only a JPEG, only into a folder that exists (never a network share), only a .jpg name.
    // A series cover: { stash: id } keeps it in the app's storage; { fromStash: id } (instead of
    // image) copies that one beside the video.
    router.post('/save-cover', (req, res) => {
        const { outputPath, folder, name, image, stash, fromStash } = req.body || {};
        const fail = (msg) => res.status(400).json({ success: false, error: msg });
        let jpeg;
        if (fromStash) {
            const src = stashFile(fromStash);
            try { jpeg = src && fs.readFileSync(src); } catch (e) { jpeg = null; }
            if (!jpeg) return fail('The series cover is not there any more. Make it again in Dub Whole Series ➔ Cover.');
        } else {
            const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(typeof image === 'string' ? image : '');
            if (!m) return fail('The cover is not a JPEG picture.');
            jpeg = Buffer.from(m[1], 'base64');
        }
        if (jpeg.length < 3 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) return fail('The cover is not a JPEG picture.');
        if (jpeg.length > COVER_MAX_BYTES) return fail('The cover picture is too big.');

        let dir, fileName;
        if (stash) {
            const file = stashFile(stash);
            if (!file) return fail('The series cover has no name.');
            try { fs.mkdirSync(COVERS_DIR, { recursive: true }); } catch (e) { }
            dir = COVERS_DIR;
            fileName = path.basename(file);
        } else if (typeof outputPath === 'string' && outputPath) {
            // Beside an exported video: that video must be there.
            if (isNetworkPath(outputPath) || !path.isAbsolute(outputPath) || !VIDEO_EXTS.has(path.extname(outputPath).toLowerCase())) return fail('The exported video is not on this computer.');
            try { if (!fs.statSync(outputPath).isFile()) return fail('The exported video is not there.'); } catch (e) { return fail('The exported video is not there.'); }
            dir = path.dirname(outputPath);
            fileName = safeOutputFileName(`${path.basename(outputPath, path.extname(outputPath))}_cover.jpg`, ['.jpg'], 'video_cover.jpg');
        } else {
            if (typeof folder !== 'string' || !folder || isNetworkPath(folder) || !path.isAbsolute(folder)) return fail('Choose a folder on this computer for the cover.');
            try { if (!fs.statSync(folder).isDirectory()) return fail('The folder for the cover is not there.'); } catch (e) { return fail('The folder for the cover is not there.'); }
            dir = folder;
            fileName = safeOutputFileName(name || 'video_cover.jpg', ['.jpg'], 'video_cover.jpg');
        }

        const target = path.join(dir, fileName);
        const temp = `${target}.${process.pid}.${Date.now()}.part`;
        try {
            fs.writeFileSync(temp, jpeg);
            fs.renameSync(temp, target); // a cover open in a viewer is never left half-written
        } catch (e) {
            try { fs.unlinkSync(temp); } catch (_) { }
            console.error('[Cover] Could not save', target, e.message);
            return res.status(500).json({ success: false, error: `Could not save the cover: ${e.message}` });
        }
        res.json({ success: true, path: target });
    });

    // A series cover ({ fromStash: id }) put inside the series' full video ({ outputPath }) as its
    // thumbnail, after the full video is made (studio-main.js saveSeriesCover). No re-encoding.
    const embedding = new Set(); // videos being done now: a second ask for one waits its turn out
    router.post('/embed-cover', async (req, res) => {
        const { outputPath, fromStash } = req.body || {};
        const fail = (msg, status = 400) => res.status(status).json({ success: false, error: msg });
        if (!embedCover) return fail('Putting a cover inside a video is not available.');
        const cover = stashFile(fromStash);
        if (!cover || !fs.existsSync(cover)) return fail('The series cover is not there any more. Import it again in Dub Whole Series ➔ Cover.');
        if (typeof outputPath !== 'string' || !outputPath || isNetworkPath(outputPath) || !path.isAbsolute(outputPath)) return fail('The full video is not on this computer.');
        if (!EMBED_EXTS.has(path.extname(outputPath).toLowerCase())) return fail('Only an MP4 or MOV video can carry a cover inside it.');
        try { if (!fs.statSync(outputPath).isFile()) return fail('The full video is not there.'); } catch (e) { return fail('The full video is not there.'); }
        if (embedding.has(outputPath)) return fail('The cover is already being put inside this video.', 409);
        embedding.add(outputPath);
        try {
            const { ms } = await embedCover(outputPath, cover);
            console.log(`[Cover] Put inside ${path.basename(outputPath)} as its thumbnail in ${(ms / 1000).toFixed(1)} s`);
            res.json({ success: true, path: outputPath, ms });
        } catch (e) {
            console.warn('[Cover] Could not put the cover inside', outputPath, e.message);
            fail(`Could not put the cover inside the video: ${e.message}`, 500);
        } finally {
            embedding.delete(outputPath);
        }
    });

    // A series cover ({ fromStash: id }) on the first frames of a piece of the logo-only full video
    // split under 4 GB ({ outputPath }), which starts at an episode with no cover; attach: the
    // cover inside it as its thumbnail too, in the same copy (studio-main.js splitLogoCopy).
    router.post('/cover-first-frame', async (req, res) => {
        const { outputPath, fromStash, attach } = req.body || {};
        const fail = (msg, status = 400) => res.status(status).json({ success: false, error: msg });
        if (!coverHead) return fail('Putting a cover on the first frame is not available.');
        const cover = stashFile(fromStash);
        if (!cover || !isJpegFile(cover)) return fail('The series cover is not there any more. Import it again in Dub Whole Series ➔ Cover.');
        if (typeof outputPath !== 'string' || !outputPath || isNetworkPath(outputPath) || !path.isAbsolute(outputPath)) return fail('The video is not on this computer.');
        if (!EMBED_EXTS.has(path.extname(outputPath).toLowerCase())) return fail('Only an MP4 or MOV video can have the cover put on its first frame.');
        try { if (!fs.statSync(outputPath).isFile()) return fail('The video is not there.'); } catch (e) { return fail('The video is not there.'); }
        if (embedding.has(outputPath)) return fail('The cover is already being put on this video.', 409);
        embedding.add(outputPath);
        try {
            const { ms, headSec } = await coverHead(outputPath, cover, attach === true);
            console.log(`[Cover] On the first frames of ${path.basename(outputPath)} (its first ${headSec.toFixed(1)} s encoded again${attach === true ? ', and inside it' : ''}) in ${(ms / 1000).toFixed(1)} s`);
            res.json({ success: true, path: outputPath, ms, attached: attach === true });
        } catch (e) {
            console.warn('[Cover] Could not put the cover on the first frame of', outputPath, e.message);
            fail(`Could not put the cover on the first frame: ${e.message}`, 500);
        } finally {
            embedding.delete(outputPath);
        }
    });

    router.get('/render-progress', (req, res) => {
        // ?token=: that render (two can run at once); none: the one started last, as before.
        const token = req.query && req.query.token ? String(req.query.token).slice(0, 64) : null;
        const pending = token ? (pendingRenders.get(token) || null) : [...pendingRenders.values()].pop();
        const progress = pending ? { status: 'rendering', progress: 0, eta: 'Calculating...', token: pending.token } : getRenderProgress(token);
        res.json({
            status: progress.status === 'rendering' ? 'processing' : progress.status,
            percent: progress.progress,
            eta: progress.eta,
            error: progress.error,
            outputFile: progress.outputFile,
            token: progress.token || null
        });
    });

    router.post('/cancel-render', (req, res) => {
        const token = (req.body && req.body.token) || (req.query && req.query.token) || null;
        const ok = cancelRender(token ? String(token) : undefined);
        res.json({ success: ok });
    });

    return router;
};
