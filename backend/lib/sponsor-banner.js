// Sponsor banner: a video (often an MP4 on a green background) drawn over the whole dubbed
// video, looping, where the user dragged it and as big as they made it. An Intro & Outro preset
// holds it (lib/branding.js); render_service.js draws it.
//
// Removing the green from every frame of a big banner in every export is what made the first
// banner feature (removed 2026-10-21) slow: a 3626x1080 strip took longer than the episode's own
// picture. So the export gets a copy keyed once, already at its size in the export's frame and
// with its opacity (lossless FFV1 with alpha, kept and reused by every tab of a series), and only
// reads and lays it over. The page previews a small keyed copy (VP9 with alpha, which Chromium
// plays with its transparency), made by the same filters, so the preview looks like the export.
//
// A banner in a preset: { path, x, y, w, opacity, key: { on, color, tolerance } }
//   x, y - its top-left corner, as a share of the frame's width / height (0-1);
//   w    - its width as a share of the frame's width (its height follows its own shape);
//   key  - remove a colour (the green): its 'rrggbb' and how much around it (0-255).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const BANNER_EXTS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi']);
// A banner is a short loop; a longer file is only read this far.
const MAX_BANNER_SECONDS = 120;
const BANNER_MAX_BYTES = 1024 * 1024 * 1024;
const KEY_DEFAULTS = { on: true, color: '00ff00', tolerance: 80 };
const BANNER_DEFAULTS = { x: 0.05, y: 0.62, w: 0.9, opacity: 100 };
// Bump when bannerFilters / chromaKeyFilters change what they make: old copies are not reused.
const PREPARED_VERSION = 1;
const PREPARED_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
// The page's preview: this wide at most (the export's copy is made at the export's own size).
const PREVIEW_MAX_W = 640;
// Pixel formats with their own transparency (ProRes 4444, QuickTime Animation, PNG, WebM VP9...).
const hasAlpha = (pixFmt) => /^(yuva|gbrap|ya\d|rgba|bgra|argb|abgr|rgba64|bgra64)/.test(String(pixFmt || ''));

