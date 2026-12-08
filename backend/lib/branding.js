// Intro & Outro: video clips joined into every video export - before the video, at times inside
// it (the dub pauses for the clip and goes on after it), and after it.
//
// Kept in <file> (SHARED_DIR/branding.json, so the installed app and the one started from the
// repo use the same clips):
//   clips   - the library: every clip the user added ({ id, path, duration, width, height }).
//   presets - named lineups ("Channel A"): items { id, clipId, place: 'before'|'at'|'after', at }.
//             'before' and 'after' items play in list order; 'at' items play at their time (s)
//             of the dubbed video, the video cut there.
//             A preset can also carry a logo: { path, corner: 'tl'|'tr'|'bl'|'br', size: % of the
//             video's width, opacity: %, margin: % of the video's shorter side from the corner }
//             drawn over the dubbed video (not over the clips).
//   active  - the preset exports use when they don't name one (null: none).
// render_service.js joins the clips inside the export itself, fitted to the export's size and
// frame rate, so they cost only their own seconds of encoding.
//
// An export asks forRender() for its clips: Dub Whole Series joins a part's tabs into one video,
// so only its first tab gets the 'before' clips, only its last the 'after' clips, and each tab
// the 'at' clips whose time falls inside it (its offset: where it starts in the joined video).
// The paths only ever come from this file, never from an export request.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PLACES = ['before', 'at', 'after'];
// Longer than any intro; a whole episode picked by mistake is turned away.
const MAX_CLIP_SECONDS = 600;
const MAX_CLIPS = 200;
const MAX_PRESETS = 50;
const MAX_ITEMS = 60;
// Earlier tabs of a joined video an export may name to find its offset (Dub Whole Series).
const MAX_PREV = 400;
// Logo: a still image in a corner of the dubbed video.
const LOGO_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const LOGO_CORNERS = ['tl', 'tr', 'bl', 'br'];
const LOGO_MAX_BYTES = 20 * 1024 * 1024;
const LOGO_DEFAULTS = { corner: 'tr', size: 12, opacity: 85, margin: 10 };
const clampNum = (v, lo, hi, d) => (v !== null && v !== '' && Number.isFinite(+v) ? Math.min(hi, Math.max(lo, Math.round(+v))) : d);
// A saved logo in this version's shape (null: none). Size 4-40 % of the width, opacity 10-100 %,
// margin 0-25 % of the shorter side (a logo saved before margins were set gets the default).
const cleanLogo = (l) => (l && typeof l === 'object' && typeof l.path === 'string' && l.path ? {
    path: l.path,
    corner: LOGO_CORNERS.includes(l.corner) ? l.corner : LOGO_DEFAULTS.corner,
    size: clampNum(l.size, 4, 40, LOGO_DEFAULTS.size),
    opacity: clampNum(l.opacity, 10, 100, LOGO_DEFAULTS.opacity),
    margin: clampNum(l.margin, 0, 25, LOGO_DEFAULTS.margin),
} : null);

const newId = () => crypto.randomBytes(6).toString('hex');
const cleanName = (s, fallback) => String(s || '').replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || fallback;

