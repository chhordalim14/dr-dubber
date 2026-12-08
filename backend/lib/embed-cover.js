// A JPEG put inside an MP4 as its thumbnail (an "attached picture": Finder, Quick Look, Windows
// Explorer, VLC and phone galleries show it). No re-encoding: the video, audio and subtitles are
// copied as they are into a new file beside the video, which then replaces it, so the time is
// the disk's (a 2 GB video: about 10-20 s on an SSD). Checked 2026-12-08 with ffmpeg 8.1: Quick
// Look shows the embedded cover instead of the first frame.
// Used for Dub Whole Series' full video (routes/render.js POST /embed-cover).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// Only these can carry a cover this way (MKV would need an attachment, not a stream).
const EMBED_EXTS = new Set(['.mp4', '.m4v', '.mov']);

// ffmpeg's arguments. 0:V:0 is the video's real picture (capital V leaves out a cover it may
// already have, so a second run replaces the cover instead of adding one).
function embedArgs(video, cover, out) {
    return ['-hide_banner', '-nostdin', '-y', '-i', video, '-i', cover,
        '-map', '0:V:0', '-map', '0:a?', '-map', '0:s?', '-map', '1:v:0',
        '-c', 'copy', '-map_metadata', '0',
        '-disposition:v:0', 'default', '-disposition:v:1', 'attached_pic',
        '-movflags', '+faststart', '-f', path.extname(video).toLowerCase() === '.mov' ? 'mov' : 'mp4', out];
}

// Puts cover (a JPEG file) inside video. Resolves { ms }; rejects with a message for the user.
// The video is only replaced by a finished copy of about its size: a failure leaves it untouched.
function embedCover({ ffmpeg, video, cover, trackProcess = null }) {
    return new Promise((resolve, reject) => {
        if (!EMBED_EXTS.has(path.extname(video).toLowerCase())) {
            return reject(new Error('Only an MP4 or MOV video can carry a cover inside it.'));
        }
        const temp = path.join(path.dirname(video), `.${path.basename(video)}.cover-${process.pid}-${Date.now()}.part`);
        const t0 = Date.now();
        const proc = spawn(ffmpeg, embedArgs(video, cover, temp), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        if (trackProcess) trackProcess(proc);
        let tail = '';
        proc.stderr.on('data', (d) => { tail = (tail + d.toString('utf8')).slice(-2000); });
        const drop = () => { try { fs.unlinkSync(temp); } catch (_) { } };
        proc.on('error', (e) => { drop(); reject(new Error(`ffmpeg did not start: ${e.message}`)); });
        proc.on('close', (code) => {
            try {
                if (code !== 0) throw new Error(tail.trim().split('\n').pop() || `ffmpeg stopped (code ${code})`);
                const before = fs.statSync(video).size;
                const after = fs.statSync(temp).size;
                // The copy holds every byte of the video and audio: a much smaller one lost some.
                if (after < before * 0.95) throw new Error(`the copy came out too small (${after} of ${before} bytes)`);
                fs.renameSync(temp, video);
                resolve({ ms: Date.now() - t0 });
            } catch (e) {
                drop();
                reject(e);
            }
        });
    });
}

module.exports = { embedCover, embedArgs, EMBED_EXTS };
