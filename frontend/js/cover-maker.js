/* Cover: a 9:16 picture (1080 x 1920) for the dubbed video, made from one of its frames with a
 * Khmer title written on it, saved beside the exported video as "<video name>_cover.jpg".
 *
 * The cover is drawn in the page (a canvas), not by FFmpeg: Chromium shapes Khmer correctly, and
 * the editor's preview is then exactly the saved picture. Each tab keeps its own cover
 * (proj.cover, see normalize()); the look (size, colours, band, position) carries over to new tabs.
 * studio-main.js opens the editor from Export Settings and, after an export, saves the cover
 * next to the video (POST /api/save-cover, backend/routes/render.js).
 *
 * window.coverMaker: open(ctx), render(cover, source), save(jpeg, target), thumb(canvas, cover,
 * source), normalize(cover), coverName(videoName).
 * Pure parts (also for Node: tests/cover-maker.test.js): normalize, imageBox, wrapTitle,
 * balancedTitle, titleBox, coverName.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.coverMaker = api;
})(typeof window !== "undefined" ? window : null, function (win) {
  "use strict";

  const W = 1080;
  const H = 1920;
  const FONT = '"Kantumruy Pro", "KantumruyPro", "Khmer OS Battambang", sans-serif';
  const LINE_HEIGHT = 1.55; // Khmer stacks vowels above and subscripts below: tall lines
  const TEXT_WIDTH = 0.88; // of the cover's width, for the longest title line
  const STYLE_KEY = "aiDubberCoverStyle";

  const DEFAULTS = {
    enabled: true, // saved beside the video at each export of this tab
    time: null, // the frame, in seconds (null: the frame on screen when the editor opens)
    fit: "fill", // fill: the frame cut to 9:16; whole: all of it, on a blurred copy of itself
    zoom: 1, // 1-3
    panX: 0.5, // where the picture sits in the room it has to move (0-1)
    panY: 0.5,
    title: "",
    size: 104, // px on the 1080 px wide cover
    color: "#ffffff",
    outline: "#000000",
    outlineW: 8, // px; 0 for none
    band: false, // a box behind the title
    bandColor: "#000000",
    bandOpacity: 60, // %
    y: 0.78, // the title's middle, from the top (0-1)
  };
  // What carries over to the next tab's cover: the look, never the frame or the words.
  const STYLE_FIELDS = ["fit", "size", "color", "outline", "outlineW", "band", "bandColor", "bandOpacity", "y"];

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const num = (v, d, lo, hi) => (Number.isFinite(+v) && v !== null && v !== "" ? clamp(+v, lo, hi) : d);
  const hex = (v, d) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : d);

  // A cover with every field present and in range (old, partial or hand-edited ones included).
  function normalize(c) {
    const s = c && typeof c === "object" ? c : {};
    return {
      enabled: s.enabled !== false,
      time: Number.isFinite(+s.time) && s.time !== null && s.time !== "" ? Math.max(0, +s.time) : null,
      fit: s.fit === "whole" ? "whole" : "fill",
      zoom: num(s.zoom, DEFAULTS.zoom, 1, 3),
      panX: num(s.panX, DEFAULTS.panX, 0, 1),
      panY: num(s.panY, DEFAULTS.panY, 0, 1),
      title: typeof s.title === "string" ? s.title.slice(0, 300) : "",
      size: num(s.size, DEFAULTS.size, 40, 220),
      color: hex(s.color, DEFAULTS.color),
      outline: hex(s.outline, DEFAULTS.outline),
      outlineW: num(s.outlineW, DEFAULTS.outlineW, 0, 30),
      band: s.band === true,
      bandColor: hex(s.bandColor, DEFAULTS.bandColor),
      bandOpacity: num(s.bandOpacity, DEFAULTS.bandOpacity, 0, 100),
      y: num(s.y, DEFAULTS.y, 0.05, 0.95),
    };
  }

  // Where the frame is drawn on the cover: scaled to cover it (fill) or to fit inside it
  // (whole), times the zoom, then placed by pan within the room it has. The drawn rectangle
  // may stick out of the cover; the canvas cuts it. rangeX/Y: how far (cover px) the picture
  // moves when pan goes from 0 to 1 (negative when it is smaller than the cover).
  function imageBox(srcW, srcH, cover) {
    const c = normalize(cover);
    if (!(srcW > 0 && srcH > 0)) return null;
    const scale = (c.fit === "whole" ? Math.min(W / srcW, H / srcH) : Math.max(W / srcW, H / srcH)) * c.zoom;
    const dw = srcW * scale;
    const dh = srcH * scale;
    return { dx: (W - dw) * c.panX, dy: (H - dh) * c.panY, dw, dh, rangeX: W - dw, rangeY: H - dh };
  }

  // ── Title lines ─────────────────────────────────────────────────────────────
  // Khmer is written without spaces between words: break between words (ICU's Khmer
  // dictionary, through Intl.Segmenter), then, for a word too long for a line on its own,
  // between letter clusters, never tearing a vowel sign or subscript off its consonant.
  const SL = (win && win.SubtitleLayout) || (typeof require === "function" ? (() => { try { return require("./subtitle-layout.js"); } catch (e) { return null; } })() : null);
  const words = (() => {
    try {
      return typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter("km", { granularity: "word" }) : null;
    } catch (e) {
      return null;
    }
  })();
  const COMBINING = /[឴-៓៝‌‍]/;
  const safeBreak = (s, i) => (SL && SL.canBreakBefore ? SL.canBreakBefore(s, i) : !COMBINING.test(s[i]) && s[i - 1] !== "្");

  function splitWord(word, maxWidth, measure) {
    const out = [];
    let rest = word;
    while (rest && measure(rest) > maxWidth) {
      let cut = rest.length - 1;
      while (cut > 0 && (measure(rest.slice(0, cut)) > maxWidth || !safeBreak(rest, cut))) cut--;
      if (cut <= 0) break; // one cluster wider than the line: leave it whole
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    if (rest) out.push(rest);
    return out;
  }

  // The title as lines no wider than maxWidth (measure(text) gives a width). An Enter in the
  // title always starts a new line.
  function wrapTitle(text, maxWidth, measure) {
    const lines = [];
    for (const para of String(text || "").replace(/\r/g, "").split("\n")) {
      const clean = para.replace(/[ \t ]+/g, " ").trim();
      if (!clean) continue;
      const parts = words ? [...words.segment(clean)].map((s) => s.segment) : clean.split(/(?<= )/);
      let line = "";
      for (const part of parts) {
        const next = line + part;
        if (!line || measure(next.trim()) <= maxWidth) {
          line = next;
        } else {
          lines.push(line.trim());
          line = part.trimStart();
        }
        if (measure(line.trim()) > maxWidth) {
          const pieces = splitWord(line.trim(), maxWidth, measure);
          lines.push(...pieces.slice(0, -1));
          line = pieces[pieces.length - 1] || "";
        }
      }
      if (line.trim()) lines.push(line.trim());
    }
    return lines;
  }

  // The same number of lines as wrapTitle, but as even as they can be: a title reads better as
  // two lines of about the same length than as a full line with one word under it. Finds the
  // narrowest width that still needs no more lines.
  function balancedTitle(text, maxWidth, measure) {
    const lines = wrapTitle(text, maxWidth, measure);
    if (lines.length < 2) return lines;
    let lo = maxWidth / lines.length, hi = maxWidth;
    for (let i = 0; i < 12 && hi - lo > 1; i++) {
      const mid = (lo + hi) / 2;
      if (wrapTitle(text, mid, measure).length <= lines.length) hi = mid;
      else lo = mid;
    }
    return wrapTitle(text, hi, measure);
  }

  // Where the title block goes: its lines centred on y, kept inside the cover.
  function titleBox(lineWidths, cover) {
    const c = normalize(cover);
    const n = lineWidths.length;
    if (!n) return null;
    const lineH = c.size * LINE_HEIGHT;
    const padX = c.band ? c.size * 0.45 : c.outlineW;
    const padY = c.band ? c.size * 0.22 : c.outlineW;
    const w = Math.max(...lineWidths) + padX * 2;
    const h = n * lineH + padY * 2;
    const margin = W * 0.03;
    const top = clamp(c.y * H - h / 2, margin, Math.max(margin, H - margin - h));
    return { x: (W - w) / 2, y: top, w, h, lineH, firstLine: top + padY + lineH / 2 };
  }

  // "Ep 01_Khmer_Dubbed.mp4" -> "Ep 01_Khmer_Dubbed_cover.jpg"
  function coverName(videoName) {
    const base = String(videoName || "").split(/[\\/]/).pop().replace(/\.[^.]+$/, "").trim();
    return `${base || "video"}_cover.jpg`;
  }

  const pure = { W, H, DEFAULTS, normalize, imageBox, wrapTitle, balancedTitle, titleBox, coverName };
  if (!win || !win.document) return pure;

  // ══ Browser ═══════════════════════════════════════════════════════════════
  const doc = win.document;
  const API = "http://localhost:3001/api";
  const $ = (id) => doc.getElementById(id);
  const toast = (msg, kind = "info") => (typeof win.showToast === "function" ? win.showToast(msg, kind) : console.log(msg));
  const icons = (root) => { try { win.lucide?.createIcons?.(root ? { root } : undefined); } catch (_) { } };
  const fmt = (sec) => {
    const t = Math.max(0, +sec || 0);
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = (t % 60).toFixed(1).padStart(4, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  };

  function savedStyle() {
    try {
      const s = JSON.parse(win.localStorage.getItem(STYLE_KEY) || "{}");
      return Object.fromEntries(STYLE_FIELDS.filter((k) => k in s).map((k) => [k, s[k]]));
    } catch (e) {
      return {};
    }
  }
  function keepStyle(c) {
    try { win.localStorage.setItem(STYLE_KEY, JSON.stringify(Object.fromEntries(STYLE_FIELDS.map((k) => [k, c[k]])))); } catch (e) { }
  }
  // A new tab's cover: the last look used, the given title.
  const fresh = (title) => normalize({ ...savedStyle(), title: title || "" });

  // ── Frames ──────────────────────────────────────────────────────────────────
  // One hidden <video> per source, kept while the editor is open; each frame is copied into a
  // canvas (flipped like the export when the tab's video is flipped). A picture source
  // ({ image: url }, a series poster) has one "frame": the picture.
  class FrameSource {
    constructor({ src, image, flipH = false, flipV = false }) {
      this.image = image || null;
      this.src = src;
      this.flipH = !!flipH;
      this.flipV = !!flipV;
      this.video = null;
      this.ready = null;
      this.last = null; // { time, canvas }
      this.queue = Promise.resolve();
    }
    load() {
      if (this.ready) return this.ready;
      if (this.image) {
        this.ready = new Promise((resolve, reject) => {
          const img = new win.Image();
          img.crossOrigin = "anonymous"; // the canvas it is drawn on must stay exportable
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error("The picture could not be opened for the cover."));
          img.src = this.image;
        });
        return this.ready;
      }
      const v = doc.createElement("video");
      v.muted = true;
      v.preload = "auto";
      v.playsInline = true;
      this.video = v;
      this.ready = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("The video took too long to open.")), 30000);
        v.addEventListener("loadeddata", () => { clearTimeout(timer); resolve(v); }, { once: true });
        v.addEventListener("error", () => { clearTimeout(timer); reject(new Error("The video could not be opened for the cover.")); }, { once: true });
      });
      v.src = this.src;
      return this.ready;
    }
    get duration() {
      return this.video && Number.isFinite(this.video.duration) ? this.video.duration : 0;
    }
    async picture() {
      if (this.last) return this.last.canvas;
      const img = await this.load();
      const canvas = doc.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      this.last = { time: 0, canvas };
      return canvas;
    }
    // The frame at `time` seconds, as a canvas. Calls run one after another.
    at(time) {
      const run = async () => {
        if (this.image) return this.picture();
        const v = await this.load();
        const t = clamp(+time || 0, 0, Math.max(0, (v.duration || 0) - 0.05));
        if (this.last && Math.abs(this.last.time - t) < 0.01) return this.last.canvas;
        if (Math.abs(v.currentTime - t) > 0.001 || v.readyState < 2) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("The video did not show that frame.")), 20000);
            v.addEventListener("seeked", () => { clearTimeout(timer); resolve(); }, { once: true });
            v.currentTime = t;
          });
        }
        const canvas = doc.createElement("canvas");
        canvas.width = v.videoWidth;
        canvas.height = v.videoHeight;
        const ctx = canvas.getContext("2d");
        ctx.setTransform(this.flipH ? -1 : 1, 0, 0, this.flipV ? -1 : 1, this.flipH ? canvas.width : 0, this.flipV ? canvas.height : 0);
        ctx.drawImage(v, 0, 0);
        this.last = { time: t, canvas };
        return canvas;
      };
      const p = this.queue.then(run, run);
      this.queue = p.catch(() => { });
      return p;
    }
    close() {
      if (this.video) {
        this.video.removeAttribute("src");
        try { this.video.load(); } catch (e) { }
      }
      this.video = null;
      this.ready = null;
      this.last = null;
    }
  }

  let fontReady = null;
  const loadFont = () => (fontReady = fontReady || (doc.fonts && doc.fonts.load ? Promise.all([
    doc.fonts.load(`700 100px ${FONT}`, "កខគ ABC"),
  ]).catch(() => { }) : Promise.resolve()));

  // Draws the cover on ctx (a W x H canvas). Returns where the title went (or null).
  function draw(ctx, frame, cover) {
    const c = normalize(cover);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    if (frame && frame.width && frame.height) {
      if (c.fit === "whole") {
        // Behind the whole frame: a blurred, darker copy of it filling the cover.
        const bg = imageBox(frame.width, frame.height, { fit: "fill" });
        ctx.filter = "blur(48px) brightness(0.6)";
        ctx.drawImage(frame, bg.dx - 60, bg.dy - 60, bg.dw + 120, bg.dh + 120);
        ctx.filter = "none";
      }
      const box = imageBox(frame.width, frame.height, c);
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(frame, box.dx, box.dy, box.dw, box.dh);
    }

    let placed = null;
    if (c.title.trim()) {
      ctx.font = `700 ${c.size}px ${FONT}`;
      const measure = (t) => ctx.measureText(t).width;
      const lines = balancedTitle(c.title, W * TEXT_WIDTH, measure);
      const box = titleBox(lines.map(measure), c);
      if (box) {
        if (c.band && c.bandOpacity > 0) {
          ctx.globalAlpha = c.bandOpacity / 100;
          ctx.fillStyle = c.bandColor;
          ctx.beginPath();
          if (ctx.roundRect) ctx.roundRect(box.x, box.y, box.w, box.h, c.size * 0.22);
          else ctx.rect(box.x, box.y, box.w, box.h);
          ctx.fill();
          ctx.globalAlpha = 1;
        }
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.lineJoin = "round";
        ctx.miterLimit = 2;
        lines.forEach((line, i) => {
          const y = box.firstLine + i * box.lineH;
          if (c.outlineW > 0) {
            ctx.shadowColor = "rgba(0,0,0,0.45)";
            ctx.shadowBlur = c.size * 0.18;
            ctx.strokeStyle = c.outline;
            ctx.lineWidth = c.outlineW * 2; // a stroke is centred on the letter's edge
            ctx.strokeText(line, W / 2, y);
            ctx.shadowColor = "transparent";
          } else if (!c.band) {
            ctx.shadowColor = "rgba(0,0,0,0.6)";
            ctx.shadowBlur = c.size * 0.2;
          }
          ctx.fillStyle = c.color;
          ctx.fillText(line, W / 2, y);
          ctx.shadowColor = "transparent";
        });
        placed = box;
      }
    }
    ctx.restore();
    return placed;
  }

  // The cover as a JPEG data URL, for a tab that may not be the open one.
  // source: { src, flipH, flipV, time } (time: used when the cover has none).
  // One at a time: All to Queue asks for every tab's cover at once.
  let renderChain = Promise.resolve();
  function render(cover, source) {
    const c = normalize(cover); // the cover as it is now, not as it is when its turn comes
    const run = () => renderNow(c, source);
    const p = renderChain.then(run, run);
    renderChain = p.catch(() => { });
    return p;
  }
  async function renderNow(c, source) {
    if (!source || !(source.src || source.image)) throw new Error("This tab has no video for the cover.");
    await loadFont();
    const frames = new FrameSource(source);
    try {
      const frame = await frames.at(c.time ?? source.time ?? 0);
      const canvas = doc.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      draw(canvas.getContext("2d"), frame, c);
      return canvas.toDataURL("image/jpeg", 0.92);
    } finally {
      frames.close();
    }
  }

  // Writes the JPEG beside the exported video ({ outputPath }) or into a folder ({ folder, name }).
  async function save(jpeg, target) {
    const res = await fetch(`${API}/save-cover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...target, image: jpeg }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.success) throw new Error(j.error || `The server answered ${res.status}.`);
    return j.path;
  }

  // A small picture of the cover (Export Settings), drawn into `canvas`.
  async function thumb(canvas, cover, source) {
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const big = doc.createElement("canvas");
    big.width = W;
    big.height = H;
    await loadFont();
    const frames = source && (source.src || source.image) ? new FrameSource(source) : null;
    try {
      const frame = frames ? await frames.at(normalize(cover).time ?? source.time ?? 0).catch(() => null) : null;
      draw(big.getContext("2d"), frame, cover);
    } finally {
      if (frames) frames.close();
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(big, 0, 0, canvas.width, canvas.height);
  }

  // ── The editor ──────────────────────────────────────────────────────────────
  const QUICK = [
    { id: "classic", label: "White", style: { color: "#ffffff", outline: "#000000", outlineW: 8, band: false } },
    { id: "yellow", label: "Yellow", style: { color: "#facc15", outline: "#000000", outlineW: 9, band: false } },
    { id: "band", label: "Dark band", style: { color: "#ffffff", outlineW: 0, band: true, bandColor: "#000000", bandOpacity: 60 } },
    { id: "red", label: "Red band", style: { color: "#ffffff", outlineW: 0, band: true, bandColor: "#dc2626", bandOpacity: 92 } },
  ];

  const MARKUP = `
  <div id="modal-cover" class="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center hidden"
    role="dialog" aria-modal="true" aria-labelledby="cv-title">
    <div class="cv-window animate-modal-center">
      <div class="cv-head">
        <span class="cv-head-icon"><i data-lucide="image"></i></span>
        <div class="min-w-0 flex-1">
          <h2 id="cv-title" class="cv-head-title">Cover</h2>
          <p class="cv-head-sub">A 9:16 picture with a Khmer title, saved beside the exported video</p>
        </div>
        <button type="button" id="cv-close" class="cv-icon-btn" title="Close"><i data-lucide="x"></i></button>
      </div>
      <div class="cv-body">
        <div class="cv-stage">
          <div class="cv-frame">
            <canvas id="cv-canvas" width="${W}" height="${H}"></canvas>
            <div id="cv-busy" class="cv-busy hidden"><i data-lucide="loader-2" class="animate-spin"></i><span>Loading the frame…</span></div>
          </div>
          <p class="cv-hint">Drag the picture or the title to move it · 1080 × 1920</p>
        </div>
        <div class="cv-side custom-scrollbar">
          <section class="cv-section">
            <h3 class="cv-section-title">Title</h3>
            <textarea id="cv-text" class="cv-text font-khmer" rows="3" lang="km" spellcheck="false"
              placeholder="ចំណងជើងជាភាសាខ្មែរ…"></textarea>
            <p class="cv-note">Press Enter for a new line. Long titles wrap between words.</p>
            <div id="cv-ideas-wrap" class="cv-ideas-wrap hidden">
              <span class="cv-label">Title ideas</span>
              <div id="cv-ideas" class="cv-ideas"></div>
            </div>
            <div class="cv-quick" id="cv-quick"></div>
            <label class="cv-row"><span class="cv-label">Size</span>
              <input type="range" id="cv-size" min="40" max="220" step="2"><span class="cv-val" id="cv-size-val"></span></label>
            <label class="cv-row"><span class="cv-label">Position</span>
              <input type="range" id="cv-y" min="5" max="95" step="1"><span class="cv-val" id="cv-y-val"></span></label>
            <div class="cv-row">
              <span class="cv-label">Colour</span>
              <input type="color" id="cv-color" class="cv-swatch" title="Text colour">
              <span class="cv-label cv-label--inline">Outline</span>
              <input type="color" id="cv-outline" class="cv-swatch" title="Outline colour">
              <input type="range" id="cv-outline-w" min="0" max="30" step="1" title="Outline width"><span class="cv-val" id="cv-outline-w-val"></span>
            </div>
            <div class="cv-row">
              <label class="cv-check"><input type="checkbox" id="cv-band"> Band behind the title</label>
              <input type="color" id="cv-band-color" class="cv-swatch" title="Band colour">
              <input type="range" id="cv-band-op" min="10" max="100" step="1" title="Band opacity"><span class="cv-val" id="cv-band-op-val"></span>
            </div>
          </section>
          <section class="cv-section">
            <h3 class="cv-section-title">Picture</h3>
            <div id="cv-frame-controls" class="cv-section">
              <div class="cv-row">
                <span class="cv-label">Frame</span>
                <input type="range" id="cv-time" min="0" max="1" step="0.1">
                <span class="cv-val cv-val--time" id="cv-time-val"></span>
              </div>
              <button type="button" id="cv-now" class="cv-btn cv-btn--sm"><i data-lucide="crosshair"></i>Use the frame on screen</button>
            </div>
            <div class="cv-seg" role="group" aria-label="Fit">
              <button type="button" id="cv-fit-fill" class="cv-seg-btn" title="The frame cut to 9:16">Fill 9:16</button>
              <button type="button" id="cv-fit-whole" class="cv-seg-btn" title="The whole frame, on a blurred copy of itself">Whole frame</button>
            </div>
            <label class="cv-row"><span class="cv-label">Zoom</span>
              <input type="range" id="cv-zoom" min="100" max="300" step="1"><span class="cv-val" id="cv-zoom-val"></span></label>
            <button type="button" id="cv-center" class="cv-btn cv-btn--sm"><i data-lucide="align-center-vertical"></i>Centre the picture</button>
          </section>
        </div>
      </div>
      <div class="cv-foot">
        <label id="cv-enabled-row" class="cv-check"><input type="checkbox" id="cv-enabled"> Save the cover with every export of this tab</label>
        <span id="cv-saved" class="cv-saved" aria-live="polite"></span>
        <button type="button" id="cv-save-now" class="cv-btn"><i data-lucide="download"></i>Save JPG now</button>
        <button type="button" id="cv-use" class="cv-btn cv-btn--primary hidden"><i data-lucide="check"></i>Use this cover</button>
        <button type="button" id="cv-done" class="cv-btn cv-btn--primary"><i data-lucide="check"></i>Done</button>
      </div>
    </div>
  </div>`;

  let ui = null; // the editor's elements, built on first open
  let state = null; // { cover, frames, frame, ctx, titleBox }

  function build() {
    if (ui) return ui;
    doc.body.insertAdjacentHTML("beforeend", MARKUP);
    const ids = ["modal-cover", "cv-canvas", "cv-busy", "cv-text", "cv-ideas-wrap", "cv-ideas", "cv-quick", "cv-size", "cv-size-val", "cv-y", "cv-y-val",
      "cv-color", "cv-outline", "cv-outline-w", "cv-outline-w-val", "cv-band", "cv-band-color", "cv-band-op", "cv-band-op-val",
      "cv-time", "cv-time-val", "cv-now", "cv-fit-fill", "cv-fit-whole", "cv-zoom", "cv-zoom-val", "cv-center",
      "cv-enabled", "cv-enabled-row", "cv-saved", "cv-save-now", "cv-use", "cv-done", "cv-close", "cv-frame-controls"];
    // "cv-band-op" -> ui.bandOp, "modal-cover" -> ui.modalCover
    ui = Object.fromEntries(ids.map((id) => [id.replace(/^cv-/, "").replace(/-(\w)/g, (_, ch) => ch.toUpperCase()), $(id)]));
    ui.ctx = ui.canvas.getContext("2d");

    ui.quick.innerHTML = QUICK.map((q) => `<button type="button" class="cv-chip" data-quick="${q.id}">${q.label}</button>`).join("");
    ui.quick.addEventListener("click", (e) => {
      const q = QUICK.find((x) => x.id === e.target.closest("[data-quick]")?.dataset.quick);
      if (q) change(q.style);
    });
    ui.ideas.addEventListener("click", (e) => {
      const b = e.target.closest("[data-idea]");
      if (!b) return;
      change({ title: b.dataset.idea });
      ui.text.value = b.dataset.idea;
      ui.text.focus();
    });

    ui.text.addEventListener("input", () => change({ title: ui.text.value }, false));
    const slider = (el, key, toCover) => el.addEventListener("input", () => change({ [key]: toCover(+el.value) }, false));
    slider(ui.size, "size", (v) => v);
    slider(ui.y, "y", (v) => v / 100);
    slider(ui.outlineW, "outlineW", (v) => v);
    slider(ui.bandOp, "bandOpacity", (v) => v);
    slider(ui.zoom, "zoom", (v) => v / 100);
    ui.color.addEventListener("input", () => change({ color: ui.color.value }, false));
    ui.outline.addEventListener("input", () => change({ outline: ui.outline.value }, false));
    ui.bandColor.addEventListener("input", () => change({ bandColor: ui.bandColor.value }, false));
    ui.band.addEventListener("change", () => change({ band: ui.band.checked }));
    ui.enabled.addEventListener("change", () => change({ enabled: ui.enabled.checked }));
    ui.fitFill.addEventListener("click", () => change({ fit: "fill" }));
    ui.fitWhole.addEventListener("click", () => change({ fit: "whole" }));
    ui.center.addEventListener("click", () => change({ panX: 0.5, panY: 0.5 }));

    let seekTimer = null;
    ui.time.addEventListener("input", () => {
      state.cover.time = +ui.time.value;
      ui.timeVal.textContent = fmt(state.cover.time);
      clearTimeout(seekTimer);
      seekTimer = setTimeout(() => showFrame(state.cover.time), 60);
    });
    ui.now.addEventListener("click", () => {
      const t = state.ctx.currentTime ? state.ctx.currentTime() : 0;
      state.cover.time = t;
      sync();
      showFrame(t);
    });

    // Dragging on the picture moves the title (when it starts on it) or the picture.
    let drag = null;
    ui.canvas.addEventListener("pointerdown", (e) => {
      if (!state) return;
      const r = ui.canvas.getBoundingClientRect();
      const k = W / r.width;
      const x = (e.clientX - r.left) * k, y = (e.clientY - r.top) * k;
      const tb = state.titleBox;
      const onTitle = tb && x >= tb.x && x <= tb.x + tb.w && y >= tb.y && y <= tb.y + tb.h;
      const box = state.frame ? imageBox(state.frame.width, state.frame.height, state.cover) : null;
      drag = { k, x0: e.clientX, y0: e.clientY, onTitle, y: state.cover.y, panX: state.cover.panX, panY: state.cover.panY, box };
      ui.canvas.setPointerCapture(e.pointerId);
      ui.canvas.classList.add("is-dragging");
    });
    ui.canvas.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = (e.clientX - drag.x0) * drag.k, dy = (e.clientY - drag.y0) * drag.k;
      if (drag.onTitle) {
        change({ y: drag.y + dy / H }, false);
      } else if (drag.box) {
        const next = {};
        if (Math.abs(drag.box.rangeX) > 1) next.panX = clamp(drag.panX + dx / drag.box.rangeX, 0, 1);
        if (Math.abs(drag.box.rangeY) > 1) next.panY = clamp(drag.panY + dy / drag.box.rangeY, 0, 1);
        change(next, false);
      }
    });
    const endDrag = () => {
      if (!drag) return;
      drag = null;
      ui.canvas.classList.remove("is-dragging");
      sync();
    };
    ui.canvas.addEventListener("pointerup", endDrag);
    ui.canvas.addEventListener("pointercancel", endDrag);

    ui.saveNow.addEventListener("click", saveNow);
    ui.use.addEventListener("click", useNow);
    ui.done.addEventListener("click", close);
    ui.close.addEventListener("click", close);
    ui.modalCover.addEventListener("click", (e) => { if (e.target === ui.modalCover) close(); });
    doc.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state && !ui.modalCover.classList.contains("hidden")) {
        e.preventDefault(); // a window under it (Series cover) stays open
        close();
      }
    });
    icons(ui.modalCover);
    return ui;
  }

  // Applies a change, redraws, tells the tab. updateFields: also refresh the controls.
  function change(patch, updateFields = true) {
    if (!state) return;
    state.cover = normalize({ ...state.cover, ...patch });
    if (updateFields) sync();
    else syncValues();
    paint();
    keepStyle(state.cover);
    state.ctx.onChange?.(state.cover);
  }

  function syncValues() {
    const c = state.cover;
    ui.sizeVal.textContent = `${Math.round(c.size)}`;
    ui.yVal.textContent = `${Math.round(c.y * 100)}%`;
    ui.outlineWVal.textContent = `${Math.round(c.outlineW)}`;
    ui.bandOpVal.textContent = `${Math.round(c.bandOpacity)}%`;
    ui.zoomVal.textContent = `${Math.round(c.zoom * 100)}%`;
    ui.timeVal.textContent = fmt(c.time);
  }
  function sync() {
    const c = state.cover;
    if (doc.activeElement !== ui.text) ui.text.value = c.title;
    ui.size.value = c.size;
    ui.y.value = Math.round(c.y * 100);
    ui.color.value = c.color;
    ui.outline.value = c.outline;
    ui.outlineW.value = c.outlineW;
    ui.band.checked = c.band;
    ui.bandColor.value = c.bandColor;
    ui.bandOp.value = c.bandOpacity;
    ui.zoom.value = Math.round(c.zoom * 100);
    ui.time.value = c.time ?? 0;
    ui.enabled.checked = c.enabled;
    ui.fitFill.classList.toggle("is-on", c.fit === "fill");
    ui.fitWhole.classList.toggle("is-on", c.fit === "whole");
    syncValues();
  }

  let painting = false, paintAgain = false;
  function paint() {
    if (!state) return;
    if (painting) { paintAgain = true; return; }
    painting = true;
    win.requestAnimationFrame(() => {
      painting = false;
      if (!state) return;
      state.titleBox = draw(ui.ctx, state.frame, state.cover);
      if (paintAgain) { paintAgain = false; paint(); }
    });
  }

  async function showFrame(time) {
    if (!state || !state.frames) return;
    const mine = state;
    ui.busy.classList.remove("hidden");
    try {
      const frame = await mine.frames.at(time);
      if (state !== mine) return;
      mine.frame = frame;
      paint();
    } catch (e) {
      if (state === mine) toast(e.message, "error");
    } finally {
      if (state === mine) ui.busy.classList.add("hidden");
    }
  }

  function savedNote(text, kind = "") {
    ui.saved.textContent = text;
    ui.saved.dataset.kind = kind;
  }

  async function saveNow() {
    if (!state) return;
    const target = state.ctx.saveTarget ? state.ctx.saveTarget() : null;
    if (!target || !target.folder) return toast("Please choose a 'Video save folder' in Settings ➔ Export first.", "error");
    if (!state.frame) return toast("The frame is still loading.", "warning");
    ui.saveNow.disabled = true;
    savedNote("Saving…");
    try {
      const canvas = doc.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      draw(canvas.getContext("2d"), state.frame, state.cover);
      const where = await save(canvas.toDataURL("image/jpeg", 0.92), { folder: target.folder, name: coverName(target.name) });
      savedNote("Saved", "ok");
      toast(`Cover saved: ${where}`, "success");
    } catch (e) {
      savedNote("Not saved", "err");
      toast(`The cover was not saved: ${e.message}`, "error");
    } finally {
      ui.saveNow.disabled = false;
    }
  }

  // "Use this cover" (ctx.onUse, the series cover): the picture goes back to whoever opened the editor.
  async function useNow() {
    if (!state || !state.ctx.onUse) return;
    if (!state.frame) return toast("The picture is still loading.", "warning");
    ui.use.disabled = true;
    try {
      const canvas = doc.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      draw(canvas.getContext("2d"), state.frame, state.cover);
      await state.ctx.onUse(canvas.toDataURL("image/jpeg", 0.92), state.cover);
      close();
    } catch (e) {
      toast(`The cover was not saved: ${e.message}`, "error");
    } finally {
      ui.use.disabled = false;
    }
  }

  function renderIdeas(ideas) {
    const list = [...new Set((ideas || []).map((s) => String(s || "").trim()).filter(Boolean))].slice(0, 10);
    ui.ideasWrap.classList.toggle("hidden", !list.length);
    ui.ideas.replaceChildren(...list.map((t) => {
      const b = doc.createElement("button");
      b.type = "button";
      b.className = "cv-idea font-khmer";
      b.dataset.idea = t;
      b.textContent = t;
      b.title = "Use this title";
      return b;
    }));
  }

  // ctx: { cover, source: { src, flipH, flipV } | { image }, currentTime(), ideas: [Khmer titles],
  //        saveTarget() -> { folder, name }, onChange(cover), onClose(cover),
  //        onUse(jpeg, cover): a "Use this cover" button instead of saving (Dub Whole Series) }
  function open(ctx) {
    if (!ctx || !ctx.source || !(ctx.source.src || ctx.source.image)) return toast("Open a video first: the cover is made from one of its frames.", "warning");
    build();
    if (state) state.frames?.close();
    const cover = normalize(ctx.cover || fresh(ctx.title));
    if (cover.time === null) cover.time = ctx.currentTime ? ctx.currentTime() : 0;
    state = { ctx, cover, frames: new FrameSource(ctx.source), frame: null, titleBox: null };
    savedNote("");
    renderIdeas(ctx.ideas);
    const isPicture = !!ctx.source.image;
    ui.frameControls.classList.toggle("hidden", isPicture);
    ui.enabledRow.classList.toggle("hidden", !!ctx.onUse);
    ui.saveNow.classList.toggle("hidden", !!ctx.onUse);
    ui.use.classList.toggle("hidden", !ctx.onUse);
    ui.done.classList.toggle("cv-btn--primary", !ctx.onUse);
    ui.modalCover.classList.remove("hidden");
    sync();
    paint();
    ctx.onChange?.(state.cover);
    loadFont().then(paint);
    const mine = state;
    mine.frames.load().then(() => {
      if (state !== mine) return;
      ui.time.max = Math.max(0.1, mine.frames.duration).toFixed(1);
      ui.time.value = mine.cover.time;
    }).catch(() => { });
    showFrame(cover.time);
    setTimeout(() => ui.text.focus(), 50);
  }

  function close() {
    if (!state) return;
    const { ctx, cover, frames } = state;
    frames?.close();
    state = null;
    ui.modalCover.classList.add("hidden");
    ctx.onClose?.(cover);
  }

  return { ...pure, open, close, render, save, thumb, fresh };
});
