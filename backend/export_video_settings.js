// Video settings an export is encoded with, shared by render_service (the export) and
// episode_joiner (which re-encodes an odd episode to match the others byte for byte, so a
// series can be joined without re-encoding it all).
//
// Bitrate follows the source. Until 2026-11-25 every export of 720p or more was 6500k: short
// drama sources are often 720x1280 HEVC at 0.2-0.4 Mbps, so a 3 hour series came out at 9 GB
// with no more picture in it than the 2 GB of episodes it was made from.

// A few fixed steps, not any number: the bitrate is written into the H.264 header (HRD), and
// pieces of one series must get the same one to be joined without re-encoding. The joiner also
// finds an export's bitrate by trying these.
const EXPORT_BITRATES_K = [1000, 1500, 2000, 3000, 3500, 4500, 6500];

// outW/outH: the exported picture. srcW/srcH/srcKbps: the source's video stream (0 = unknown).
function exportBitrateK({ outW, outH, srcW, srcH, srcKbps } = {}) {
    const outPx = (outW || 0) * (outH || 0);
    const cap = !outPx || outPx >= 1280 * 720 ? 6500 : 4500; // the old fixed values: never more
    const srcPx = (srcW || 0) * (srcH || 0);
    if (!(srcKbps > 0) || !srcPx || !outPx) return cap;
    // HD whatever the source, and sharp burned-in subtitles. Measured 2026-11-25 (Quick Sync,
    // 720p drama upscaled to 1080x1920 with Khmer subtitles, VMAF): 2000k 96, 3000k 98, 6500k 99.
    // A real 1080p source has more to keep: 2026-12-11 (1920x1080 HEVC at 0.4 Mbps, joined at
    // 3500k, Quick Sync medium) 3500k 95.1, 4500k 95.6; so 1080p starts at 4500k.
    const floor = outPx >= 1920 * 1080 * 0.9 ? 4500 : outPx >= 1280 * 720 * 0.9 ? 2000 : 1500;
    // 2.5x: a second generation loses detail, H.264 needs more than the HEVC most sources are,
    // and subtitles / blur boxes add to the picture. An upscaled picture is soft: more pixels,
    // not as many more bits.
    const want = srcKbps * 2.5 * Math.sqrt(Math.max(1, outPx / srcPx));
    const k = Math.min(cap, Math.max(floor, want));
    return EXPORT_BITRATES_K.find(t => t >= k) || cap;
}

// The hardware encoder's arguments for a bitrate (libx264 is CRF, not here).
// Quick Sync medium, AMF balanced: until 2026-12-11 veryfast / speed. Same 3500k, VMAF 94.4
// (veryfast) -> 95.1 (medium) on a 1080p drama.
function hwEncoderArgs(codec, kbps) {
    const b = `${kbps}k`;
    switch (codec) {
        case 'h264_nvenc': return ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-b:v', b];
        case 'h264_qsv': return ['-c:v', 'h264_qsv', '-preset', 'medium', '-b:v', b];
        case 'h264_amf': return ['-c:v', 'h264_amf', '-usage', 'transcoding', '-quality', 'balanced', '-b:v', b];
        case 'h264_mf': return ['-c:v', 'h264_mf', '-b:v', b];
        case 'h264_videotoolbox': return ['-c:v', 'h264_videotoolbox', '-b:v', b];
        default: return null;
    }
}
const HW_ENCODER_KEY = { h264_nvenc: 'nvenc', h264_qsv: 'qsv', h264_amf: 'amf', h264_mf: 'mf', h264_videotoolbox: 'videotoolbox' };

// "Lavc61.19.101 h264_qsv" (the encoder tag FFmpeg writes) -> 'h264_qsv'.
function hwEncoderFromTag(tag) {
    const m = String(tag || '').match(/\b(h264_(?:nvenc|qsv|amf|mf|videotoolbox))\b/);
    return m ? m[1] : null;
}

// A frame rate to force on the export, or null to keep the source's. Some sources (one piece of
// a joined series, 2026-11-24) report r_frame_rate 50 while their frames really come at 25: the
// export then doubled every frame, and its odd header kept the series from being joined as is.
const STANDARD_RATES = ['24000/1001', '24', '25', '30000/1001', '30', '50', '60000/1001', '60'];
const rateValue = (r) => { const [n, d] = String(r || '').split('/').map(Number); return d ? n / d : n || 0; };
function exportFrameRate(videoStream) {
    if (!videoStream) return null;
    const r = rateValue(videoStream.r_frame_rate), avg = rateValue(videoStream.avg_frame_rate);
    if (!(r > 0) || !(avg > 5) || avg > 121 || r < avg * 1.5) return null;
    return STANDARD_RATES.reduce((best, s) => Math.abs(rateValue(s) - avg) < Math.abs(rateValue(best) - avg) ? s : best);
}

