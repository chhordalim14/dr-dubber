// Join Episodes: turn a folder of short episodes (60-200+ files of 1-3 minutes) into
// a few ~1 hour parts that can be dubbed as single projects.
//
// Joining is where downloaded series usually break, so each part is built like this:
//   audio - every episode is decoded on its own (repairing mid-file AAC format changes,
//           picking the default track), resampled to 48kHz stereo, padded/trimmed to that
//           episode's exact length and streamed into ONE AAC encoder. The result can't
//           contain mixed formats and can't drift out of sync over 40 episodes.
//   video - stream-copied only when every episode has byte-identical video settings
//           (codec, size, frame rate, SPS/PPS). Otherwise each episode is first encoded
//           with one fixed set of settings, then those are joined. (Copy-joining
//           mismatched headers corrupts playback, exactly like mismatched audio.)
// Audio and video of a part are built at the same time, and converted episodes are encoded
// three at a time on a hardware encoder.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { BT709, colourTags, colourFilter, EXPORT_BITRATES_K, hwEncoderArgs, HW_ENCODER_KEY, hwEncoderFromTag, sourceKbpsTag } = require('./export_video_settings');

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.m4v', '.avi', '.wmv', '.flv', '.ts', '.m2ts', '.mts', '.webm', '.mpg', '.mpeg', '.3gp', '.3g2', '.vob', '.rmvb', '.rm', '.asf', '.f4v', '.ogv', '.divx', '.mxf', '.dv', '.mpe', '.m2v', '.mjpeg', '.qt']);
// Audio-only series (audio dramas, radio plays): used when the folder has no video at all.
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.oga', '.opus', '.wma', '.ac3', '.eac3', '.dts', '.aif', '.aiff', '.caf', '.mp2', '.mka', '.amr', '.ape', '.wv', '.ra', '.m4b', '.weba']);
// Audio the app saves next to a video while transcribing - never an episode.
const isAppAudioFile = (name) => /^transcribe_/i.test(name);
const AUDIO_RATE = 48000;
// Pieces one join takes. No FFmpeg command line holds them all (the video is joined from a list
// file, the audio decoded one piece at a time), so this only keeps a mistake from running for
// hours: a whole series' dubbed tabs (Join into one video, whole series) fit.
const MAX_EPISODES_PER_PART = 400;

