// Intro & Outro: one video clip joined before, and one after, every video export of every project.
// Kept as file paths in <file> (SHARED_DIR/branding.json, so the installed app and the one started
// from the repo use the same clips). render_service.js joins them inside the export itself, fitted
// to the export's size and frame rate, so they cost only their own seconds of encoding.
//
// An export asks for 'both' (the default), 'intro', 'outro' or 'none': Dub Whole Series joins a
// part's tabs into one video, so only its first tab gets the intro and only its last the outro.
// The paths only ever come from this file, never from an export request.
const fs = require('fs');
const path = require('path');

const SLOTS = ['intro', 'outro'];
// Longer than any intro; a whole episode picked by mistake is turned away.
const MAX_CLIP_SECONDS = 600;

function createBranding({ file, probe }) {
    function read() {
        try {
            const j = JSON.parse(fs.readFileSync(file, 'utf8'));
            return { intro: typeof j.intro === 'string' ? j.intro : null, outro: typeof j.outro === 'string' ? j.outro : null };
        } catch (e) {
            return { intro: null, outro: null }; // none yet, or unreadable (e.g. zeroed by a crash)
        }
    }

    function write(data) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
        fs.renameSync(tmp, file); // a reader never sees half a file
    }

    const describe = (p) => (p ? { path: p, name: path.basename(p), exists: fs.existsSync(p) } : null);

    function get() {
        const d = read();
        return { intro: describe(d.intro), outro: describe(d.outro) };
    }

    // Sets a slot to a clip (checked to be a usable video) or clears it (clip: null).
    async function set(slot, clip) {
        if (!SLOTS.includes(slot)) throw Object.assign(new Error('Unknown slot (intro or outro).'), { status: 400 });
        const d = read();
        if (!clip) {
            d[slot] = null;
            write(d);
            return get();
        }
        const p = path.resolve(String(clip));
        if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw Object.assign(new Error('That file is not there any more.'), { status: 400 });
        const info = await probe(p);
        if (!info || !info.videoStream) throw Object.assign(new Error(`"${path.basename(p)}" is not a video the app can read. Choose an MP4, MOV or similar clip.`), { status: 400 });
        if (!(info.duration > 0)) throw Object.assign(new Error(`Could not read how long "${path.basename(p)}" is.`), { status: 400 });
        if (info.duration > MAX_CLIP_SECONDS) throw Object.assign(new Error(`"${path.basename(p)}" is ${Math.round(info.duration / 60)} minutes long - an ${slot} can be up to ${MAX_CLIP_SECONDS / 60} minutes.`), { status: 400 });
        d[slot] = p;
        write(d);
        return get();
    }

    // The clips this export gets. which: 'both' | 'intro' | 'outro' | 'none'. A clip that is set
    // but gone is left out and named in `missing` (the export goes on without it).
    function forRender(which = 'both') {
        const want = ['intro', 'outro', 'none'].includes(which) ? which : 'both';
        const d = read();
        const out = { introPath: null, outroPath: null, missing: [] };
        for (const slot of SLOTS) {
            if (want === 'none' || (want !== 'both' && want !== slot) || !d[slot]) continue;
            if (fs.existsSync(d[slot])) out[`${slot}Path`] = d[slot];
            else out.missing.push(`${slot} (${path.basename(d[slot])})`);
        }
        return out;
    }

    return { get, set, forRender };
}

module.exports = { createBranding, MAX_CLIP_SECONDS };
