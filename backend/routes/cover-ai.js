// Series cover: Khmer titles with AI (lib/cover-ai.js has the prompts): registered on the Gemini router, which
// passes in its key and request helpers. Mounted at /api.
//   GET  /cover-prompts   the default title and cover prompts
//   POST /cover-folder    { folder } -> { path: the poster picture in it or null, originalTitle: from its name }
//   POST /cover-titles    { posterPath, seriesName, originalTitle, story, prompt, apiKeys, model } -> 5 Khmer titles + the best
//   POST /cover-flow-prompt { title, notes, prompt } -> the cover prompt filled in, for Google Flow
// The cover picture itself is made in Google Flow and imported (frontend/js/series-cover.js).
const fs = require('fs');
const path = require('path');
const { isNetworkPath } = require('../lib/security');
const ai = require('../lib/cover-ai');

// A poster from this computer as { mimeType, data } (base64). Throws a message for the user.
function readPoster(p) {
    const fail = (msg) => { const e = new Error(msg); e.status = 400; throw e; };
    if (typeof p !== 'string' || !p || isNetworkPath(p) || !path.isAbsolute(p)) fail('Choose the poster picture first.');
    const mimeType = ai.IMAGE_MIME[path.extname(p).toLowerCase()];
    if (!mimeType) fail('The poster must be a JPG, PNG or WebP picture.');
    let st;
    try { st = fs.statSync(p); } catch (e) { fail('The poster picture is not there any more. Choose it again.'); }
    if (!st.isFile()) fail('The poster picture is not there any more. Choose it again.');
    if (st.size > ai.POSTER_MAX_BYTES) fail('The poster picture is too big (more than 15 MB).');
    return { mimeType, data: fs.readFileSync(p).toString('base64') };
}

// deps (from routes/gemini.js):
//   googleKeys(given)                        the Google API keys to use (no CodeCraft, no Gmail accounts)
//   generate(key, model, payload, signal)    one text request (executeGeminiGenerate's result)
//   withKeys(keys, call, signal)             geminiWithKeys: the key pool with retries
//   failure(res, result)                     geminiFailureResponse
function registerCoverAi(router, deps) {
    const abortOnClose = (res) => {
        const ctrl = new AbortController();
        res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
        return ctrl;
    };
    const sendError = (res, e) => {
        if (e && e.name === 'AbortError') return res.json({ success: false, error: 'CANCELLED' });
        res.status((e && e.status) || 500).json({ success: false, error: (e && e.message) || 'Something went wrong.' });
    };
    const noKeys = (res) => res.status(400).json({ success: false, error: 'INVALID_API_KEY', message: 'Add a Gemini API key in Settings ➔ API Keys. Title suggestions need Google\'s own API (CodeCraft and Gmail accounts can\'t send the poster).' });

    router.get('/cover-prompts', (req, res) => {
        res.json({ success: true, titlePrompt: ai.DEFAULT_TITLE_PROMPT, imagePrompt: ai.DEFAULT_IMAGE_PROMPT });
    });

    router.post('/cover-folder', (req, res) => {
        const folder = req.body && req.body.folder;
        if (typeof folder !== 'string' || !folder || isNetworkPath(folder) || !path.isAbsolute(folder)) return res.json({ success: true, path: null, originalTitle: '' });
        const originalTitle = ai.titleFromFolder(path.basename(folder));
        let files = [];
        try {
            files = fs.readdirSync(folder, { withFileTypes: true })
                .filter((d) => d.isFile() && !d.name.startsWith('.'))
                .map((d) => { try { return { name: d.name, size: fs.statSync(path.join(folder, d.name)).size }; } catch (e) { return null; } })
                .filter(Boolean);
        } catch (e) { return res.json({ success: true, path: null, originalTitle }); }
        const name = ai.pickPoster(files);
        res.json({ success: true, path: name ? path.join(folder, name) : null, originalTitle });
    });

    router.post('/cover-titles', async (req, res) => {
        const { posterPath, seriesName, originalTitle, story, prompt, apiKeys, model = 'gemini-3.8-flash' } = req.body || {};
        const keys = deps.googleKeys(Array.isArray(apiKeys) ? apiKeys : []);
        if (!keys.length) return noKeys(res);
        const ctrl = abortOnClose(res);
        try {
            const image = posterPath ? readPoster(posterPath) : null;
            if (!image && !String(story || '').trim() && !String(seriesName || '').trim() && !String(originalTitle || '').trim()) {
                return res.status(400).json({ success: false, error: 'Choose the poster picture first.' });
            }
            const payload = ai.buildTitleRequest({ prompt, seriesName, originalTitle, story, image });
            const out = await deps.withKeys(keys, async (key) => {
                const r = await deps.generate(key, model, payload, ctrl.signal);
                if (!r.success) return { ok: false, result: r };
                const parsed = ai.parseTitles(r.text);
                if (!parsed) return { ok: false, result: { status: 502, error: 'Gemini returned no titles. Please try again.' } };
                return { ok: true, parsed };
            }, ctrl.signal);
            if (!out.ok) return deps.failure(res, out.result);
            res.json({ success: true, ...out.parsed });
        } catch (e) {
            sendError(res, e);
        }
    });

    // The cover prompt with this series' title and notes in it, to paste into Google Flow.
    router.post('/cover-flow-prompt', (req, res) => {
        const { title, notes, prompt } = req.body || {};
        if (!String(title || '').trim()) return res.status(400).json({ success: false, error: 'Write the Khmer title first.' });
        res.json({ success: true, text: ai.buildImagePrompt(prompt, title, notes) });
    });
}

module.exports = { registerCoverAi, readPoster };