function createBranding({ file, probe }) {
    // The saved data, in this version's shape. The first version kept one intro and one outro
    // ({ intro, outro } paths): that becomes the library and a "Default" preset.
    function read() {
        let j = null;
        try {
            j = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (e) {
            j = null; // none yet, or unreadable (e.g. zeroed by a crash)
        }
        if (!j || typeof j !== 'object') return { clips: [], presets: [], active: null };
        if (!Array.isArray(j.clips)) {
            const clips = [], items = [];
            for (const place of ['before', 'after']) {
                const p = place === 'before' ? j.intro : j.outro;
                if (typeof p !== 'string' || !p) continue;
                const clip = { id: newId(), path: p };
                clips.push(clip);
                items.push({ id: newId(), clipId: clip.id, place, at: 0 });
            }
            if (!clips.length) return { clips: [], presets: [], active: null };
            const preset = { id: newId(), name: 'Default', items };
            const moved = { clips, presets: [preset], active: preset.id };
            try { write(moved); } catch (e) { /* read-only: converted again next time */ }
            return moved;
        }
        const clips = j.clips.filter((c) => c && typeof c.id === 'string' && typeof c.path === 'string');
        const ids = new Set(clips.map((c) => c.id));
        const presets = (Array.isArray(j.presets) ? j.presets : []).filter((p) => p && typeof p.id === 'string').map((p) => ({
            id: p.id,
            name: cleanName(p.name, 'Preset'),
            items: (Array.isArray(p.items) ? p.items : []).filter((it) => it && ids.has(it.clipId) && PLACES.includes(it.place))
                .map((it) => ({ id: typeof it.id === 'string' ? it.id : newId(), clipId: it.clipId, place: it.place, at: Math.max(0, +it.at || 0) })),
            logo: cleanLogo(p.logo),
        }));
        const active = presets.some((p) => p.id === j.active) ? j.active : null;
        return { clips, presets, active };
    }

    function write(data) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 2, ...data }, null, 1), 'utf8');
        fs.renameSync(tmp, file); // a reader never sees half a file
    }

    const fail = (message, status = 400) => Object.assign(new Error(message), { status });

    // What the page shows: every clip (with whether it is still there), every preset, the active one.
    function get() {
        const d = read();
        return {
            clips: d.clips.map((c) => ({
                id: c.id, path: c.path, name: path.basename(c.path), exists: fs.existsSync(c.path),
                duration: c.duration || null, width: c.width || null, height: c.height || null,
            })),
            presets: d.presets.map((p) => ({
                ...p,
                logo: p.logo ? { ...p.logo, name: path.basename(p.logo.path), exists: fs.existsSync(p.logo.path) } : null,
            })),
            active: d.active,
        };
    }

    // A logo image checked to be usable: a PNG, JPG or WebP file that is there.
    function checkLogo(l) {
        const logo = cleanLogo(l);
        if (!logo) throw fail('Choose an image for the logo.');
        const p = path.resolve(logo.path);
        const name = path.basename(p);
        if (!LOGO_EXTS.has(path.extname(p).toLowerCase())) throw fail(`"${name}" is not a PNG, JPG or WebP image.`);
        let st = null;
        try { st = fs.statSync(p); } catch (e) { st = null; }
        if (!st || !st.isFile()) throw fail(`"${name}" is not there any more.`);
        if (st.size > LOGO_MAX_BYTES) throw fail(`"${name}" is over ${LOGO_MAX_BYTES / 1024 / 1024} MB - a logo should be a small image.`);
        return { ...logo, path: p };
    }

    // A clip checked to be a usable video: { duration, width, height }.
    async function checkClip(p) {
        if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw fail(`"${path.basename(p)}" is not there any more.`);
        const info = await probe(p);
        if (!info || !info.videoStream) throw fail(`"${path.basename(p)}" is not a video the app can read. Choose an MP4, MOV or similar clip.`);
        if (!(info.duration > 0)) throw fail(`Could not read how long "${path.basename(p)}" is.`);
        if (info.duration > MAX_CLIP_SECONDS) throw fail(`"${path.basename(p)}" is ${Math.round(info.duration / 60)} minutes long - a clip can be up to ${MAX_CLIP_SECONDS / 60} minutes.`);
        return { duration: +info.duration.toFixed(3), width: info.videoStream.width || null, height: info.videoStream.height || null };
    }

    // Adds videos to the library (one already in it is not added twice). Returns get() with
    // `added` (their ids, in the order given) and `errors` (one line per file turned away).
    async function addClips(paths) {
        const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string' && p);
        if (!list.length) throw fail('No clip given.');
        const d = read();
        const added = [], errors = [];
        for (const raw of list) {
            const p = path.resolve(raw);
            const known = d.clips.find((c) => path.resolve(c.path).toLowerCase() === p.toLowerCase());
            try {
                const info = await checkClip(p);
                if (known) {
                    Object.assign(known, info); // read again: the file may have been replaced
                    added.push(known.id);
                    continue;
                }
                if (d.clips.length >= MAX_CLIPS) throw fail(`The library holds up to ${MAX_CLIPS} clips.`);
                const clip = { id: newId(), path: p, ...info };
                d.clips.push(clip);
                added.push(clip.id);
            } catch (e) {
                errors.push(e.message);
            }
        }
        if (added.length) write(d);
        return { ...get(), added, errors };
    }

    // Removes a clip from the library and from every preset.
    function removeClip(id) {
        const d = read();
        if (!d.clips.some((c) => c.id === id)) throw fail('That clip is not in the library.', 404);
        d.clips = d.clips.filter((c) => c.id !== id);
        d.presets.forEach((p) => { p.items = p.items.filter((it) => it.clipId !== id); });
        write(d);
        return get();
    }

    // Creates (no id) or replaces a preset. The first preset made becomes the active one.
    // logo: { path, corner, size, opacity, margin } or null; left out: the preset keeps its logo.
    function savePreset({ id, name, items, logo } = {}) {
        const d = read();
        const ids = new Set(d.clips.map((c) => c.id));
        const list = Array.isArray(items) ? items : [];
        if (list.length > MAX_ITEMS) throw fail(`A preset holds up to ${MAX_ITEMS} clips.`);
        const clean = list.map((it) => {
            if (!it || !ids.has(it.clipId)) throw fail('A clip in the lineup is not in the library any more.');
            if (!PLACES.includes(it.place)) throw fail('Each clip goes before, at a time, or after.');
            const at = +it.at;
            if (it.place === 'at' && !(at > 0 && at < 24 * 3600)) throw fail('A clip placed inside the video needs a time after 0:00.');
            return { id: typeof it.id === 'string' && it.id ? it.id.slice(0, 32) : newId(), clipId: it.clipId, place: it.place, at: it.place === 'at' ? +at.toFixed(3) : 0 };
        });
        let preset = id ? d.presets.find((p) => p.id === id) : null;
        if (id && !preset) throw fail('That preset was deleted.', 404);
        if (!preset) {
            if (d.presets.length >= MAX_PRESETS) throw fail(`Up to ${MAX_PRESETS} presets can be kept.`);
            preset = { id: newId(), name: '', items: [] };
            d.presets.push(preset);
            if (!d.active) d.active = preset.id;
        }
        preset.name = cleanName(name, preset.name || `Preset ${d.presets.length}`);
        preset.items = clean;
        if (logo !== undefined) {
            // The same image as before is kept even when it was moved (it shows as not found).
            const same = logo && preset.logo && path.resolve(String(logo.path || '')) === path.resolve(preset.logo.path);
            preset.logo = !logo ? null : same ? cleanLogo({ ...logo, path: preset.logo.path }) : checkLogo(logo);
        }
        write(d);
        return { ...get(), id: preset.id };
    }

    function deletePreset(id) {
        const d = read();
        if (!d.presets.some((p) => p.id === id)) throw fail('That preset was deleted.', 404);
        d.presets = d.presets.filter((p) => p.id !== id);
        if (d.active === id) d.active = null;
        write(d);
        return get();
    }

    // The preset exports use when they don't name one; null: none.
    function setActive(id) {
        const d = read();
        if (id && !d.presets.some((p) => p.id === id)) throw fail('That preset was deleted.', 404);
        d.active = id || null;
        write(d);
        return get();
    }

    // How long a video is, kept while the file is unchanged: Dub Whole Series names a joined
    // video's earlier tabs, read again for each later tab.
    const lengths = new Map();
    async function lengthOf(p) {
        let st;
        try {
            st = fs.statSync(p);
        } catch (e) {
            return 0;
        }
        const key = `${p}|${st.size}|${st.mtimeMs}`;
        if (!lengths.has(key)) {
            if (lengths.size > 2000) lengths.clear();
            const info = await probe(p).catch(() => null);
            lengths.set(key, info && info.duration > 0 ? info.duration : 0);
        }
        return lengths.get(key);
    }

    // The clips one export gets:
    //   preset  - a preset id; missing or deleted: the active preset ('none': no clips).
    //   before / after - false leaves those clips out (a joined video's middle tabs).
    //   offset  - where this export starts in the joined video (s), plus the lengths of `prev`
    //             (its earlier tabs' videos); 'at' clips are given relative to this export.
    //   which   - the first version's 'both' | 'intro' | 'outro' | 'none' (an export queued then).
    // Returns { before: [path], inserts: [{ at, path }], after: [path], logo, missing: [name], preset };
    // logo: { path, corner, size, opacity, margin } on every tab, or null; missingLogo: its name when
    // it is set but the image is gone.
    // `inLineup` false when this export is the whole video (an 'at' clip past its end is named
    // then); a clip that is set but gone is left out and named in `missing`.
    async function forRender(opts = {}) {
        const o = typeof opts === 'string' ? { which: opts } : (opts || {});
        const out = { before: [], inserts: [], after: [], logo: null, missing: [], missingLogo: null, preset: null };
        const d = read();
        if (o.preset === 'none' || o.which === 'none') return out;
        const preset = d.presets.find((p) => p.id === o.preset) || d.presets.find((p) => p.id === d.active);
        if (!preset) return out;
        out.preset = preset.name;
        let before = o.before !== false, after = o.after !== false;
        if (o.which === 'intro') after = false;
        if (o.which === 'outro') before = false;
        let offset = Math.max(0, +o.offset || 0);
        const prev = Array.isArray(o.prev) ? o.prev.filter((p) => typeof p === 'string' && p).slice(0, MAX_PREV) : [];
        for (const p of prev) offset += await lengthOf(p);
        const clipOf = (id) => d.clips.find((c) => c.id === id);
        for (const it of preset.items) {
            if (it.place === 'before' && !before) continue;
            if (it.place === 'after' && !after) continue;
            const clip = clipOf(it.clipId);
            if (!clip) continue;
            if (!fs.existsSync(clip.path)) {
                out.missing.push(path.basename(clip.path));
                continue;
            }
            if (it.place === 'at') out.inserts.push({ at: +(it.at - offset).toFixed(3), path: clip.path });
            else out[it.place].push(clip.path);
        }
        out.inserts.sort((a, b) => a.at - b.at);
        if (preset.logo) {
            if (fs.existsSync(preset.logo.path)) out.logo = { ...preset.logo };
            else out.missingLogo = path.basename(preset.logo.path);
        }
        return out;
    }

    return { get, addClips, removeClip, savePreset, deletePreset, setActive, forRender };
}

module.exports = { createBranding, MAX_CLIP_SECONDS, LOGO_DEFAULTS };
