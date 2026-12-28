// Series cover (Dub Whole Series → Cover, frontend/js/series-cover.js): the user's own two-step
// Google Flow routine.
//   1. Title (in the app): the Chinese poster (+ the story, when known) and the title prompt →
//      5 Khmer titles and the best one for the cover.
//   2. Cover (in Google Flow): the cover prompt with that exact Khmer title filled in is copied
//      for Flow; the finished picture is imported into the app.
// Both prompts are the user's, editable in the Cover window; these are the defaults. Pure: the
// routes (routes/cover-ai.js) do the requests.

const path = require('path');

// The user's title prompt, word for word.
const DEFAULT_TITLE_PROMPT = `AI Prompt: Generate Khmer Drama Cover Titles
You are a professional Khmer drama title writer specializing in viral Facebook video covers, Chinese short dramas, romance dramas, revenge stories, and billionaire dramas for Cambodian audiences.
Your Task
Analyze the drama story, screenshots, poster, or synopsis I provide, then generate compelling Khmer titles suitable for a vertical drama cover (9:16).
Title Requirements
1. Write in natural, fluent Khmer that Cambodian audiences can easily understand.
2. Make the title emotional, dramatic, suspenseful, and curiosity-driven.
3. Highlight the most interesting conflict, secret identity, betrayal, revenge, romance, or unexpected twist.
4. Make the audience curious enough to click and watch the drama.
5. Use simple, powerful words instead of complicated sentences.
6. Keep each title concise enough to fit on a vertical video cover, ideally 1–2 lines or approximately 5–15 Khmer words, depending on the wording.
7. Do not invent story details that are not supported by the provided material.
8. Avoid generic titles, awkward translations, incorrect Khmer spelling, and misleading clickbait.
9. Preserve the original meaning of the story while adapting the wording to appeal to Khmer viewers.
Generate These Results
- Title 1: The most powerful and clickable title.
- Title 2: A romantic and emotional version.
- Title 3: A shocking twist or mystery version.
- Title 4: A revenge or conflict-focused version.
- Title 5: A short, powerful cover title.
For each title, provide:
- Khmer title.
- English meaning.
- A brief explanation of why it attracts viewers.
Finally, select the BEST TITLE FOR THE COVER and present it exactly as it should appear on the image.
Important
The final Khmer title must be carefully checked for spelling, natural wording, and readability. Do not add episode numbers unless requested. Do not generate or edit the cover image; focus only on the title text.
I will now provide the drama poster, screenshots, story, or synopsis for you to analyze.`;

// The user's cover prompt, made general: it was written for one poster (three characters, a
// restaurant, a yellow-gold title), so those details now say "copy the original's own". {title}
// is the Khmer title; {notes} the series' own notes (left out when there are none).
const DEFAULT_IMAGE_PROMPT = `Edit my original Chinese movie poster into a 9:16 vertical poster (1080 × 1920).

**MAIN TASK: Replace the original Chinese title with Khmer text while preserving the EXACT original title design style and colors.**

**Exact Khmer title:**
{title}

### TITLE STYLE — COPY THE ORIGINAL CHINESE TITLE

Use the original Chinese title as the direct visual reference.

Do NOT create a new typography style. Do NOT change the original color palette.

Reproduce the original title's exact visual characteristics:

- Its fill colors and gradients.
- Its outlines (color and thickness).
- Its 3D extrusion, drop shadows and glow.
- Its letter shape, thickness, proportions and visual weight.
- Its surface texture.
- Any decorative ornaments or flourishes around the lettering.

The Khmer lettering must look as if it was originally designed as part of this same Chinese poster.

### KHMER LETTERING

Replace ONLY the Chinese characters with the exact Khmer title.

Use artistic, bold Khmer display lettering that follows the original Chinese title's shape, thickness, proportions, and visual weight.

Preserve correct Khmer character shaping, vowel placement, diacritics, and subscripts.

Do not use ordinary plain Khmer text.

Do not stretch, merge, overlap, or distort Khmer characters.

### PRESERVE EVERYTHING ELSE

- Keep every person unchanged: faces, clothing, hairstyles, and poses.
- Keep the original background, objects, lighting, and atmosphere.
- Do not redesign or regenerate the scene.
- Do not change the poster's overall color grading.
- If the poster is not 9:16, extend its background naturally to fill 9:16; never stretch people or cut them off.
{notes}
**IMPORTANT:** The final result should look like the original Chinese poster with its Chinese title professionally localized into Khmer. Only the language changes. The original typography style, colors, outlines, shadows, and decorative effects remain visually consistent.

Resolution: 1080 × 1920, aspect ratio 9:16.`;