const num = (v, lo, hi, d) => (v !== null && v !== '' && Number.isFinite(+v) ? Math.min(hi, Math.max(lo, +v)) : d);
const hex6 = (c, d) => (/^#?[0-9a-fA-F]{6}$/.test(String(c || '').trim()) ? String(c).trim().replace('#', '').toLowerCase() : d);

function cleanKey(k) {
    const o = k && typeof k === 'object' ? k : {};
    return {
        on: o.on !== false,
        color: hex6(o.color, KEY_DEFAULTS.color),
        tolerance: Math.round(num(o.tolerance, 0, 255, KEY_DEFAULTS.tolerance)),
    };
}

// A saved banner in this version's shape (null: none). Its corner may sit a little outside the
// frame (a banner pushed half off the edge), never all of it.
function cleanBanner(b) {
    if (!b || typeof b !== 'object' || typeof b.path !== 'string' || !b.path) return null;
    const w = num(b.w, 0.05, 1, BANNER_DEFAULTS.w);
    const r3 = (v) => Math.round(v * 1000) / 1000;
    return {
        path: b.path,
        x: r3(num(b.x, -w + 0.02, 0.98, BANNER_DEFAULTS.x)),
        y: r3(num(b.y, -0.5, 0.98, BANNER_DEFAULTS.y)),
        w: r3(w),
        opacity: Math.round(num(b.opacity, 10, 100, BANNER_DEFAULTS.opacity)),
        key: cleanKey(b.key),
    };
}

// The banner's box in the export's frame (pixels): its width a share of the frame's, its height
// from the video's own shape (srcW x srcH), both even; its corner where it was dragged.
function bannerGeometry(banner, srcW, srcH, canvasW, canvasH) {
    const b = cleanBanner(banner) || { ...BANNER_DEFAULTS, key: cleanKey() };
    const even = (v) => Math.max(2, Math.round(v / 2) * 2);
    const w = even(canvasW * b.w);
    const h = even(srcW > 0 && srcH > 0 ? (w * srcH) / srcW : w / 4);
    return { w, h, x: Math.round(canvasW * b.x), y: Math.round(canvasH * b.y), alpha: +(b.opacity / 100).toFixed(2) };
}

// Colour removal from [src] to [out] (rgba). A green or blue key uses the difference keyer: the
// key channel minus the larger of the other two, with a soft edge and the green spill taken off
// the edges (the same as the first banner feature, which matched its preview). Any other colour:
// the distance to it in YUV. A video with its own transparency keeps it (the key's alpha times
// its own; a video without one has 255 everywhere).
function chromaKeyFilters(src, out, key, tag) {
    const ck = cleanKey(key);
    const kr = parseInt(ck.color.slice(0, 2), 16), kg = parseInt(ck.color.slice(2, 4), 16), kb = parseInt(ck.color.slice(4, 6), 16);
    const tolerance = ck.tolerance;
    const smoothing = 20;
    const spill = 0.8;
    const isGreen = (kg > kr * 1.15 && kg > kb * 1.15) || (kg >= 170 && kr < 110 && kb < 110);
    const isBlue = !isGreen && kb > kr * 1.15 && kb > kg * 1.15;
    const f = (n) => Number(n.toFixed(6)).toString();
    const t = (n) => `${tag}_${n}`;

    if (isGreen || isBlue) {
        const cutoff = Math.max(1, Math.round(28 * (1 - tolerance / 255) + 2));
        const feather = Math.max(1, Math.round(smoothing * 0.35));
        // K = the key channel, O1 / O2 = the other two.
        const [K, O1, O2] = isGreen ? ['g', 'b', 'r'] : ['b', 'g', 'r'];
        const alphaLut = `if(gte(val,${cutoff + feather}),0,if(gt(val,${cutoff}),255*(1-st(0,(val-${cutoff})/${feather})*ld(0)*(3-2*ld(0))),255))`;
        // The planes as they end up: the key channel despilled, the other two as they were.
        const final = { [K]: t('kd2'), [O1]: t(`${O1}2`), [O2]: t(`${O2}2`) };
        return [
            // extractplanes gives r, g, b in that order whatever order they are asked in.
            `[${src}]format=gbrap,extractplanes=r+g+b+a[${t('r')}][${t('g')}][${t('b')}][${t('sa')}]`,
            ...['r', 'g', 'b'].map((c) => `[${t(c)}]split[${t(`${c}1`)}][${t(`${c}2`)}]`),
            `[${t(`${O1}1`)}][${t(`${O2}1`)}]blend=all_mode=lighten[${t('m')}]`, // max of the other two
            `[${t(`${K}1`)}][${t('m')}]blend=all_mode=subtract[${t('d')}]`,       // d (never below 0)
            `[${t('d')}]split[${t('d1')}][${t('d2')}]`,
            `[${t('d1')}]lut=c0='${alphaLut}'[${t('ka')}]`,
            `[${t('ka')}][${t('sa')}]blend=all_mode=multiply[${t('a')}]`,         // and its own alpha
            `[${t('d2')}]lut=c0='val*${f(spill)}'[${t('sd')}]`,
            `[${t(`${K}2`)}][${t('sd')}]blend=all_mode=subtract[${t('kd2')}]`,    // despill: key - spill x d
            // gbrap planes are g, b, r, a.
            `[${final.g}][${final.b}][${final.r}][${t('a')}]mergeplanes=map0s=0:map0p=0:map1s=1:map1p=0:map2s=2:map2p=0:map3s=3:map3p=0:format=gbrap,format=rgba[${out}]`,
        ];
    }

    const ky = 0.299 * kr + 0.587 * kg + 0.114 * kb;
    const ku = -0.168736 * kr - 0.331264 * kg + 0.5 * kb;
    const kv = 0.5 * kr - 0.418688 * kg - 0.081312 * kb;
    const tol = tolerance * 0.65;
    const smo = Math.max(1, smoothing * 0.45);
    const R = 'r(X,Y)', G = 'g(X,Y)', B = 'b(X,Y)';
    const alpha = `st(1,-0.168736*${R}-0.331264*${G}+0.5*${B}-(${f(ku)}));` +
        `st(2,0.5*${R}-0.418688*${G}-0.081312*${B}-(${f(kv)}));` +
        `st(3,(0.299*${R}+0.587*${G}+0.114*${B}-(${f(ky)}))*0.25);` +
        `st(4,sqrt(ld(1)*ld(1)+ld(2)*ld(2)+ld(3)*ld(3)));` +
        `if(lte(ld(4),${f(tol)}),0,if(lt(ld(4),${f(tol + smo)}),st(5,(ld(4)-${f(tol)})/${f(smo)})*ld(5)*(3-2*ld(5))*alpha(X,Y),alpha(X,Y)))`;
    return [`[${src}]format=rgba,geq=r='${R}':g='${G}':b='${B}':a='${alpha}'[${out}]`];
}

// The banner from [src] to [out]: w x h, rgba, keyed when its key is on, at its opacity (alpha
// 0-1). A banner far bigger than its box is first brought down to twice the box (never up): keyed
// there, its edge stays as fine as keying it at full size, for a fraction of the work.
function bannerFilters(src, out, w, h, key, alpha = 1) {
    const ck = cleanKey(key);
    const fade = alpha < 1 ? `,colorchannelmixer=aa=${alpha}` : '';
    if (!ck.on) return [`[${src}]scale=${w}:${h},format=rgba${fade}[${out}]`];
    const fit = `min(1,max(${2 * w}/iw,${2 * h}/ih))`;
    return [
        `[${src}]scale=w='trunc(iw*${fit}/2)*2':h='trunc(ih*${fit}/2)*2'[${out}_pre]`,
        ...chromaKeyFilters(`${out}_pre`, `${out}_key`, ck, `${out}_ck`),
        `[${out}_key]scale=${w}:${h},format=rgba${fade}[${out}]`,
    ];
}

function runFFmpeg(ffmpeg, args) {
    return new Promise((resolve, reject) => {
        const ff = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        let tail = '';
        ff.stderr.on('data', (d) => { tail = (tail + d).slice(-2000); });
        ff.on('error', reject);
        ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`FFmpeg ${code}: ${tail.trim().split('\n').pop() || ''}`))));
    });
}

