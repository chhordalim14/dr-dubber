/* Series cover (Dub Whole Series ➔ Cover): the user's Google Flow routine.
 *   1. Khmer title (in the app): the Chinese poster (and the story, when known) with the title
 *      prompt ➔ 5 Khmer titles and the best one; any of them can be edited.
 *   2. Cover (in Google Flow): "Copy prompt for Flow" copies the cover prompt with that exact
 *      title in it; the picture Flow makes is imported ("Import cover…"). Or the app writes the
 *      title on the poster itself (js/cover-maker.js).
 * The cover waits in the app's storage (POST /api/save-cover { stash }) and is copied beside the
 * series' full video once it is joined (studio-main.js saveSeriesCover). One cover per episodes
 * folder, kept in localStorage; both prompts are the user's to edit (defaults: GET /api/cover-prompts,
 * backend/lib/cover-ai.js).
 *
 * When the full video is joined, the cover can also go inside it as its thumbnail (embedFor:
 * POST /api/embed-cover, no re-encoding).
 *
 * The pieces of the logo-only full video split under 4 GB get it on their first frames too
 * (firstFrameFor: POST /api/cover-first-frame, only the start of each piece encoded again).
 *
 * window.seriesCover: open({ folder, seriesName, story }), state(folder), setEnabled(folder, on),
 * saveFor(folder, target), embedFor(folder, video), firstFrameFor(folder, video), onChange(fn), isOpen().
 */
