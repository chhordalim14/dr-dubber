// "Split Movie" feature: one long movie -> ~30 minute parts, each dubbed as
// its own project. Thin wrapper around video_splitter.js's already-isolated
// service object. Extracted verbatim out of server.js.
const express = require('express');
const path = require('path');
const { resolveLocalFilePath } = require('../lib/paths');
const { isNetworkPath } = require('../lib/security');

const isLogoOnlyVideo = (file) => /_logo\.(?:mp4|mov|mkv|m4v)$/i.test(path.basename(String(file || '')));

module.exports = function createSplitRouter({ videoSplitter }) {
    const router = express.Router();

    router.post('/inspect', async (req, res) => {
        const file = resolveLocalFilePath((req.body || {}).file);
        if (!file) return res.json({ success: false, error: 'File not found' });
        try {
            res.json({ success: true, ...(await videoSplitter.inspect(file)) });
        } catch (e) {
            res.json({ success: false, error: e.message });
        }
    });

    router.post('/start', async (req, res) => {
        const { file, outDir, partCount, baseName } = req.body || {};
        const src = resolveLocalFilePath(file);
        if (!src) return res.json({ success: false, error: 'File not found' });
        if (!outDir || typeof outDir !== 'string' || isNetworkPath(outDir)) return res.json({ success: false, error: 'No output folder' });
        try {
            const jobId = await videoSplitter.start({ file: src, outDir, partCount, baseName });
            res.json({ success: true, jobId });
        } catch (e) {
            res.json({ success: false, error: e.message });
        }
    });

    // Dub Whole Series' logo-only full video over 4 GB: split into pieces under it, at episode
    // starts, beside it. deleteOriginal: the video goes once its pieces are checked.
    router.post('/under-size', async (req, res) => {
        const { file, deleteOriginal } = req.body || {};
        const src = resolveLocalFilePath(file);
        if (!src || isNetworkPath(src)) return res.json({ success: false, error: 'File not found' });
        // Only the logo-only full video (Name_Dubbed_full_logo.mp4, Title_logo.mp4 once named
        // after the title): the main full video, with its banner and sponsors, stays one file.
        if (!isLogoOnlyVideo(src)) return res.json({ success: false, error: 'Only the logo-only full video is split by size.' });
        try {
            const jobId = await videoSplitter.startUnderSize({ file: src, deleteOriginal: deleteOriginal === true });
            res.json({ success: true, jobId });
        } catch (e) {
            res.json({ success: false, error: e.message });
        }
    });

    router.get('/status', (req, res) => {
        const st = videoSplitter.status(String(req.query.jobId || ''));
        res.json(st ? { success: true, ...st } : { success: false, error: 'Unknown job' });
    });

    router.post('/cancel', (req, res) => {
        res.json({ success: videoSplitter.cancel(String((req.body || {}).jobId || '')) });
    });

    return router;
};
module.exports.isLogoOnlyVideo = isLogoOnlyVideo;