function pruneOld(dir, now = Date.now()) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    for (const name of names) {
        const p = path.join(dir, name);
        try { if (now - fs.statSync(p).mtimeMs > PREPARED_MAX_AGE_MS) fs.unlinkSync(p); } catch (e) { }
    }
}

// Copies being made, by their file: a series' tabs exporting side by side wait for one copy.
const making = new Map();

// A keyed copy, made once and kept in `dir` (named by the banner file, its size and date, and
// everything that changes the picture). kind 'render': FFV1 with alpha in NUT (exact frame times);
// 'preview': VP9 with alpha in WebM, for the page.
async function prepared({ ffmpeg, dir, src, w, h, key, alpha = 1, kind }) {
    const st = fs.statSync(src);
    const ck = cleanKey(key);
    const id = crypto.createHash('sha1')
        .update(`${PREPARED_VERSION}|${kind}|${path.resolve(src)}|${st.size}|${st.mtimeMs}|${w}x${h}|${ck.on}|${ck.color}|${ck.tolerance}|${alpha}`)
        .digest('hex').slice(0, 20);
    const out = path.join(dir, `${id}.${kind === 'preview' ? 'webm' : 'nut'}`);
    if (fs.existsSync(out)) {
        try { const now = new Date(); fs.utimesSync(out, now, now); } catch (e) { } // in use: kept
        return out;
    }
    if (making.has(out)) return making.get(out);
    const job = (async () => {
        fs.mkdirSync(dir, { recursive: true });
        pruneOld(dir);
        const tmp = `${out}.${process.pid}.${Date.now()}.tmp.${kind === 'preview' ? 'webm' : 'nut'}`;
        const codec = kind === 'preview'
            ? ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-b:v', '0', '-crf', '30']
            : ['-c:v', 'ffv1', '-level', '3', '-slices', '4', '-pix_fmt', 'bgra'];
        try {
            await runFFmpeg(ffmpeg, ['-hide_banner', '-nostdin', '-y', '-t', String(MAX_BANNER_SECONDS), '-i', src,
                '-filter_complex', bannerFilters('0:v', 'b', w, h, ck, alpha).join(';'), '-map', '[b]', '-an', '-sn', '-dn',
                ...codec, tmp]);
            try {
                fs.renameSync(tmp, out);
            } catch (e) {
                if (!fs.existsSync(out)) throw e; // another app's copy is the same
            }
            return out;
        } finally {
            try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { }
        }
    })();
    making.set(out, job);
    try {
        return await job;
    } finally {
        making.delete(out);
    }
}