// The title prompt asks for a list in words; the app needs it as data.
const TITLE_JSON_INSTRUCTION = `

Answer with JSON only, in this shape (the 5 titles in the order above):
{"titles":[{"khmer":"<Khmer title>","english":"<English meaning>","why":"<why it attracts viewers>"}],"best":"<the best Khmer title for the cover, exactly as it should appear on the image>"}`;

const TITLE_SCHEMA = {
    type: 'OBJECT',
    properties: {
        titles: {
            type: 'ARRAY',
            items: {
                type: 'OBJECT',
                properties: { khmer: { type: 'STRING' }, english: { type: 'STRING' }, why: { type: 'STRING' } },
                required: ['khmer'],
            },
        },
        best: { type: 'STRING' },
    },
    required: ['titles', 'best'],
};

// The model's thinking counts too: with 8192 it could use them up and the titles came cut off.
const TITLE_MAX_TOKENS = 32768;

const IMAGE_MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const POSTER_MAX_BYTES = 15 * 1024 * 1024;

const clean = (s, max) => String(s == null ? '' : s).replace(/\r/g, '').trim().slice(0, max);

// The drama's own title in a folder name, e.g. "[1080p] The Fake Girlfriend Is Actually the Real
// Boss (EP1-80)" -> "The Fake Girlfriend Is Actually the Real Boss". Episode counts, sizes and tags
// go; with Chinese and English both there, the English. "" when there is no title in it.
function titleFromFolder(name) {
    let s = String(name || '').split(/[\\/]/).filter(Boolean).pop() || '';
    s = s.replace(/[_.]+/g, ' ')
        .replace(/[\[(（【{][^\])）】}]*[\])）】}]/g, ' ') // [1080p], (EP1-80), 【全集】
        .replace(/第?\s*\d+(?:\s*[-~–]\s*\d+)?\s*集|全集|完结|完整版|高清/g, ' ') // 1-60集, 第3集
        .replace(/\b(?:ep|eps|episodes?|part)\s*\d+(?:\s*[-~–]\s*\d+)?\b/gi, ' ')
        .replace(/\b\d+\s*[-~–]\s*\d+\b/g, ' ')
        .replace(/\b(?:\d{3,4}p|[248]k|hd|fhd|uhd|full|complete|end|web-?dl|x26[45]|h26[45])\b/gi, ' ')
        .replace(/\s+/g, ' ').trim();
    const latin = s.match(/[A-Za-z][A-Za-z0-9'’,!?:&\- ]*[A-Za-z0-9!?'’]/g) || [];
    const english = latin.sort((a, b) => b.length - a.length)[0] || '';
    if (english.split(/\s+/).length >= 2) return english.trim();
    return /[\u3400-\u9fff]/.test(s) || /[A-Za-z]{3}/.test(s) ? s.replace(/^[\s\-–~]+|[\s\-–~]+$/g, '') : '';
}

// The drama's real title, when known: every Khmer title has to keep its meaning. Put right after
// the user's prompt, so it is read as a rule, not as one more line of material.
const originalTitleRule = (t) => `

THE DRAMA'S ORIGINAL TITLE: "${t}"
This is the drama's real title. Every Khmer title must keep its meaning: the same characters, the same relationship, the same twist or secret identity. Title 1 must be the closest natural Khmer version of this title (adapted for Khmer viewers, not word for word). The other titles may change the style, never the meaning. The BEST TITLE FOR THE COVER must also keep this title's meaning.`;