// A joined part whose HEVC episodes were converted (episode_joiner) is H.264 at several times
// their bitrate. It carries theirs in its description tag, which a split (stream copy) keeps.
const SOURCE_KBPS_TAG = /^DR Dubber source video (\d+)k$/;
const sourceKbpsTag = (kbps) => `DR Dubber source video ${Math.round(kbps)}k`;

// The source video's own bitrate in kbps (0 = unknown): the episodes' (tag above), else the
// stream's, else the file's less audio.
function sourceVideoKbps(info) {
    if (!info || !info.videoStream) return 0;
    const tags = info.formatTags || {};
    const m = SOURCE_KBPS_TAG.exec(String(tags.description || tags.DESCRIPTION || '').trim());
    if (m && +m[1] > 0) return +m[1];
    const v = parseInt(info.videoStream.bit_rate, 10);
    if (v > 0) return v / 1000;
    const total = parseInt(info.formatBitRate, 10);
    const audio = parseInt(info.audioStream && info.audioStream.bit_rate, 10) || 0;
    return total > audio ? (total - audio) / 1000 : 0;
}

// The picture as it plays: a phone video stored 1920x1080 with a 90 degree rotation is 1080x1920
// (FFmpeg turns it on decoding).
function displaySize(videoStream) {
    const w = videoStream && +videoStream.width, h = videoStream && +videoStream.height;
    if (!(w > 0) || !(h > 0)) return null;
    const side = (videoStream.side_data_list || []).find(d => d && d.rotation !== undefined);
    const rot = Math.abs(Math.round(+(side ? side.rotation : (videoStream.tags || {}).rotate) || 0)) % 180;
    return rot === 90 ? { width: h, height: w } : { width: w, height: h };
}

// The colours every export and every converted episode is written with: normal ("tv") range, BT.709.
// Downloaded episodes differ: on 2026-12-31 some of one series were tagged full range ("pc"), the
// tag went through to the exports, and it is in the H.264 header - so the tabs could not be joined
// as they are (16 min of converting), and the joined video changed its range on the way.
const BT709 = { range: 'tv', space: 'bt709', transfer: 'bt709', primaries: 'bt709' };

// A video stream's colour tags, from ffprobe.
function colourTags(v) {
    const t = (x) => (!x || x === 'unspecified' || x === 'reserved' ? 'unknown' : x);
    return { range: v && /^yuvj/.test(v.pix_fmt || '') ? 'pc' : t(v && v.color_range), space: t(v && v.color_space), transfer: t(v && v.color_transfer), primaries: t(v && v.color_primaries) };
}

// Full-range pictures are decoded as "yuvj420p", and a filter after this one could pick that format
// again, full range with it.
const NOT_J = 'format=yuv420p|yuv422p|yuv444p|yuv420p10le|yuv422p10le|yuv444p10le,';

// The filter that gives a picture tagged `from` the tags `to`, its values converted where they mean
// something else ('' when nothing has to change). No tag is read as players read it: normal
// range, BT.709. HDR, BT.2020 and RGB pictures are left as they are ('').
function colourFilter(from, to = BT709) {
    const known = (c) => ['unknown', 'bt709', 'smpte170m', 'bt470bg'].includes(c.space) && !['smpte2084', 'arib-std-b67'].includes(c.transfer) && !/2020/.test(c.primaries);
    if (!from || !to || !known(from) || !known(to)) return '';
    if (['range', 'space', 'transfer', 'primaries'].every((k) => from[k] === to[k])) return '';
    const range = (c) => (c.range === 'pc' ? 'pc' : 'tv');
    const matrix = (c) => (c.space === 'smpte170m' || c.space === 'bt470bg' ? 'bt601' : 'bt709');
    const convert = range(from) !== range(to) || matrix(from) !== matrix(to)
        ? `scale=in_range=${range(from)}:out_range=${range(to)}:in_color_matrix=${matrix(from)}:out_color_matrix=${matrix(to)},${to.range === 'pc' ? '' : NOT_J}` : '';
    return `${convert}setparams=range=${to.range}:colorspace=${to.space}:color_trc=${to.transfer}:color_primaries=${to.primaries}`;
}

// The exported size when no aspect ratio was picked: the picture's own shape at 1080p, for
// Facebook and Telegram. 720x1280 -> 1080x1920, 3840x2160 -> 1920x1080, 1280x544 -> 1920x816.
// Until 2026-12-11 the export kept the source's size, so a 720p drama went out at 720p.
function hd1080Size(w, h) {
    if (!(w > 0) || !(h > 0)) return null;
    const s = Math.min(1920 / Math.max(w, h), 1080 / Math.min(w, h));
    const even = (x) => Math.max(2, Math.round(x / 2) * 2);
    return { w: even(w * s), h: even(h * s) };
}

module.exports = { BT709, colourTags, colourFilter, EXPORT_BITRATES_K, exportBitrateK, hwEncoderArgs, HW_ENCODER_KEY, hwEncoderFromTag, exportFrameRate, sourceVideoKbps, sourceKbpsTag, displaySize, hd1080Size };