// The copy an export lays over its picture: w x h, keyed, at its opacity.
const prepareForRender = (o) => prepared({ ...o, kind: 'render' });

// The page's preview: keyed, PREVIEW_MAX_W wide at most, full opacity (the page sets that).
function prepareForPreview({ ffmpeg, dir, src, srcW, srcH, key }) {
    const w = Math.max(2, Math.round(Math.min(PREVIEW_MAX_W, srcW || PREVIEW_MAX_W) / 2) * 2);
    const h = Math.max(2, Math.round((srcW > 0 && srcH > 0 ? (w * srcH) / srcW : w / 4) / 2) * 2);
    return prepared({ ffmpeg, dir, src, w, h, key, alpha: 1, kind: 'preview' });
}

// The banner's background colour: the colour most of its border has, in one frame from early
// in it. { color: 'rrggbb', keyable } - keyable when that border is mostly one colour (a green
// screen); a banner with a picture to its edges gives keyable false.
async function detectKeyColor(ffmpeg, src, duration = 0) {
    const W = 96, H = 32;
    const at = Math.min(0.5, Math.max(0, (+duration || 0) / 2));
    const buf = await new Promise((resolve, reject) => {
        const ff = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-ss', at.toFixed(2), '-i', src, '-frames:v', '1',
            '-vf', `scale=${W}:${H}:flags=area,format=rgb24`, '-f', 'rawvideo', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks = [];
        ff.stdout.on('data', (d) => chunks.push(d));
        ff.stderr.on('data', () => { });
        ff.on('error', reject);
        ff.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`FFmpeg ${code}`))));
    });
    if (buf.length < W * H * 3) return { color: KEY_DEFAULTS.color, keyable: false };
    const px = [];
    const at3 = (x, y) => { const i = (y * W + x) * 3; return [buf[i], buf[i + 1], buf[i + 2]]; };
    for (let x = 0; x < W; x++) { px.push(at3(x, 0), at3(x, 1), at3(x, H - 1), at3(x, H - 2)); }
    for (let y = 2; y < H - 2; y++) { px.push(at3(0, y), at3(1, y), at3(W - 1, y), at3(W - 2, y)); }
    // The most common colour, in steps of 32, then the average of the pixels in that step.
    const buckets = new Map();
    for (const p of px) {
        const k = p.map((c) => c >> 5).join(',');
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k).push(p);
    }
    const top = [...buckets.values()].sort((a, b) => b.length - a.length)[0];
    const avg = [0, 1, 2].map((c) => Math.round(top.reduce((s, p) => s + p[c], 0) / top.length));
    const color = avg.map((c) => c.toString(16).padStart(2, '0')).join('');
    return { color, keyable: top.length >= px.length * 0.5 };
}

module.exports = {
    hasAlpha, BANNER_EXTS, MAX_BANNER_SECONDS, BANNER_MAX_BYTES, KEY_DEFAULTS, BANNER_DEFAULTS, PREPARED_VERSION,
    cleanKey, cleanBanner, bannerGeometry, chromaKeyFilters, bannerFilters,
    prepareForRender, prepareForPreview, detectKeyColor,
};
