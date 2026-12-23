// Dub Whole Series' logo-only copy of a tab ("<name>_Dubbed_logo.mp4", lineup { logoOnly }) next to
// the tab's export. When the export has no sponsor banner and no clip cut into it, the two show the
// same picture: the copy was a second encode of the same video (2026-12-23: every copy of a
// 5-part series was the export again, frame for frame and sample for sample, at 2.5-5 min a tab
// on a Mac's one video encoder). Then the copy is made from the export instead:
//   'file'  - the same sound too: the export's file is copied (a clone on APFS: no time, no space).
//   'video' - its own sound ("Keep the music in the logo-only video"): the export's video stream
//             is copied as it is and only the sound is mixed.
//   null    - the pictures differ (banner, clips, another logo or cover): rendered as before.

// main / copy: branding.forRender's answers for the export's lineup and the copy's.
// tabLength: the tab's length (s) - a sponsor clip outside it is not cut into this tab.
function logoCopyPlan({ main, copy, tabLength, sameCover, sameSound }) {
    if (!main || !copy || !sameCover) return null;
    if (main.banner) return null;
    if ((main.before || []).length || (main.after || []).length) return null;
    const len = +tabLength > 0 ? +tabLength : null;
    // The render leaves out an insert before 0 or within 0.05 s of the end (render_service.js);
    // with the length unknown every insert counts.
    const inside = (main.inserts || []).filter((c) => c && +c.at >= 0 && (len === null || +c.at < len - 0.05));
    if (inside.length) return null;
    if (JSON.stringify(main.logo || null) !== JSON.stringify(copy.logo || null)) return null;
    return sameSound ? 'file' : 'video';
}

module.exports = { logoCopyPlan };