(() => {
  "use strict";
  const API = "http://localhost:3001/api";
  const STORE = "aiDubberSeriesCovers";
  const TITLE_PROMPT_KEY = "aiDubberCoverTitlePrompt";
  const IMAGE_PROMPT_KEY = "aiDubberCoverImagePrompt";
  const KEEP_FOLDERS = 30;
  const $ = (id) => document.getElementById(id);
  const toast = (msg, kind = "info") => (typeof showToast === "function" ? showToast(msg, kind) : console.log(msg));
  const icons = (root) => { try { window.lucide?.createIcons?.(root ? { root } : undefined); } catch (_) { } };
  const media = (p, v) => `${API}/audio?path=${encodeURIComponent(p)}${v ? `&v=${v}` : ""}`;
  const listeners = new Set();
  const emit = (folder) => listeners.forEach((fn) => { try { fn(folder); } catch (_) { } });

  // ── Saved covers, one per episodes folder ─────────────────────────────────
  const all = () => { try { return JSON.parse(localStorage.getItem(STORE) || "{}") || {}; } catch (e) { return {}; } };
  const state = (folder) => (folder && all()[folder]) || null;
  function put(folder, st) {
    const list = all();
    list[folder] = { ...st, at: Date.now() };
    const keep = Object.entries(list).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, KEEP_FOLDERS);
    try { localStorage.setItem(STORE, JSON.stringify(Object.fromEntries(keep))); } catch (e) { }
    emit(folder);
  }
  const fresh = () => ({ id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, enabled: true, posterPath: "", title: "", titles: [], best: "", notes: "", story: "", stashPath: "", made: "" });

  async function post(url, body) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.success) {
      const e = new Error(j.message || (j.error === "RATE_LIMIT_EXCEEDED" ? "All your Gemini keys are rate-limited. Try again in a minute." : j.error) || `The server answered ${res.status}.`);
      e.status = res.status;
      throw e;
    }
    return j;
  }
  const geminiKeys = () => { try { return JSON.parse(localStorage.getItem("aiDubberApiKeys") || "[]").filter(Boolean); } catch (e) { return []; } };

  let defaults = null; // { titlePrompt, imagePrompt }
  async function loadDefaults() {
    if (defaults) return defaults;
    try { defaults = await (await fetch(`${API}/cover-prompts`)).json(); } catch (e) { defaults = { titlePrompt: "", imagePrompt: "" }; }
    return defaults;
  }
  // The user's prompt, or "" for the default (the server fills it in).
  const promptOf = (key, dflt) => {
    const p = (localStorage.getItem(key) || "").trim();
    return p && p !== String(dflt || "").trim() ? p : "";
  };

  // Keeps a cover picture (a data URL or the app's own media URL, any size) as the series'
  // 1080 x 1920 JPEG. Returns its path.
  async function stash(st, src) {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.crossOrigin = "anonymous"; // drawn to a canvas that is read back
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("The picture could not be read. Use a JPG, PNG or WebP picture."));
      i.src = src;
    });
    const canvas = document.createElement("canvas");
    canvas.width = 1080;
    canvas.height = 1920;
    const ctx = canvas.getContext("2d");
    const scale = Math.max(1080 / img.naturalWidth, 1920 / img.naturalHeight); // fills 9:16, centred
    const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, (1080 - w) / 2, (1920 - h) / 2, w, h);
    const j = await post(`${API}/save-cover`, { stash: st.id, image: canvas.toDataURL("image/jpeg", 0.93) });
    return j.path;
  }

  // Copies a folder's cover beside the series' video ({ outputPath }) or into a folder
  // ({ folder, name }). Returns the path, or null when there is no cover or it is turned off.
  async function saveFor(folder, target) {
    const st = state(folder);
    if (!st || !st.enabled || !st.stashPath) return null;
    const j = await post(`${API}/save-cover`, { fromStash: st.id, ...target });
    return j.path;
  }

  // Puts a folder's cover inside the series' full video as its thumbnail. Returns the time it
  // took (ms), or null when there is no cover, it is turned off, or "inside the video" is off.
  async function embedFor(folder, video) {
    const st = state(folder);
    if (!st || !st.enabled || !st.stashPath || st.embed === false) return null;
    const j = await post(`${API}/embed-cover`, { fromStash: st.id, outputPath: video });
    return j.ms || 0;
  }

  // Puts a folder's cover on the first frames of a video already made (a piece of the logo-only
  // full video split under 4 GB): only its start is encoded again (POST /api/cover-first-frame),
  // and the cover goes inside it as its thumbnail in the same copy unless "inside the video" is
  // off. Returns { ms, attached }, or null when there is no cover or it is turned off.
  async function firstFrameFor(folder, video) {
    const st = state(folder);
    if (!st || !st.enabled || !st.stashPath) return null;
    const j = await post(`${API}/cover-first-frame`, { fromStash: st.id, outputPath: video, attach: st.embed !== false });
    return { ms: j.ms || 0, attached: !!j.attached };
  }

  function setEnabled(folder, on) {
    const st = state(folder);
    if (st) put(folder, { ...st, enabled: !!on });
  }

  // ── The window ──────────────────────────────────────────────────────────────
  const MARKUP = `
  <div id="modal-series-cover" class="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center hidden"
    role="dialog" aria-modal="true" aria-labelledby="sc-title">
    <div class="cv-window sc-window animate-modal-center">
      <div class="cv-head">
        <span class="cv-head-icon"><i data-lucide="sparkles"></i></span>
        <div class="min-w-0 flex-1">
          <h2 id="sc-title" class="cv-head-title">Series cover</h2>
          <p id="sc-sub" class="cv-head-sub font-khmer"></p>
        </div>
        <button type="button" id="sc-close" class="cv-icon-btn" title="Close"><i data-lucide="x"></i></button>
      </div>
      <div class="cv-body">
        <div class="sc-pictures">
          <figure class="sc-pic">
            <figcaption class="cv-section-title">Poster</figcaption>
            <div class="sc-frame">
              <img id="sc-poster-img" class="hidden" alt="">
              <div id="sc-poster-empty" class="sc-empty"><i data-lucide="image-plus"></i><span>No poster yet</span></div>
            </div>
            <button type="button" id="sc-choose" class="cv-btn cv-btn--sm"><i data-lucide="folder-open"></i>Choose poster…</button>
            <p id="sc-poster-note" class="cv-note sc-note"></p>
          </figure>
          <figure class="sc-pic">
            <figcaption class="cv-section-title">Cover</figcaption>
            <div class="sc-frame">
              <img id="sc-cover-img" class="hidden" alt="">
              <div id="sc-cover-empty" class="sc-empty"><i data-lucide="image-plus"></i><span>Make it in Google Flow, then import it here</span></div>
              <div id="sc-busy" class="cv-busy hidden"><i data-lucide="loader-2" class="animate-spin"></i><span id="sc-busy-text"></span></div>
            </div>
            <div class="sc-pic-btns">
              <button type="button" id="sc-import" class="cv-btn cv-btn--sm cv-btn--primary"><i data-lucide="upload"></i>Import cover…</button>
              <button type="button" id="sc-hand" class="cv-btn cv-btn--sm"><i data-lucide="type"></i>Write the title myself</button>
            </div>
            <p id="sc-cover-note" class="cv-note sc-note"></p>
          </figure>
        </div>
        <div class="cv-side custom-scrollbar">
          <section class="cv-section">
            <h3 class="cv-section-title">1 · Khmer title</h3>
            <span class="cv-label sc-label-wide">Original title (from the folder name)</span>
            <input id="sc-original" class="cv-text sc-original" type="text" spellcheck="false"
              placeholder="e.g. The Fake Girlfriend Is Actually the Real Boss">
            <p class="cv-note">The Khmer titles keep this title's meaning. Title 1 is the closest Khmer version of it.</p>
            <textarea id="sc-story" class="cv-text sc-text-sm" rows="2" spellcheck="false"
              placeholder="Story or synopsis (optional) - helps the AI choose a title"></textarea>
            <div class="sc-actions">
              <button type="button" id="sc-suggest" class="cv-btn"><i data-lucide="sparkles"></i>Suggest titles</button>
              <span id="sc-suggest-note" class="cv-note"></span>
            </div>
            <div id="sc-titles" class="sc-titles"></div>
            <span class="cv-label sc-label-wide">Title on the cover</span>
            <textarea id="sc-title-text" class="cv-text font-khmer" rows="2" lang="km" spellcheck="false"
              placeholder="ចំណងជើងជាភាសាខ្មែរ…"></textarea>
          </section>
          <section class="cv-section">
            <h3 class="cv-section-title">2 · Cover picture (Google Flow)</h3>
            <textarea id="sc-notes" class="cv-text sc-text-sm" rows="2" spellcheck="false"
              placeholder="Notes for this poster (optional), e.g. the title is gold with a red 3D shadow; keep the three characters"></textarea>
            <div class="sc-actions">
              <button type="button" id="sc-copy" class="cv-btn"><i data-lucide="copy"></i>Copy prompt for Flow</button>
              <span id="sc-copy-note" class="cv-note"></span>
            </div>
            <p class="cv-note">In Google Flow, add the poster and paste the prompt. Download the cover and import it here. A picture that is not 9:16 is cropped from the centre to fill it.</p>
          </section>
          <details class="sc-prompts">
            <summary>Prompts</summary>
            <div class="cv-section">
              <div class="sc-prompt-head"><span class="cv-label sc-label-wide">Title prompt</span>
                <button type="button" class="cv-chip" data-reset="title">Reset</button></div>
              <textarea id="sc-title-prompt" class="cv-text sc-prompt" rows="8" spellcheck="false"></textarea>
              <div class="sc-prompt-head"><span class="cv-label sc-label-wide">Cover prompt</span>
                <button type="button" class="cv-chip" data-reset="image">Reset</button></div>
              <textarea id="sc-image-prompt" class="cv-text sc-prompt" rows="8" spellcheck="false"></textarea>
              <p class="cv-note">In the cover prompt, {title} becomes the Khmer title and {notes} your notes for the poster.</p>
            </div>
          </details>
        </div>
      </div>
      <div class="cv-foot">
        <label class="cv-check"><input type="checkbox" id="sc-enabled"> <span id="sc-enabled-text">Save the cover beside the full video</span></label>
        <label class="cv-check" id="sc-embed-row" title="Finder, Windows Explorer, VLC and phone galleries show it. Facebook, TikTok and YouTube do not: choose the thumbnail there when you upload."><input type="checkbox" id="sc-embed"> <span>Also put it inside the video as its thumbnail</span></label>
        <span id="sc-saved" class="cv-saved" aria-live="polite"></span>
        <button type="button" id="sc-done" class="cv-btn cv-btn--primary"><i data-lucide="check"></i>Done</button>
      </div>
    </div>
  </div>`;

  let ui = null;
  let cur = null; // { folder, seriesName, st }
  let busy = "";

  const save = () => { if (cur) put(cur.folder, cur.st); };

  function build() {
    if (ui) return ui;
    document.body.insertAdjacentHTML("beforeend", MARKUP);
    ui = {};
    for (const id of ["modal-series-cover", "sc-sub", "sc-close", "sc-original", "sc-poster-img", "sc-poster-empty", "sc-choose", "sc-poster-note", "sc-cover-img", "sc-cover-empty",
      "sc-busy", "sc-busy-text", "sc-import", "sc-hand", "sc-cover-note", "sc-story", "sc-suggest", "sc-suggest-note", "sc-titles", "sc-title-text", "sc-notes", "sc-copy", "sc-copy-note",
      "sc-title-prompt", "sc-image-prompt", "sc-enabled", "sc-enabled-text", "sc-embed-row", "sc-embed", "sc-saved", "sc-done"]) {
      ui[id.replace(/^sc-/, "").replace(/-(\w)/g, (_, c) => c.toUpperCase())] = $(id);
    }

    ui.titleText.addEventListener("input", () => { cur.st.title = ui.titleText.value; save(); showTitles(); });
    ui.story.addEventListener("input", () => { cur.st.story = ui.story.value; save(); });
    ui.original.addEventListener("input", () => { cur.st.originalTitle = ui.original.value; save(); });
    ui.notes.addEventListener("input", () => { cur.st.notes = ui.notes.value; save(); });
    ui.enabled.addEventListener("change", () => { cur.st.enabled = ui.enabled.checked; save(); showEmbed(); });
    ui.embed.addEventListener("change", () => { cur.st.embed = ui.embed.checked; save(); });
    ui.titles.addEventListener("click", (e) => {
      const b = e.target.closest("[data-title]");
      if (!b) return;
      cur.st.title = b.dataset.title;
      ui.titleText.value = cur.st.title;
      save();
      showTitles();
    });
    ui.titlePrompt.addEventListener("input", () => { try { localStorage.setItem(TITLE_PROMPT_KEY, ui.titlePrompt.value); } catch (e) { } });
    ui.imagePrompt.addEventListener("input", () => { try { localStorage.setItem(IMAGE_PROMPT_KEY, ui.imagePrompt.value); } catch (e) { } });
    ui.modalSeriesCover.querySelectorAll("[data-reset]").forEach((b) => b.addEventListener("click", async () => {
      const d = await loadDefaults();
      if (b.dataset.reset === "title") { localStorage.removeItem(TITLE_PROMPT_KEY); ui.titlePrompt.value = d.titlePrompt || ""; }
      else { localStorage.removeItem(IMAGE_PROMPT_KEY); ui.imagePrompt.value = d.imagePrompt || ""; }
    }));

    ui.choose.addEventListener("click", choosePoster);
    ui.suggest.addEventListener("click", suggest);
    ui.copy.addEventListener("click", copyPrompt);
    ui.import.addEventListener("click", importCover);
    ui.hand.addEventListener("click", byHand);
    ui.done.addEventListener("click", close);
    ui.close.addEventListener("click", close);
    ui.modalSeriesCover.addEventListener("click", (e) => { if (e.target === ui.modalSeriesCover) close(); });
    document.addEventListener("keydown", (e) => {
      const editorOpen = $("modal-cover") && !$("modal-cover").classList.contains("hidden");
      if (e.key === "Escape" && !e.defaultPrevented && cur && !editorOpen && !ui.modalSeriesCover.classList.contains("hidden")) close();
    });
    icons(ui.modalSeriesCover);
    return ui;
  }

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function showTitles() {
    const st = cur.st;
    ui.titles.innerHTML = (st.titles || []).map((t) => `
      <button type="button" class="sc-title-card${t.khmer === st.title ? " is-on" : ""}" data-title="${esc(t.khmer)}" title="Use this title">
        <span class="sc-title-km font-khmer">${esc(t.khmer)}${t.khmer === st.best ? '<span class="sc-best">BEST</span>' : ""}</span>
        ${t.english ? `<span class="sc-title-en">${esc(t.english)}</span>` : ""}
        ${t.why ? `<span class="sc-title-why">${esc(t.why)}</span>` : ""}
      </button>`).join("");
  }

  function showPictures() {
    const st = cur.st;
    const hasPoster = !!st.posterPath;
    ui.posterImg.classList.toggle("hidden", !hasPoster);
    ui.posterEmpty.classList.toggle("hidden", hasPoster);
    if (hasPoster) ui.posterImg.src = media(st.posterPath);
    ui.posterNote.textContent = hasPoster ? `${st.posterFound ? "Found in the episodes folder: " : ""}${st.posterPath.split(/[\\/]/).pop()}` : "A JPG, PNG or WebP picture of the original poster.";
    const hasCover = !!st.stashPath;
    ui.coverImg.classList.toggle("hidden", !hasCover);
    ui.coverEmpty.classList.toggle("hidden", hasCover);
    if (hasCover) ui.coverImg.src = media(st.stashPath, st.stashedAt || 1);
    ui.coverNote.textContent = !hasCover ? "" : st.made === "hand" ? "Title written by the app" : st.importedName ? `Imported: ${st.importedName}` : "Imported";
  }

  // "Inside the video": only for the full video (an MP4), and only with the cover saved at all.
  function showEmbed() {
    ui.embedRow.classList.toggle("hidden", !cur.onFull);
    ui.embed.disabled = !ui.enabled.checked;
    ui.embedRow.classList.toggle("opacity-50", !ui.enabled.checked);
  }

  function setBusy(text) {
    busy = text || "";
    ui.busy.classList.toggle("hidden", !busy || !/cover|picture/i.test(busy));
    ui.busyText.textContent = busy;
    for (const b of [ui.suggest, ui.import, ui.hand, ui.choose]) b.disabled = !!busy;
  }

  async function choosePoster() {
    if (!window.electronAPI?.openFile) return toast("Choosing a poster needs the desktop app.", "error");
    const r = await window.electronAPI.openFile({
      title: "Choose the drama's poster",
      defaultPath: cur.st.posterPath || cur.folder,
      filters: [{ name: "Image", extensions: ["jpg", "jpeg", "png", "webp"] }],
    });
    if (!r || r.canceled || !r.filePath) return;
    cur.st.posterPath = r.filePath;
    cur.st.posterFound = false;
    save();
    showPictures();
  }

  async function suggest() {
    const mine = cur;
    if (!mine.st.posterPath && !mine.st.story.trim() && !(mine.st.originalTitle || "").trim()) return toast("Choose the poster picture first.", "warning");
    setBusy("Reading the poster…");
    ui.suggestNote.textContent = "Reading the poster…";
    const slow = setTimeout(() => { if (cur === mine) ui.suggestNote.textContent = "Google is busy - still trying (up to a few minutes)…"; }, 30000);
    try {
      const d = await loadDefaults();
      const j = await post(`${API}/cover-titles`, {
        posterPath: mine.st.posterPath || null,
        seriesName: mine.seriesName,
        originalTitle: (mine.st.originalTitle || "").trim(),
        story: mine.st.story || mine.story || "",
        prompt: promptOf(TITLE_PROMPT_KEY, d.titlePrompt),
        apiKeys: geminiKeys(),
        model: localStorage.getItem("aiDubberModel") || "gemini-3.8-flash",
      });
      mine.st.titles = j.titles;
      mine.st.best = j.best;
      if (!mine.st.title.trim()) mine.st.title = j.best;
      put(mine.folder, mine.st);
      if (cur === mine) {
        ui.titleText.value = mine.st.title;
        showTitles();
        ui.suggestNote.textContent = `${j.titles.length} titles · tap one to use it`;
      }
    } catch (e) {
      if (cur === mine) ui.suggestNote.textContent = "";
      toast(`Titles: ${e.message}`, "error");
    } finally {
      clearTimeout(slow);
      if (cur === mine) setBusy("");
    }
  }

  // The cover prompt with this title (and the notes) in it, on the clipboard for Google Flow.
  async function copyPrompt() {
    const mine = cur;
    if (!mine.st.title.trim()) return toast("Write the Khmer title first (or tap Suggest titles).", "warning");
    try {
      const d = await loadDefaults();
      const j = await post(`${API}/cover-flow-prompt`, {
        title: mine.st.title.trim(),
        notes: mine.st.notes,
        prompt: promptOf(IMAGE_PROMPT_KEY, d.imagePrompt),
      });
      await navigator.clipboard.writeText(j.text);
      if (cur === mine) ui.copyNote.textContent = "Copied. Paste it in Google Flow with the poster.";
      toast("Prompt copied for Google Flow.", "success");
    } catch (e) {
      toast(`Copy: ${e.message}`, "error");
    }
  }

  // The finished cover from Google Flow (or anywhere): kept as the series' 1080 x 1920 JPEG.
  async function importCover() {
    const mine = cur;
    if (!window.electronAPI?.openFile) return toast("Importing a cover needs the desktop app.", "error");
    const r = await window.electronAPI.openFile({
      title: "Import the cover",
      defaultPath: mine.st.importedPath || mine.folder,
      filters: [{ name: "Image", extensions: ["jpg", "jpeg", "png", "webp"] }],
    });
    if (!r || r.canceled || !r.filePath) return;
    setBusy("Importing the cover…");
    try {
      mine.st.stashPath = await stash(mine.st, media(r.filePath, Date.now()));
      mine.st.stashedAt = Date.now();
      mine.st.made = "import";
      mine.st.importedPath = r.filePath;
      mine.st.importedName = r.filePath.split(/[\\/]/).pop();
      mine.st.enabled = true;
      put(mine.folder, mine.st);
      if (cur === mine) { ui.enabled.checked = true; showPictures(); }
      toast("Cover imported for the series.", "success");
    } catch (e) {
      toast(`Cover: ${e.message}`, "error");
    } finally {
      if (cur === mine) setBusy("");
    }
  }

  // The app writes the title on the poster (the Export Settings cover editor, with the poster as
  // its picture); "Use this cover" makes it the series cover.
  function byHand() {
    const mine = cur;
    if (!mine.st.posterPath) return toast("Choose the poster picture first.", "warning");
    if (!window.coverMaker) return;
    window.coverMaker.open({
      cover: mine.st.handCover ? { ...mine.st.handCover, title: mine.st.title || mine.st.handCover.title } : window.coverMaker.fresh(mine.st.title),
      source: { image: media(mine.st.posterPath) },
      ideas: (mine.st.titles || []).map((t) => t.khmer),
      onChange: (c) => { mine.st.handCover = c; },
      onUse: async (jpeg, c) => {
        mine.st.handCover = c;
        if (c.title.trim()) mine.st.title = c.title;
        mine.st.stashPath = await stash(mine.st, jpeg);
        mine.st.stashedAt = Date.now();
        mine.st.made = "hand";
        mine.st.enabled = true;
        put(mine.folder, mine.st);
        if (cur === mine) { ui.titleText.value = mine.st.title; ui.enabled.checked = true; showPictures(); showTitles(); }
        toast("Cover saved for the series.", "success");
      },
    });
  }

  // ctx: { folder, seriesName, story (a synopsis already known, e.g. from Title AI), where }
  async function open(ctx) {
    if (!ctx || !ctx.folder) return toast("Choose the episodes folder first.", "warning");
    build();
    const st = { ...fresh(), ...(state(ctx.folder) || {}) };
    cur = { folder: ctx.folder, seriesName: ctx.seriesName || "", story: ctx.story || "", st, onFull: ctx.where !== "in the export folder" };
    ui.sub.textContent = `${cur.seriesName || ctx.folder.split(/[\\/]/).filter(Boolean).pop()} · ${ctx.where || "saved beside the full video"}`;
    ui.enabledText.textContent = ctx.where === "in the export folder" ? "Save the cover in the export folder" : "Save the cover beside the full video";
    ui.story.value = st.story || "";
    ui.original.value = st.originalTitle || "";
    ui.story.placeholder = cur.story ? "Story or synopsis (optional) - Title AI's synopsis is used when this is empty" : "Story or synopsis (optional) - helps the AI choose a title";
    ui.titleText.value = st.title || "";
    ui.notes.value = st.notes || "";
    ui.enabled.checked = st.enabled !== false;
    ui.embed.checked = st.embed !== false;
    showEmbed();
    ui.suggestNote.textContent = st.titles?.length ? `${st.titles.length} titles · tap one to use it` : "";
    ui.copyNote.textContent = "";
    setBusy("");
    showTitles();
    showPictures();
    ui.modalSeriesCover.classList.remove("hidden");
    const d = await loadDefaults();
    ui.titlePrompt.value = localStorage.getItem(TITLE_PROMPT_KEY) || d.titlePrompt || "";
    ui.imagePrompt.value = localStorage.getItem(IMAGE_PROMPT_KEY) || d.imagePrompt || "";
    // From the episodes folder: its poster, when none was chosen, and the drama's title in its
    // name (e.g. "The Fake Girlfriend Is Actually the Real Boss"), until the user wrote one.
    if (!st.posterPath || st.originalTitle === undefined) {
      try {
        const j = await post(`${API}/cover-folder`, { folder: ctx.folder });
        if (cur && cur.st === st) {
          if (j.path && !st.posterPath) {
            st.posterPath = j.path;
            st.posterFound = true;
            showPictures();
          }
          if (st.originalTitle === undefined) {
            st.originalTitle = j.originalTitle || "";
            ui.original.value = st.originalTitle;
          }
          save();
        }
      } catch (e) { /* none */ }
    }
    save();
  }

  function close() {
    if (!cur) return;
    const folder = cur.folder;
    save();
    cur = null;
    ui.modalSeriesCover.classList.add("hidden");
    emit(folder); // once more, closed: what waits for the title to be final (isOpen) goes on
  }

  // isOpen(): the window is open - its title may still be being typed.
  window.seriesCover = { open, close, isOpen: () => !!cur, state, setEnabled, saveFor, embedFor, firstFrameFor, onChange: (fn) => listeners.add(fn), media };
})();