// The request for step 1. image: { mimeType, data (base64) } or null. originalTitle: the drama's
// own title (titleFromFolder, edited by the user).
function buildTitleRequest({ prompt, seriesName, originalTitle, story, image }) {
    const original = clean(originalTitle, 300);
    const material = [
        'MATERIAL:',
        original && `Original title: ${original}`,
        clean(seriesName, 300) && clean(seriesName, 300) !== original && `Folder / series name: ${clean(seriesName, 300)}`,
        clean(story, 6000) && `Story / synopsis:\n${clean(story, 6000)}`,
        image ? 'The drama poster is attached.' : '',
    ].filter(Boolean).join('\n');
    const parts = [{ text: `${clean(prompt, 20000) || DEFAULT_TITLE_PROMPT}${original ? originalTitleRule(original) : ''}${TITLE_JSON_INSTRUCTION}\n\n${material}` }];
    if (image) parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });
    return {
        contents: [{ role: 'user', parts }],
        generationConfig: { responseMimeType: 'application/json', responseSchema: TITLE_SCHEMA, maxOutputTokens: TITLE_MAX_TOKENS },
    };
}

// The JSON object with "titles" in a model's answer (Title AI reads its answers with this too):
// the whole text, or the object inside a fence or other words (Gmail accounts add some). An answer
// cut off at its size limit keeps the titles that are complete. null when there are none.
function readTitlesJson(text) {
    const s = String(text || '').trim();
    const inside = s.match(/\{[\s\S]*\}/);
    for (const t of [s, inside && inside[0]]) {
        if (!t) continue;
        try {
            const v = JSON.parse(t);
            if (v && Array.isArray(v.titles) && v.titles.length) return v;
        } catch (e) { /* the next way */ }
    }
    const titles = [];
    for (const m of s.match(/\{[^{}]*"khmer(?:Title)?"[^{}]*\}/g) || []) {
        try { titles.push(JSON.parse(m)); } catch (e) { /* not a complete one */ }
    }
    if (!titles.length) return null;
    const synopsis = s.match(/"synopsis"\s*:\s*("(?:[^"\\]|\\.)*")/);
    let story = '';
    try { story = synopsis ? JSON.parse(synopsis[1]) : ''; } catch (e) { /* without it */ }
    return { titles, synopsis: story };
}

// The model's answer to step 1 → { titles: [{ khmer, english, why }], best }, or null.
function parseTitles(text) {
    const parsed = readTitlesJson(text);
    if (!parsed) return null;
    const titles = parsed.titles
        .map((t) => ({ khmer: clean(t && (t.khmer || t.khmerTitle), 300), english: clean(t && (t.english || t.englishTitle), 300), why: clean(t && (t.why || t.reasoning), 600) }))
        .filter((t) => t.khmer);
    if (!titles.length) return null;
    const best = clean(parsed.best, 300) || titles[0].khmer;
    return { titles, best };
}

// The words for step 2 (pasted into Google Flow): the title and the series' notes put into the prompt. A prompt the user
// rewrote without {title} still gets the exact title.
function buildImagePrompt(prompt, title, notes) {
    const t = clean(title, 300);
    const n = clean(notes, 2000);
    let p = clean(prompt, 20000) || DEFAULT_IMAGE_PROMPT;
    const notesBlock = n ? `\n### MORE ABOUT THIS POSTER\n\n${n}\n` : '';
    p = p.includes('{notes}') ? p.split('{notes}').join(notesBlock) : p + (n ? `\n${notesBlock}` : '');
    return p.includes('{title}') ? p.split('{title}').join(t) : `${p}\n\nExact Khmer title:\n${t}`;
}

// Which picture in the episodes folder is the poster: one named like a poster, else the biggest.
// files: [{ name, size }] (images only are considered).
function pickPoster(files) {
    const images = (files || []).filter((f) => f && IMAGE_MIME[path.extname(f.name || '').toLowerCase()] && f.size > 0 && f.size <= POSTER_MAX_BYTES);
    if (!images.length) return null;
    const named = (f) => (/poster|cover|封面|海报|海報|ប័ណ្ណ|ក្រប|thumb|folder|main/i.test(f.name) ? 1 : 0);
    return [...images].sort((a, b) => named(b) - named(a) || b.size - a.size)[0].name;
}

module.exports = {
    DEFAULT_TITLE_PROMPT,
    DEFAULT_IMAGE_PROMPT,
    TITLE_SCHEMA,
    IMAGE_MIME,
    POSTER_MAX_BYTES,
    TITLE_MAX_TOKENS,
    buildTitleRequest,
    readTitlesJson,
    parseTitles,
    buildImagePrompt,
    pickPoster,
    titleFromFolder,
};