// Episode number from a filename: "EP12", "E12", "第12集", "Episode 12", "_part35", else
// the last number once tags like [1080p], (2024), x264 and 4K are removed.
function episodeNumber(fileName) {
    // "_", "-" and "." count as word characters for \b, so treat them as spaces first.
    const base = fileName.replace(/\.[^.]+$/, '').replace(/[_\-.]+/g, ' ');
    const tagged = base.match(/(?:\bep(?:isode)?|\be|第|\bpart|\bpt|集)\s*[-_.#]?\s*(\d{1,4})/i) || base.match(/(\d{1,4})\s*(?:集|話|话|回)/);
    if (tagged) return parseInt(tagged[1], 10);
    const cleaned = base
        .replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】/g, ' ')
        .replace(/\b\d{3,4}p\b|\b[248]k\b|\b[xh]\.?26[45]\b|\b(?:19|20)\d{2}\b/gi, ' ');
    const nums = cleaned.match(/\d+/g);
    return nums ? parseInt(nums[nums.length - 1], 10) : null;
}

function naturalCompare(a, b) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function fmtClock(sec) {
    const s = Math.max(0, Math.round(sec));
    return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function createEpisodeJoiner({ getFFmpegBinary, getFFprobeBinary, detectAvailableEncoders, trackProcess, audioRepair }) {
    const jobs = new Map();

    const probe = (file) => new Promise((resolve) => {
        execFile(getFFprobeBinary(), ['-v', 'error', '-show_format', '-show_streams', '-show_data', '-of', 'json', file],
            { timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
                if (err) return resolve({ error: (err.message || '').split('\n')[0] });
                try { resolve(JSON.parse(stdout)); } catch (e) { resolve({ error: 'unreadable probe output' }); }
            });
    });

    function describe(info) {
        const streams = info.streams || [];
        const v = streams.find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
        const audios = streams.filter(s => s.codec_type === 'audio');
        const a = audios.find(s => s.disposition && s.disposition.default) || audios[0];
        const duration = parseFloat(info.format && info.format.duration) || 0;
        return {
            duration,
            startTime: parseFloat(info.format && info.format.start_time) || 0,
            video: v ? {
                codec: v.codec_name, width: v.width, height: v.height, fps: v.r_frame_rate, pixFmt: v.pix_fmt,
                bitRate: parseInt(v.bit_rate || (info.format && info.format.bit_rate) || 0, 10) || 0,
                encoderTag: (v.tags && v.tags.encoder) || '',
                colours: colourTags(v),
                // Stream copy is only safe when the codec headers match exactly.
                signature: crypto.createHash('sha1').update(`${v.codec_name}|${v.codec_tag_string}|${v.profile}|${v.width}x${v.height}|${v.r_frame_rate}|${v.pix_fmt}|${String(v.extradata || '').replace(/\s+/g, '')}`).digest('hex'),
            } : null,
            audio: a ? { index: a.index, codec: a.codec_name, sampleRate: parseInt(a.sample_rate, 10), channels: a.channels } : null,
            // A picture no FFmpeg can decode: Douyin / Hongguo episodes in ByteDance's own codec
            // (tag "bvc2", 28 of 79 in one series on 2026-11-25). Joining one used to fail only
            // when its picture was converted, and the join then stayed at 0%.
            undecodable: v && (!v.codec_name || v.codec_name === 'unknown' || v.codec_name === 'none')
                ? `its video can't be read (codec "${v.codec_tag_string || 'unknown'}"${/^bvc/i.test(v.codec_tag_string || '') ? ', ByteDance BVC' : ''}) - download it again as H.264 or HEVC`
                : null,
        };
    }

    async function scan(folder) {
        const names = fs.readdirSync(folder, { withFileTypes: true })
            .filter(e => e.isFile() && !e.name.startsWith('.'))
            .map(e => e.name);
        const ext = (n) => path.extname(n).toLowerCase();
        // A folder of videos is a video series (stray audio next to it - soundtracks, the app's
        // own transcribe audio - is not an episode); a folder with only audio is an audio series.
        const videoNames = names.filter(n => VIDEO_EXTS.has(ext(n)));
        const entries = videoNames.length ? videoNames : names.filter(n => AUDIO_EXTS.has(ext(n)) && !isAppAudioFile(n));
        const files = entries.map(name => ({ name, path: path.join(folder, name), episode: episodeNumber(name) }));
        files.sort((a, b) => (a.episode ?? 1e9) - (b.episode ?? 1e9) || naturalCompare(a.name, b.name));

        // Probe 4 at a time.
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(4, files.length) }, async () => {
            while (next < files.length) {
                const f = files[next++];
                const info = await probe(f.path);
                if (info.error) { f.error = info.error; continue; }
                Object.assign(f, describe(info));
                if (!f.video && !f.audio) f.error = 'no audio or video';
                else if (!(f.duration > 0)) f.error = 'unknown duration';
                else if (f.undecodable) f.error = f.undecodable;
            }
        }));

        const warnings = [];
        const nums = files.filter(f => !/_part\d{2,}\.(?:mp4|m4a)$/i.test(f.name)).map(f => f.episode).filter(n => n !== null);
        const seen = new Map();
        nums.forEach(n => seen.set(n, (seen.get(n) || 0) + 1));
        const dupes = [...seen].filter(([, c]) => c > 1).map(([n]) => n);
        if (dupes.length) warnings.push(`Duplicate episode numbers: ${dupes.slice(0, 10).join(', ')}${dupes.length > 10 ? '…' : ''} - check the order.`);
        if (nums.length) {
            const min = Math.min(...nums), max = Math.max(...nums);
            const missing = [];
            for (let n = min; n <= max && missing.length < 50; n++) if (!seen.has(n)) missing.push(n);
            if (missing.length) warnings.push(`Missing episode${missing.length > 1 ? 's' : ''}: ${missing.slice(0, 15).join(', ')}${missing.length > 15 ? '…' : ''}`);
        }
        // Order only matters with two or more videos (one merged video has nothing to sort).
        const unnumbered = files.filter(f => f.episode === null).length;
        if (unnumbered && files.filter(f => !f.error).length > 1) warnings.push(`${unnumbered} file(s) have no episode number and were sorted by name.`);
        const broken = files.filter(f => f.error);
        if (broken.length) warnings.push(`${broken.length} file(s) can't be read and will be skipped: ${broken.slice(0, 5).map(f => f.name).join(', ')}${broken.length > 5 ? '…' : ''}`);
        const bvc = broken.filter(f => /ByteDance BVC/.test(f.error));
        if (bvc.length) warnings.push(`${bvc.length} episode(s) are in ByteDance's BVC video format, which no video tool can read: download them again as H.264 or HEVC (often called "compatible" or "MP4/H.264" in the downloader).`);

        // A folder of parts this app already joined ("DR Dubber Joined"): every video is a
        // "<series>_partNN.mp4" with its "_episodes.txt". Those are ready parts, not episodes.
        const readable = files.filter(f => !f.error);
        const joinedParts = readable.map((f) => {
            const m = f.name.match(/^(.*)_part(\d{2,})\.(?:mp4|m4a)$/i);
            const listFile = m && path.join(folder, `${m[1]}_part${m[2]}_episodes.txt`);
            if (!m || !fs.existsSync(listFile)) return null;
            const labels = fs.readFileSync(listFile, 'utf8').split(/\r?\n/).map(l => l.trim().replace(/^\d+:\d{2}:\d{2}\s+/, '')).filter(Boolean);
            return { path: f.path, series: m[1], number: parseInt(m[2], 10), duration: f.duration, episodes: labels.length, label: labels.length ? `${labels[0]} – ${labels[labels.length - 1]}` : f.name };
        });
        const isJoinedFolder = readable.length > 0 && joinedParts.every(Boolean) && new Set(joinedParts.map(p => p.series)).size === 1;

        return {
            folder,
            joinedParts: isJoinedFolder ? joinedParts.sort((a, b) => a.number - b.number) : null,
            seriesName: isJoinedFolder ? joinedParts[0].series : path.basename(folder).replace(/[<>:"/\\|?*]+/g, '').trim() || 'Drama',
            files: files.map(f => ({ name: f.name, path: f.path, episode: f.episode, duration: f.duration || 0, error: f.error || null,
                video: f.video ? { codec: f.video.codec, width: f.video.width, height: f.video.height, fps: f.video.fps } : null,
                audio: f.audio ? { codec: f.audio.codec, sampleRate: f.audio.sampleRate, channels: f.audio.channels } : null })),
            totalDuration: files.reduce((s, f) => s + (f.error ? 0 : f.duration || 0), 0),
            warnings
        };
    }

    // Every FFmpeg the job runs (several at once), so cancel/failure can kill them all.
    function track(job, proc) {
        job.procs.add(proc);
        proc.on('close', () => job.procs.delete(proc));
        proc.on('error', () => job.procs.delete(proc));
        if (trackProcess) trackProcess(proc);
        return proc;
    }
    const killAll = (job) => { for (const pr of job.procs) { try { pr.kill('SIGKILL'); } catch (e) { } } };
    // Stop this part's work: the job was cancelled, or the other half of the part failed.
    const aborted = (job) => job.cancelled || !!job.partFailed;

    // Disk space where the join writes (its work folder and the finished file are both in outDir).
    // A joined video needs about twice its size free: video.mp4 and the finished file exist
    // together for its last step (measured 2026-12-10: 15 GB at the peak for a 6.4 GB video, its
    // episodes converted). Run out, and FFmpeg only says "Conversion failed!" after the whole join.
    const GB = 1024 ** 3;
    const fmtGB = (b) => `${(b / GB).toFixed(1)} GB`;
    function freeBytes(dir) {
        try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch (e) { return null; }
    }
    function sizeOf(file) { try { return fs.statSync(file).size; } catch (e) { return 0; } }
    const spaceNeeded = (part) => part.episodes.reduce((s, e) => s + sizeOf(e.path), 0) * (part.audioOnly ? 1.1 : 2.1);
    function noSpaceError(part, outDir, cause) {
        const need = spaceNeeded(part);
        const free = freeBytes(outDir);
        return new Error(`not enough free disk space - joining needs about ${fmtGB(need)} free${free !== null ? `, ${fmtGB(free)} is` : ''}${cause ? ` (${cause})` : ''}. Free some space and try again.`);
    }
    // A failed step that was the disk filling up (or left it all but full).
    function diskFull(outDir, tail) {
        if (/no space left|disk full|ENOSPC/i.test(String(tail || ''))) return true;
        const free = freeBytes(outDir);
        return free !== null && free < 512 * 1024 ** 2;
    }

    function runFFmpeg(job, args, { onProgressSec } = {}) {
        return new Promise((resolve) => {
            const proc = track(job, spawn(getFFmpegBinary(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
            let tail = '';
            proc.stdout.on('data', (d) => {
                const m = String(d).match(/out_time_us=(\d+)/g);
                if (m && onProgressSec) onProgressSec(parseInt(m[m.length - 1].split('=')[1], 10) / 1e6);
            });
            proc.stderr.on('data', (d) => { tail = (tail + d).slice(-3000); });
            proc.on('error', (e) => resolve({ code: -1, tail: e.message }));
            proc.on('close', (code) => resolve({ code, tail }));
        });
    }

    const lastLine = (t) => String(t || '').split('\n').map(l => l.trim()).filter(Boolean).pop() || '';

    // bitRate: the episodes' average video bitrate (bps). H.264 episodes (dubbed parts): a little
    // over it, not more: until 2026-11-25 this was 1.3x the highest episode's, so a converted
    // series grew (a 3 h series of 5.6 Mbps dubbed parts was joined at 7 Mbps: 9 GB).
    // HEVC and other episodes (downloaded sources) are joined to be exported again: H.264 needs
    // ~2.5x HEVC's bitrate, and a second generation loses more, so they get 2.5x and an HD
    // minimum. Until 2026-12-11 1080p HEVC at 0.5 Mbps was joined at 1500k: measured (Quick Sync,
    // VMAF against the episode) join 92.5 -> 1500k, 96.6 -> 3500k; joined then exported 90.9 at
    // 1500k, 96.2 at 5000k.
    async function videoEncoderArgs(bitRate, { codec, width, height } = {}) {
        let enc = {};
        try { enc = await detectAvailableEncoders(); } catch (e) { }
        const px = (width || 0) * (height || 0);
        const h264 = !codec || codec === 'h264';
        const floor = h264 ? 1500 : px >= 1920 * 1080 * 0.9 ? 5000 : px >= 1280 * 720 * 0.9 ? 3000 : 1500;
        const kbps = Math.round(Math.min(12000, Math.max(floor, (bitRate || 5000000) * (h264 ? 1.1 : 2.5) / 1000)));
        if (enc.videotoolbox) return ['-c:v', 'h264_videotoolbox', '-b:v', `${kbps}k`, '-allow_sw', '1'];
        if (enc.nvenc) return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-b:v', `${kbps}k`];
        if (enc.qsv) return ['-c:v', 'h264_qsv', '-b:v', `${kbps}k`];
        if (enc.amf) return ['-c:v', 'h264_amf', '-b:v', `${kbps}k`];
        return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20'];
    }
    // colours: colourFilter's. The colour tags are in the H.264 header too: converted episodes that
    // kept their own could not be joined under one header (2026-12-31: the range changed mid-video).
    const fitFilter = (W, H, fps, colours) => `${colours ? `${colours},` : ''}scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p`;

    // Dubbed tabs converted to be joined: the export's own encoder settings, at its bitrate step
    // nearest a little over theirs. The bitrate is in the header, and the cover on a split piece's
    // first frames (lib/cover-frame.js) is only put there under the same header; until 2026-12-31
    // they were converted at any bitrate (4555k), and those pieces opened without their cover.
    // null: not made by the app's exports (downloads), or at more than the steps go to.
    async function exportEncoderArgs(encoderTag, bitRate) {
        const codec = hwEncoderFromTag(encoderTag);
        const kbps = bitRate * 1.1 / 1000;
        if (!codec || !(kbps > 0) || kbps > EXPORT_BITRATES_K[EXPORT_BITRATES_K.length - 1] * 1.1) return null;
        let enc = {};
        try { enc = await detectAvailableEncoders(); } catch (e) { }
        if (!enc[HW_ENCODER_KEY[codec]]) return null;
        return hwEncoderArgs(codec, EXPORT_BITRATES_K.reduce((best, k) => (Math.abs(k - kbps) < Math.abs(best - kbps) ? k : best)));
    }

    // Most episodes identical, a few not (2026-11-08: 137 dubbed episodes at 25 fps, 7 at 30
    // because their sources were): only the odd ones are encoded, with the export's own
    // hardware encoder settings at the others' size and frame rate, and kept only if their codec
    // headers then match the others byte for byte - the whole part is then joined without
    // re-encoding (that series: 20 min of converting all 144 -> ~9 s per odd episode). Any
    // mismatch: false, and the part is converted as before. eps' pieces are replaced in place
    // on success.
    // The bitrate is in the header, and an export's depends on its source: it is found by
    // encoding one second at each of the export's steps, nearest the others' bitrate first.
    // Until 2026-11-25 this was NVENC only: on Intel Quick Sync one odd part of 23 (a source
    // misread as 50 fps) made a 3 h series be converted whole.
    async function matchOddEpisodes(job, eps, pieces, workDir, progress) {
        const counts = new Map();
        eps.forEach(e => counts.set(e.video.signature, (counts.get(e.video.signature) || 0) + 1));
        const [sig, n] = [...counts].sort((a, b) => b[1] - a[1])[0];
        // Converting the odd ones is less work than converting all, while they are fewer.
        if (n < eps.length * 0.5) return false;
        const ref = eps.find(e => e.video.signature === sig).video;
        if (ref.codec !== 'h264') return false;
        let enc = {};
        try { enc = await detectAvailableEncoders(); } catch (e) { }
        // The export's encoder, from its tag. No tag: NVENC, as before the tag was read.
        const codec = hwEncoderFromTag(ref.encoderTag) || (ref.encoderTag ? null : 'h264_nvenc');
        if (!codec || !enc[HW_ENCODER_KEY[codec]]) return false;
        const odd = eps.map((e, i) => i).filter(i => eps[i].video.signature !== sig);
        const encodeOdd = (i, kbps, out, seconds) => runFFmpeg(job, ['-hide_banner', '-nostdin', '-y', '-i', eps[i].path, '-map', '0:v:0', '-an', '-sn', '-dn',
            '-vf', fitFilter(ref.width, ref.height, ref.fps, colourFilter(eps[i].video.colours, ref.colours)), '-threads', '8', ...hwEncoderArgs(codec, kbps),
            '-pix_fmt', 'yuv420p', '-t', seconds.toFixed(6), out]);
        const refKbps = ref.bitRate / 1000;
        let kbps = null;
        for (const k of [...EXPORT_BITRATES_K].sort((a, b) => Math.abs(a - refKbps) - Math.abs(b - refKbps))) {
            if (aborted(job)) throw new Error('cancelled');
            const sample = path.join(workDir, `bitrate_${k}.mp4`);
            const r = await encodeOdd(odd[0], k, sample, Math.min(1, eps[odd[0]].duration));
            if (r.code !== 0) return false;
            const got = describe(await probe(sample));
            if (got.video && got.video.signature === sig) { kbps = k; break; }
        }
        if (!kbps) {
            console.log(`[Join] ${eps[odd[0]].name}: no ${codec} bitrate gives the other episodes' video headers - converting the whole part`);
            return false;
        }
        const replaced = [];
        for (const i of odd) {
            if (aborted(job)) throw new Error('cancelled');
            const out = path.join(workDir, `odd${String(i).padStart(4, '0')}.mp4`);
            const r = await encodeOdd(i, kbps, out, eps[i].duration);
            if (r.code !== 0) return false;
            const got = describe(await probe(out));
            if (!got.video || got.video.signature !== sig) {
                console.log(`[Join] ${eps[i].name}: re-encoded, but its video headers still differ from the others - converting the whole part`);
                return false;
            }
            replaced.push([i, out]);
        }
        for (const [i, out] of replaced) pieces[i] = { file: out, duration: eps[i].duration };
        console.log(`[Join] ${replaced.length} of ${eps.length} episode(s) had other video settings: re-encoded to match, the rest joined as they are`);
        return true;
    }

    // One continuous AAC track for the whole part, sample-accurate per episode. The fast coder:
    // the default one took twice as long, and with the video copied the sound was most of a
    // join's time (17 min: 23 s), for no difference heard at 192k.
    async function buildPartAudio(job, part, outPath, progress) {
        const encoder = spawn(getFFmpegBinary(), ['-hide_banner', '-nostdin', '-y', '-f', 's16le', '-ar', String(AUDIO_RATE), '-ac', '2', '-i', 'pipe:0',
            '-c:a', 'aac', '-aac_coder', 'fast', '-b:a', '192k', '-f', 'mp4', outPath], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
        track(job, encoder);
        let encTail = '';
        encoder.stderr.on('data', (d) => { encTail = (encTail + d).slice(-2000); });
        encoder.stdin.on('error', () => { });
        // A decoder writing to an encoder that has gone (killed because the video half failed)
        // waits for 'drain' forever: the join then sat at 0% with one FFmpeg left (2026-11-25).
        let encoderGone = false, dec = null;
        const encoderDone = new Promise((resolve) => {
            const gone = (code) => { encoderGone = true; if (dec) { try { dec.kill('SIGKILL'); } catch (e) { } } resolve(code); };
            encoder.on('close', gone); encoder.on('error', () => gone(-1));
        });
        try {
            for (const ep of part.episodes) {
                if (aborted(job)) throw new Error('cancelled');
                let src = { path: ep.path, repaired: false };
                if (audioRepair && ep.audio) src = await audioRepair.getAudioSource(ep.path).catch(() => src);
                if (src.repaired) job.repairedEpisodes.push(ep.name);
                const map = !ep.audio ? null : src.repaired ? '0:a:0' : (await audioRepair?.defaultAudioMap(ep.path)) || '0:a:0';
                // Stopped while the audio above was being looked at: killAll has already run.
                if (aborted(job)) throw new Error('cancelled');
                if (encoderGone) throw new Error(`audio encoding failed: ${lastLine(encTail)}`);
                const d = ep.duration.toFixed(6);
                // aresample=async pads a delayed audio start so each episode stays aligned to its video.
                const args = ['-hide_banner', '-nostdin', '-max_error_rate', '1'];
                if (map) args.push('-i', src.path, '-map', map, '-af', `aresample=${AUDIO_RATE}:async=1:first_pts=0,aformat=sample_fmts=s16:channel_layouts=stereo,apad,atrim=end=${d}`);
                else args.push('-f', 'lavfi', '-i', `anullsrc=r=${AUDIO_RATE}:cl=stereo`, '-af', `atrim=end=${d}`);
                args.push('-f', 's16le', '-ar', String(AUDIO_RATE), '-ac', '2', 'pipe:1');
                const proc = dec = track(job, spawn(getFFmpegBinary(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
                await new Promise((resolve, reject) => {
                    proc.stdout.on('data', (chunk) => {
                        if (!encoder.stdin.write(chunk)) { proc.stdout.pause(); encoder.stdin.once('drain', () => proc.stdout.resume()); }
                    });
                    proc.on('error', reject);
                    proc.on('close', (code) => (code === 0 || aborted(job)) ? resolve()
                        : reject(new Error(encoderGone ? `audio encoding failed: ${lastLine(encTail)}` : `audio of ${ep.name} could not be decoded (exit ${code})`)));
                });
                dec = null;
                progress(ep.duration);
            }
        } finally {
            encoder.stdin.end();
        }
        const code = await encoderDone;
        if (aborted(job)) throw new Error('cancelled');
        if (code !== 0) throw new Error(`audio encoding failed: ${lastLine(encTail)}`);
    }

    // The sound of a join that comes next, made during this one (start's soundAhead). A join with
    // its video copied is mostly its sound (one encoder, one thread): Dub Whole Series' full video
    // and its logo-only copy took 4 and 5.5 minutes one after the other (85 min, 2026-12-26).
    // Only the sound, about 1.5 MB a minute: the second video's own space is needed after the
    // first one's parts are deleted, as before.
    const soundsAhead = new Map(); // key -> { job, done, sec, onProgress }
    const SOUND_AHEAD_KEEP_MS = 60 * 60 * 1000;
    function soundKey(files) {
        try {
            return JSON.stringify(files.map((f) => { const st = fs.statSync(f); return [path.resolve(f), st.size, st.mtimeMs]; }));
        } catch (e) { return null; }
    }
    function makeSoundAhead(owner, files) {
        const key = soundKey(files);
        if (!key || soundsAhead.has(key)) return;
        const job = { id: crypto.randomUUID(), cancelled: false, partFailed: null, procs: new Set(), outDir: owner.outDir, repairedEpisodes: [], parts: [{ files, found: [], episodes: [], outPath: '' }] };
        const workDir = path.join(owner.outDir, `.join_tmp_${job.id.slice(0, 8)}_sound`);
        const ahead = { job, sec: 0, onProgress: null, file: path.join(workDir, 'audio.m4a') };
        ahead.drop = () => {
            clearTimeout(ahead.timer);
            if (soundsAhead.get(key) === ahead) soundsAhead.delete(key);
            job.cancelled = true;
            killAll(job);
            ahead.done.finally(() => fs.rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 1000 }, () => { })).catch(() => { });
        };
        ahead.done = (async () => {
            fs.mkdirSync(workDir, { recursive: true });
            await probeParts(job);
            const part = job.parts[0];
            if (aborted(job) || part.status === 'error' || part.audioOnly) throw new Error(part.error || 'not made');
            await buildPartAudio(job, part, ahead.file, (sec) => {
                ahead.sec += sec;
                if (ahead.onProgress) ahead.onProgress(sec);
            });
        })();
        ahead.done.catch(() => { }); // the join that wants it makes its own
        // Its join never came (stopped, or the disk is full): not kept.
        ahead.timer = setTimeout(ahead.drop, SOUND_AHEAD_KEEP_MS);
        if (ahead.timer.unref) ahead.timer.unref();
        soundsAhead.set(key, ahead);
        owner.ahead = ahead;
    }
    // A part's sound: the one made ahead when there is one, else made now.
    async function partSound(job, part, outPath, progress) {
        const ahead = soundsAhead.get(soundKey(part.files));
        if (ahead) {
            job.ahead = ahead; // this join's Stop stops it
            let counted = ahead.sec;
            progress(counted);
            ahead.onProgress = (sec) => { counted += sec; progress(sec); };
            try {
                await ahead.done;
                if (aborted(job)) throw new Error('cancelled');
                fs.renameSync(ahead.file, outPath);
                job.repairedEpisodes.push(...ahead.job.repairedEpisodes);
                return;
            } catch (e) {
                if (aborted(job)) throw new Error('cancelled');
                console.warn(`[Join] The sound made ahead can't be used (${e.message}): made again`);
                progress(-counted);
            } finally {
                job.ahead = null;
                ahead.drop();
            }
        }
        await buildPartAudio(job, part, outPath, progress);
    }

    async function buildPartVideo(job, part, workDir, outPath, progress) {
        const eps = part.episodes;
        // An episode with no picture (an audio file in a video series) is filled with black
        // frames, which means every episode is converted to the same settings.
        const withVideo = eps.filter(e => e.video);
        let sameVideo = withVideo.length === eps.length && eps.every(e => e.video.signature === eps[0].video.signature);
        // Each episode's file in the joined video.
        const pieces = eps.map(e => ({ file: e.path, duration: e.duration }));
        if (!sameVideo && withVideo.length === eps.length && await matchOddEpisodes(job, eps, pieces, workDir, progress)) {
            sameVideo = true;
            job.oddConverted = true;
        }
        const copyable = sameVideo && ['h264', 'hevc'].includes(eps[0].video.codec);
        job.sourceKbps = 0;
        if (!copyable) {
            job.videoMode = 'converted';
            // Encode every episode with identical settings, so the pieces can then be joined
            // without re-encoding. Target the most common size/fps in the part (ties -> the
            // larger), so one odd low-res episode doesn't downscale the whole part.
            const mostCommon = (key) => {
                const counts = new Map();
                withVideo.forEach(e => counts.set(key(e), (counts.get(key(e)) || 0) + 1));
                return [...counts].sort((a, b) => b[1] - a[1] || String(b[0]).localeCompare(String(a[0]), undefined, { numeric: true }))[0][0];
            };
            const [w0, h0] = mostCommon(e => `${String(e.video.width).padStart(5, '0')}x${String(e.video.height).padStart(5, '0')}`).split('x').map(Number);
            const W = w0 % 2 ? w0 + 1 : w0;
            const H = h0 % 2 ? h0 + 1 : h0;
            const fpsCommon = mostCommon(e => e.video.fps || '30');
            const fps = fpsCommon && fpsCommon !== '0/0' ? fpsCommon : '30';
            const timed = withVideo.filter(e => e.video.bitRate > 0);
            const secs = timed.reduce((s, e) => s + e.duration, 0);
            const codec = mostCommon(e => e.video.codec);
            const avgBitRate = secs > 0 ? timed.reduce((s, e) => s + e.video.bitRate * e.duration, 0) / secs : 0;
            const enc = (codec === 'h264' && await exportEncoderArgs(mostCommon(e => e.video.encoderTag), avgBitRate))
                || await videoEncoderArgs(avgBitRate, { codec, width: W, height: H });
            // Converted HEVC (etc.) episodes are joined well over their own bitrate; the export
            // must size itself on the episodes, not on this copy, or this part is exported at
            // another bitrate than a part joined as is (and the parts can't be joined after).
            if (codec !== 'h264' && avgBitRate > 0) job.sourceKbps = Math.round(avgBitRate / 1000);
            // A hardware encoder is held back by feeding it frames, not by its own speed: three
            // episodes at once is ~1.7x faster (measured on Intel QSV). libx264 already uses every
            // core, so running two at once is slower. (GPU decoding was tried: slower than CPU.)
            const lanes = enc[1] === 'libx264' ? 1 : 3;
            const encodeEpisode = async (i) => {
                const out = path.join(workDir, `v${String(i).padStart(4, '0')}.mp4`);
                let done = 0;
                const input = eps[i].video
                    ? ['-i', eps[i].path, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', fitFilter(W, H, fps, colourFilter(eps[i].video.colours))]
                    : ['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${fps}`, '-vf', `setsar=1,format=yuv420p,${colourFilter(colourTags(null), BT709)}`];
                const r = await runFFmpeg(job, ['-hide_banner', '-nostdin', '-y', ...input,
                    ...enc, '-g', '48', '-t', eps[i].duration.toFixed(6), '-progress', 'pipe:1', '-nostats', out],
                    { onProgressSec: (s) => { progress(s - done); done = s; } });
                if (aborted(job)) throw new Error('cancelled');
                if (r.code !== 0) throw new Error(`could not convert ${eps[i].name}: ${lastLine(r.tail)}`);
                progress(Math.max(0, eps[i].duration - done));
                pieces[i] = { file: out, duration: eps[i].duration };
            };
            let next = 0;
            await Promise.all(Array.from({ length: Math.min(lanes, eps.length) }, async () => {
                while (next < eps.length) {
                    if (aborted(job)) throw new Error('cancelled');
                    await encodeEpisode(next++);
                }
            }));
        } else {
            job.videoMode = 'copied';
            // Its episodes' average too: each piece split from it is exported at the bitrate of
            // the whole part, not of its own stretch: a busier piece could get another step, and
            // the series' pieces could then not be joined without re-encoding it.
            const secs = eps.reduce((s, e) => s + (e.video.bitRate > 0 ? e.duration : 0), 0);
            if (secs > 0) job.sourceKbps = Math.round(eps.reduce((s, e) => s + (e.video.bitRate > 0 ? e.video.bitRate * e.duration : 0), 0) / secs / 1000);
        }
        // Each episode occupies exactly its own duration on the timeline (matches the audio).
        const listFile = path.join(workDir, 'concat.txt');
        const quote = (p) => `'${p.replace(/'/g, "'\\''")}'`;
        fs.writeFileSync(listFile, pieces.map((pc) => `file ${quote(pc.file)}\nduration ${pc.duration.toFixed(6)}`).join('\n') + '\n');
        const r = await runFFmpeg(job, ['-hide_banner', '-nostdin', '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
            '-map', '0:v:0', '-c', 'copy', ...(copyable && eps[0].video.codec === 'hevc' ? ['-tag:v', 'hvc1'] : []), '-an', '-sn', '-dn', outPath]);
        if (r.code !== 0) throw Object.assign(new Error(`could not join video: ${lastLine(r.tail)}`), { tail: r.tail });
    }

    // Episode start times: handy for YouTube chapters and for finding an episode. Also how a
    // part joined earlier is recognised (same episodes in the same order).
    function episodesListText(part) {
        let t = 0;
        return part.episodes.map(e => { const l = `${fmtClock(t)} ${e.episode !== null ? `EP${e.episode}` : e.name}`; t += e.duration; return l; }).join('\n') + '\n';
    }
    const episodesListPath = (part) => part.outPath.replace(/\.(?:mp4|m4a)$/i, '_episodes.txt');

    // Joined before (same folder chosen again, or Continue after a restart): the finished file
    // is only ever renamed into place when complete, so it is reused when it holds the same
    // episodes and has their total length - and no file was written after it. (Dubbing a part
    // again renders its tabs over the same names and lengths; Join into one video must not keep
    // the old dub.)
    async function alreadyJoined(part, partDur) {
        try {
            if (!fs.existsSync(part.outPath) || fs.readFileSync(episodesListPath(part), 'utf8').replace(/\r/g, '') !== episodesListText(part)) return false;
            const joinedAt = fs.statSync(part.outPath).mtimeMs;
            if (part.episodes.some(e => fs.statSync(e.path).mtimeMs > joinedAt)) return false;
        } catch (e) { return false; }
        const info = await probe(part.outPath);
        const d = parseFloat(info.format && info.format.duration) || 0;
        return !info.error && Math.abs(d - partDur) < 1.5;
    }

    // Reads the episodes of every part (4 files at a time). Done inside the job, so the
    // request returns at once and the job can be stopped while its files are read.
    async function probeParts(job) {
        const all = job.parts.flatMap(part => part.files.map((file, i) => ({ part, file, i })));
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(4, all.length) }, async () => {
            while (next < all.length && !job.cancelled) {
                const { part, file, i } = all[next++];
                // Every file was readable when the folder was scanned: a read that fails now
                // (timed out beside other jobs, locked by a sync app) gets one more try.
                let info = await probe(file);
                if (info.error && !job.cancelled) {
                    await new Promise(r => setTimeout(r, 2000));
                    info = await probe(file);
                }
                const d = info.error ? null : describe(info);
                if (!d || (!d.video && !d.audio) || !(d.duration > 0) || d.undecodable) {
                    (part.unreadable = part.unreadable || []).push(`${path.basename(file)} (${info.error || (d && d.undecodable) || 'no audio or video'})`);
                    continue;
                }
                part.found[i] = { path: file, name: path.basename(file), episode: episodeNumber(path.basename(file)), ...d };
            }
        }));
        for (const part of job.parts) {
            part.episodes = part.found.filter(Boolean);
            delete part.found;
            if (!part.episodes.length && !job.cancelled) Object.assign(part, { status: 'error', error: 'none of its files can be read' });
            // Joined without it, the part would be missing an episode and still say "done".
            else if (part.unreadable && !job.cancelled) Object.assign(part, { status: 'error', error: `${part.unreadable.length} episode(s) could not be read: ${part.unreadable.slice(0, 3).join(', ')}` });
            delete part.unreadable;
            // No episode has video: the part is audio only, saved as .m4a.
            part.audioOnly = part.episodes.length > 0 && part.episodes.every(e => !e.video);
            if (part.audioOnly) part.outPath = part.outPath.replace(/\.mp4$/i, '.m4a');
        }
    }

    async function runJob(job) {
        try {

            await probeParts(job);
            for (let p = 0; p < job.parts.length; p++) {
                if (job.cancelled) break;
                const part = job.parts[p];
                if (part.status === 'error') continue;
                job.current = p;
                const partDur = part.episodes.reduce((s, e) => s + e.duration, 0);
                if (await alreadyJoined(part, partDur)) {
                    Object.assign(part, { status: 'done', percent: 100, reused: true });
                    console.log(`[Join] ${path.basename(part.outPath)}: already joined, reused`);
                    continue;
                }
                // Not enough space for it: said now, not after the whole join has run.
                const free = freeBytes(job.outDir);
                if (free !== null && free < spaceNeeded(part)) {
                    Object.assign(part, { status: 'error', error: noSpaceError(part, job.outDir).message });
                    console.warn(`[Join] Part ${p + 1}:`, part.error);
                    continue;
                }
                const workDir = path.join(job.outDir, `.join_tmp_${job.id.slice(0, 8)}_${p}`);
                fs.mkdirSync(workDir, { recursive: true });
                // Progress: audio pass + video pass (video pass is ~free when copied).
                let doneSec = 0;
                const weight = part.audioOnly ? 1 : 2;
                const progress = (sec) => {
                    doneSec = Math.max(0, doneSec + sec);
                    part.percent = Math.min(99, Math.round(doneSec / (partDur * weight) * 100));
                };
                try {
                    part.status = 'running';
                    if (part.audioOnly) {
                        const partial = partialPath(job, part); // each job its own: two jobs on one part never delete each other's
                        await buildPartAudio(job, part, partial, progress);
                        fs.renameSync(partial, part.outPath);
                        fs.writeFileSync(episodesListPath(part), episodesListText(part));
                        Object.assign(part, { status: 'done', percent: 100, videoMode: 'audio only' });
                        console.log(`[Join] ${path.basename(part.outPath)}: ${part.episodes.length} episodes, ${fmtClock(partDur)}, audio only`);
                        continue;
                    }
                    const audioPath = path.join(workDir, 'audio.m4a');
                    const videoPath = path.join(workDir, 'video.mp4');
                    // Audio and video at the same time; if one fails, the other is stopped.
                    job.partFailed = null;
                    const fail = (e) => {
                        if (!job.partFailed && !job.cancelled) {
                            job.partFailed = e;
                            killAll(job);
                            if (job.ahead && job.ahead.onProgress) job.ahead.drop(); // the one this part waits for
                        }
                        throw e;
                    };
                    const halves = await Promise.allSettled([
                        partSound(job, part, audioPath, progress).catch(fail),
                        buildPartVideo(job, part, workDir, videoPath, progress).catch(fail),
                    ]);
                    if (job.partFailed) throw job.partFailed;
                    const failedHalf = halves.find((h) => h.status === 'rejected');
                    if (failedHalf) throw failedHalf.reason;
                    part.videoMode = job.videoMode;
                    const partial = partialPath(job, part); // each job its own: two jobs on one part never delete each other's
                    const r = await runFFmpeg(job, ['-hide_banner', '-nostdin', '-y', '-i', videoPath, '-i', audioPath, '-map', '0:v:0', '-map', '1:a:0',
                        '-c', 'copy', ...(job.sourceKbps ? ['-metadata', `description=${sourceKbpsTag(job.sourceKbps)}`] : []),
                        '-movflags', '+faststart', '-shortest', partial]);
                    if (r.code !== 0) throw Object.assign(new Error(`could not combine audio and video: ${lastLine(r.tail)}`), { tail: r.tail });
                    fs.renameSync(partial, part.outPath);
                    fs.writeFileSync(episodesListPath(part), episodesListText(part));
                    part.status = 'done';
                    part.percent = 100;
                    console.log(`[Join] ${path.basename(part.outPath)}: ${part.episodes.length} episodes, ${fmtClock(partDur)}, video ${part.videoMode}`);
                } catch (e) {
                    if (job.cancelled) { part.status = 'cancelled'; break; }
                    part.status = 'error';
                    // Checked before its temporary files are removed (finally), while the disk is still full.
                    part.error = diskFull(job.outDir, e.tail || e.message) ? noSpaceError(part, job.outDir, e.message).message : e.message;
                    console.warn(`[Join] Part ${p + 1} failed:`, part.error);
                } finally {
                    // Retried: on Windows an FFmpeg that is still exiting keeps its files locked (EBUSY).
                    fs.rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 1000 }, () => { });
                    fs.rm(partialPath(job, part), { force: true, maxRetries: 10, retryDelay: 1000 }, () => { });
                }
            }
        } finally {
            job.status = job.cancelled ? 'cancelled' : job.parts.every(p => p.status === 'done') ? 'done' : 'finished_with_errors';
        }
    }

    // parts: [[filePath, ...], ...] in order (from the scan + the user's grouping), or a part as
    // { files: [filePath, ...] }.
    // partNumbers: each part's number in the series (1-based), for its file name. A job can
    // join any subset (e.g. parts 2 and 3 while part 1 is dubbed), so its own order isn't it.
    // fileName: the output's own name instead (one part only), e.g. a whole series in one video.
    // soundAhead: the files of the join that comes right after this one (its sound is made meanwhile).
    async function start({ parts, outDir, seriesName, partNumbers, fileName, soundAhead }) {
        if (!Array.isArray(parts) || !parts.length) throw new Error('No parts to join.');
        fs.mkdirSync(outDir, { recursive: true });
        sweepStaleJoinFiles(outDir);
        const safeName = String(seriesName || 'Drama').replace(/[<>:"/\\|?*]+/g, '').trim() || 'Drama';
        // A bare name (no folder), always .mp4 (.m4a when the result has no video).
        const ownName = parts.length === 1 && typeof fileName === 'string'
            ? fileName.replace(/[<>:"/\\|?*]+/g, '').replace(/\.[^.]*$/, '').trim() : '';
        const job = { id: crypto.randomUUID(), status: 'running', current: 0, cancelled: false, partFailed: null, procs: new Set(), outDir, repairedEpisodes: [], parts: [] };
        for (let p = 0; p < parts.length; p++) {
            const files = Array.isArray(parts[p]) ? parts[p] : (parts[p] && Array.isArray(parts[p].files) ? parts[p].files : []);
            if (files.length > MAX_EPISODES_PER_PART) throw new Error(`Part ${p + 1} has ${files.length} episodes; the maximum is ${MAX_EPISODES_PER_PART}.`);
            const number = Array.isArray(partNumbers) && partNumbers[p] > 0 ? partNumbers[p] : p + 1;
            // One entry per requested part, always: the caller matches status parts by position.
            job.parts.push({ files, found: [], episodes: [], status: 'queued', percent: 0, error: null,
                outPath: path.join(outDir, ownName ? `${ownName}.mp4` : `${safeName}_part${String(number).padStart(2, '0')}.mp4`) });
        }
        jobs.set(job.id, job);
        if (Array.isArray(soundAhead) && soundAhead.length && soundAhead.length <= MAX_EPISODES_PER_PART) makeSoundAhead(job, soundAhead);
        runJob(job);
        return job.id;
    }

    const partialPath = (job, part) => `${part.outPath}.${job.id.slice(0, 8)}.part.mp4`;

    // Work folders and half-joined files a crash, a Stop or a locked file left behind - each try
    // makes new ones, so they pile up (gigabytes of converted episodes). Only old ones: a job
    // running right now is never touched.
    const STALE_JOIN_MS = 6 * 60 * 60 * 1000;
    function sweepStaleJoinFiles(outDir) {
        let names = [];
        try { names = fs.readdirSync(outDir); } catch (e) { return; }
        for (const name of names) {
            // Only names partialPath makes (".<job id>.part.mp4"): Join into one video runs in the
            // user's export folder, where another app's ".part.mp4" may be.
            if (!/^\.join_tmp_/.test(name) && !/\.[0-9a-f]{8}\.part\.mp4$/i.test(name)) continue;
            const p = path.join(outDir, name);
            try {
                if (Date.now() - fs.statSync(p).mtimeMs > STALE_JOIN_MS) fs.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 }, () => { });
            } catch (e) { }
        }
    }

    function status(jobId) {
        const job = jobs.get(jobId);
        if (!job) return null;
        return {
            status: job.status, current: job.current, repairedEpisodes: job.repairedEpisodes,
            parts: job.parts.map(p => ({ status: p.status, percent: p.percent, error: p.error, outPath: p.outPath, videoMode: p.videoMode || null,
                reused: !!p.reused, episodes: p.episodes.length, duration: p.episodes.reduce((s, e) => s + e.duration, 0),
                first: p.episodes[0]?.episode ?? null, last: p.episodes[p.episodes.length - 1]?.episode ?? null }))
        };
    }

    function cancel(jobId) {
        const job = jobs.get(jobId);
        if (!job) return false;
        job.cancelled = true;
        killAll(job);
        if (job.ahead) job.ahead.drop();
        return true;
    }

    return { scan, start, status, cancel, episodeNumber };
}

module.exports = { createEpisodeJoiner, episodeNumber };
