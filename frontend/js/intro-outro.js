/* Intro & Outro page: a library of clips and named presets that place them before the video, at
 * times inside it (the dub pauses for the clip, then goes on) and after it. A preset can also put
 * a logo (an image) in a corner of the dubbed video, all through it. Every video export
 * gets the preset marked "Used for exports"; Dub Whole Series can pick another one.
 * Kept by the server (backend/lib/branding.js, /api/branding); every change saves at once.
 *
 * window.introOutro: open(presetId?), data(), load(), onChange(fn), summary(preset), fmt(sec).
 */
(() => {
  const API = "http://localhost:3001/api/branding";
  const $ = (id) => document.getElementById(id);
  const modal = $("modal-intro-outro");
  if (!modal) return;

  const PLACES = ["before", "at", "after"];
  const LANE = {
    before: { title: "Before the video", desc: "Play one after another, before the dub starts.", icon: "skip-back" },
    at: { title: "Inside the video", desc: "The video stops at each time, the clip plays, then the video goes on.", icon: "split" },
    after: { title: "After the video", desc: "Play one after another, once the dub ends.", icon: "skip-forward" },
  };
  // One colour per clip, so a clip reads the same in the library, the lineup and the strip.
  // Logo: where it sits, and the ranges the server keeps (backend/lib/branding.js).
  const CORNERS = [["tl", "Top left"], ["tr", "Top right"], ["bl", "Bottom left"], ["br", "Bottom right"]];
  const LOGO_DEFAULTS = { corner: "tr", size: 12, opacity: 85, margin: 10 };
  // A logo saved before margins were set has none: the server's default.
  const marginOf = (l) => (l && Number.isFinite(l.margin) ? l.margin : LOGO_DEFAULTS.margin);
  // The drawing's shape: the export's (its aspect ratio, else the open video's, else the saved
  // default), or one of these picked to check another shape while the window is open.
  const SHAPES = [["9:16", 9, 16], ["16:9", 16, 9], ["1:1", 1, 1]];
  let shapePick = null; // [w, h] picked here; null: the export's
  const COLORS = ["#22c55e", "#3b82f6", "#f59e0b", "#ec4899", "#8b5cf6", "#14b8a6", "#ef4444", "#84cc16", "#06b6d4", "#f97316"];

  let data = { clips: [], presets: [], active: null };
  let selected = null; // preset id shown in the editor
  let playing = null; // clip id in the player
  let loaded = false;
  const listeners = new Set();

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const toast = (msg, kind = "info") => (typeof showToast === "function" ? showToast(msg, kind) : console.log(msg));
  const icons = () => { try { window.lucide?.createIcons?.(); } catch (_) { } };
  const mediaUrl = (p) => `http://localhost:3001/api/audio?path=${encodeURIComponent(p)}`;

  // "5:03", "1:02:03"; tenths when asked ("0:04.5").
  const fmt = (sec, tenths = false) => {
    const t = Math.max(0, +sec || 0);
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60);
    const s = tenths ? (t % 60).toFixed(1).padStart(4, "0") : String(Math.floor(t % 60)).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  };
  // "5:00", "1:02:03", "300", "5m", "1h 2m 3s" -> seconds (NaN when unreadable).
  const parseTime = (text) => {
    const s = String(text || "").trim().toLowerCase();
    if (!s) return NaN;
    if (/^[\d.]+(\s*s)?$/.test(s)) return parseFloat(s);
    const units = s.match(/^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+(?:\.\d+)?)\s*m)?\s*(?:(\d+(?:\.\d+)?)\s*s)?$/);
    if (units && (units[1] || units[2] || units[3])) return (+units[1] || 0) * 3600 + (+units[2] || 0) * 60 + (+units[3] || 0);
    const parts = s.split(":");
    if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return NaN;
    return parts.reduce((n, p) => n * 60 + parseFloat(p), 0);
  };

  const clipOf = (id) => data.clips.find((c) => c.id === id) || null;
  const presetOf = (id) => data.presets.find((p) => p.id === id) || null;
  const colorOf = (id) => COLORS[Math.max(0, data.clips.findIndex((c) => c.id === id)) % COLORS.length];
  const current = () => presetOf(selected);

  // "2 before · 1 inside · 1 after · adds 0:42" ("No clips" for an empty one).
  const summary = (preset) => {
    if (!preset) return "";
    const n = (pl) => preset.items.filter((it) => it.place === pl).length;
    const parts = [n("before") && `${n("before")} before`, n("at") && `${n("at")} inside`, n("after") && `${n("after")} after`].filter(Boolean);
    const logo = preset.logo ? "logo" : "";
    if (!parts.length) return logo ? "Logo only" : "No clips";
    const adds = preset.items.reduce((s, it) => s + (clipOf(it.clipId)?.duration || 0), 0);
    return `${parts.join(" · ")} · adds ${fmt(adds)}${logo ? " · logo" : ""}`;
  };

  const emit = () => listeners.forEach((fn) => { try { fn(data); } catch (_) { } });

  async function call(url, body) {
    const res = await fetch(url, body === undefined ? undefined : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.success) throw new Error(j.error || `The server answered ${res.status}.`);
    return j;
  }
  const take = (j) => {
    data = { clips: j.clips || [], presets: j.presets || [], active: j.active || null };
    if (!presetOf(selected)) selected = data.active || data.presets[0]?.id || null;
    loaded = true;
    emit();
    return j;
  };
  async function load() {
    try {
      take(await call(API));
    } catch (_) { /* server not up yet: the rows keep what they showed */ }
    return data;
  }

  const logoBody = (l) => (l ? { path: l.path, corner: l.corner, size: l.size, opacity: l.opacity, margin: marginOf(l) } : null);

  // ── Saving the preset being edited (each change, a moment after the last one) ──
  let saveTimer = null, saving = Promise.resolve();
  let edits = 0; // changes made; a save's answer doesn't undo the ones made while it was on its way
  const savedNote = (text, kind = "") => {
    const el = $("io-saved");
    if (!el) return;
    el.textContent = text;
    el.dataset.kind = kind;
  };
  function saveSoon() {
    edits++;
    savedNote("Saving…");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 350);
    emit(); // the rows elsewhere show the change already
  }
  function saveNow() {
    clearTimeout(saveTimer);
    const p = current();
    if (!p) return saving;
    saving = saving.then(async () => {
      const mine = presetOf(p.id);
      if (!mine) return;
      const sent = edits;
      const body = { id: mine.id, name: mine.name, items: mine.items.map(({ id, clipId, place, at }) => ({ id, clipId, place, at })), logo: logoBody(mine.logo) };
      try {
        const j = await call(`${API}/presets`, body);
        const newer = edits !== sent ? presetOf(mine.id) : null;
        take(j);
        if (newer) {
          // Changed again meanwhile: keep that (its own save follows).
          data.presets = data.presets.map((x) => (x.id === newer.id ? newer : x));
          return;
        }
        savedNote("Saved", "ok");
      } catch (e) {
        savedNote("Not saved", "err");
        toast(`Intro & Outro: ${e.message}`, "error");
        await load();
        render();
      }
    });
    return saving;
  }

  // ── Changes ──
  const newItemId = () => Math.random().toString(36).slice(2, 10);
  // A time inside the video for a new clip: 5:00, or 5 minutes after the last one.
  const nextTime = (p) => {
    const ats = p.items.filter((it) => it.place === "at").map((it) => it.at);
    return ats.length ? Math.max(...ats) + 300 : 300;
  };
  function addToLineup(clipId, place, index = null) {
    const p = current();
    if (!p) return toast("Make a preset first (New, on the left).", "warning");
    const item = { id: newItemId(), clipId, place, at: place === "at" ? nextTime(p) : 0 };
    insertItem(p, item, place, index);
    saveSoon();
    render();
    if (place === "at") requestAnimationFrame(() => document.querySelector(`[data-item="${item.id}"] .io-time`)?.select());
  }
  // Puts an item into a lane at a position among that lane's items (null: at its end).
  function insertItem(p, item, place, index) {
    p.items = p.items.filter((it) => it.id !== item.id);
    item.place = place;
    if (place === "at" && !(item.at > 0)) item.at = nextTime(p);
    const lane = p.items.filter((it) => it.place === place);
    if (index === null || index >= lane.length) {
      const last = lane[lane.length - 1];
      const at = last ? p.items.indexOf(last) + 1 : p.items.length;
      p.items.splice(at, 0, item);
    } else {
      p.items.splice(p.items.indexOf(lane[Math.max(0, index)]), 0, item);
    }
  }
  function moveItem(itemId, delta) {
    const p = current();
    const item = p?.items.find((it) => it.id === itemId);
    if (!item) return;
    const lane = p.items.filter((it) => it.place === item.place);
    const k = lane.indexOf(item) + delta;
    if (k < 0 || k >= lane.length) return;
    insertItem(p, item, item.place, delta > 0 ? k + 1 : k);
    saveSoon();
    render();
  }
  function removeItem(itemId) {
    const p = current();
    if (!p) return;
    p.items = p.items.filter((it) => it.id !== itemId);
    saveSoon();
    render();
  }
  function setPlace(itemId, place) {
    const p = current();
    const item = p?.items.find((it) => it.id === itemId);
    if (!item || item.place === place) return;
    insertItem(p, item, place, null);
    saveSoon();
    render();
  }
  function setTime(itemId, text, input) {
    const p = current();
    const item = p?.items.find((it) => it.id === itemId);
    if (!item) return;
    const t = parseTime(text);
    if (!(t > 0)) {
      input?.classList.add("is-bad");
      toast("Write the time like 5:00 or 1:02:30 (after 0:00).", "warning");
      if (input) input.value = fmt(item.at);
      return;
    }
    input?.classList.remove("is-bad");
    item.at = Math.round(t * 10) / 10;
    saveSoon();
    render();
  }

  async function addClips() {
    if (!window.electronAPI?.openMultiFile) return toast("Adding clips needs the desktop app.", "error");
    const r = await window.electronAPI.openMultiFile({
      title: "Add clips to the Intro & Outro library",
      filters: [{ name: "Video", extensions: ["mp4", "mov", "m4v", "mkv", "webm", "avi"] }, { name: "All Files", extensions: ["*"] }],
    });
    if (!r || r.canceled || !r.files?.length) return;
    const btn = $("io-add-clips");
    if (btn) btn.disabled = true;
    try {
      const j = take(await call(`${API}/clips`, { paths: r.files.map((f) => f.filePath) }));
      if (j.errors?.length) toast(j.errors.join(" "), "warning");
      const added = (j.added || []).length;
      if (added) toast(`${added} clip${added > 1 ? "s" : ""} in the library. Add ${added > 1 ? "them" : "it"} to the preset: Before, Inside or After.`, "success");
      if (j.added?.[0]) playing = j.added[j.added.length - 1];
    } catch (e) {
      toast(`Intro & Outro: ${e.message}`, "error");
    } finally {
      if (btn) btn.disabled = false;
    }
    render();
  }
  async function removeClip(id) {
    const clip = clipOf(id);
    if (!clip) return;
    const used = data.presets.filter((p) => p.items.some((it) => it.clipId === id)).map((p) => `"${p.name}"`);
    const msg = used.length
      ? `Remove "${clip.name}" from the library? It is taken out of ${used.join(", ")} too. The file itself is not deleted.`
      : `Remove "${clip.name}" from the library? The file itself is not deleted.`;
    if (!confirm(msg)) return;
    await saveNow();
    try {
      take(await call(`${API}/clips/remove`, { id }));
      if (playing === id) playing = null;
    } catch (e) {
      toast(`Intro & Outro: ${e.message}`, "error");
    }
    render();
  }

  async function newPreset(from = null) {
    await saveNow();
    const name = from ? `${from.name} copy` : `Preset ${data.presets.length + 1}`;
    try {
      const j = take(await call(`${API}/presets`, { name, items: from ? from.items.map(({ clipId, place, at }) => ({ clipId, place, at })) : [], ...(from?.logo ? { logo: logoBody(from.logo) } : {}) }));
      selected = j.id;
    } catch (e) {
      toast(`Intro & Outro: ${e.message}`, "error");
    }
    render();
    requestAnimationFrame(() => { const el = $("io-preset-name"); el?.focus(); el?.select(); });
  }
  async function deletePreset() {
    const p = current();
    if (!p || !confirm(`Delete the preset "${p.name}"? Its clips stay in the library.`)) return;
    clearTimeout(saveTimer);
    try {
      take(await call(`${API}/presets/remove`, { id: p.id }));
      selected = data.active || data.presets[0]?.id || null;
    } catch (e) {
      toast(`Intro & Outro: ${e.message}`, "error");
    }
    render();
  }
  async function setActive(id) {
    await saveNow();
    try {
      take(await call(`${API}/active`, { id: id || null }));
    } catch (e) {
      toast(`Intro & Outro: ${e.message}`, "error");
    }
    render();
  }

  // ── Drawing ──
  function renderPresets() {
    const list = $("io-preset-list");
    if (!list) return;
    list.innerHTML = data.presets.length
      ? data.presets.map((p) => `
        <button type="button" class="io-preset${p.id === selected ? " is-on" : ""}" data-preset="${esc(p.id)}">
          <span class="io-preset-name">${esc(p.name)}</span>
          ${p.id === data.active ? '<span class="io-badge">Used for exports</span>' : ""}
          <span class="io-preset-sum">${esc(summary(p))}</span>
        </button>`).join("")
      : '<p class="io-muted">No presets yet.</p>';
    const none = $("io-none");
    if (none) none.classList.toggle("is-on", !data.active);
  }

  // The lineup as a strip: the clips before, the video with a mark at each inside clip, the
  // clips after. The video is drawn at an example length (the clips' lengths are their own).
  function renderStrip(p) {
    const el = $("io-strip");
    if (!el) return;
    const example = Math.max(60, parseTime($("io-example")?.value) || 1200);
    const block = (it) => {
      const c = clipOf(it.clipId);
      return `<span class="io-block${c?.exists === false ? " is-missing" : ""}" style="--c:${colorOf(it.clipId)}" title="${esc(c?.name || "")} (${fmt(c?.duration || 0, true)})">
        <span class="io-block-name">${esc(c?.name || "?")}</span><span class="io-block-len">${fmt(c?.duration || 0)}</span></span>`;
    };
    const ins = p.items.filter((it) => it.place === "at").sort((a, b) => a.at - b.at);
    const marks = ins.map((it, k) => {
      const past = it.at >= example;
      const left = Math.min(100, (it.at / example) * 100);
      // Near the end, the time is written to the left of the mark (it stays inside the video);
      // every other one a row higher, so marks close together stay readable.
      return `<span class="io-mark${past ? " is-past" : ""}${left > 75 ? " is-end" : ""}${k % 2 ? " is-up" : ""}" style="left:${left}%;--c:${colorOf(it.clipId)}" title="${esc(clipOf(it.clipId)?.name || "")} at ${fmt(it.at)}${past ? " - only in a video longer than that" : ""}"><span>${fmt(it.at)}</span></span>`;
    }).join("");
    el.innerHTML = `
      ${p.items.filter((it) => it.place === "before").map(block).join("")}
      <span class="io-video"><span class="io-video-label"><i data-lucide="film"></i>Your dubbed video</span>${marks}<span class="io-video-end">${fmt(example)}</span></span>
      ${p.items.filter((it) => it.place === "after").map(block).join("")}`;
    const adds = p.items.reduce((s, it) => s + (clipOf(it.clipId)?.duration || 0), 0);
    const total = $("io-total");
    if (total) total.textContent = p.items.length ? `Clips add ${fmt(adds, true)} to each export` : "No clips in this preset yet";
  }

  function renderLanes(p) {
    const box = $("io-lanes");
    if (!box) return;
    box.innerHTML = PLACES.map((place) => {
      const items = p.items.filter((it) => it.place === place);
      const shown = place === "at" ? [...items].sort((a, b) => a.at - b.at) : items;
      const rows = shown.map((it, k) => {
        const c = clipOf(it.clipId);
        const missing = !c || c.exists === false;
        return `
        <div class="io-item${missing ? " is-missing" : ""}" data-item="${esc(it.id)}" draggable="true" style="--c:${colorOf(it.clipId)}">
          <span class="io-grip" title="Drag to move"><i data-lucide="grip-vertical"></i></span>
          ${place === "at" ? `<label class="io-time-wrap" title="When the clip plays in the dubbed video"><i data-lucide="clock"></i><input class="io-time" value="${esc(fmt(it.at))}" spellcheck="false"></label>` : `<span class="io-order">${k + 1}</span>`}
          <button type="button" class="io-item-name" data-play="${esc(it.clipId)}" title="${esc(c?.path || "")}">${esc(c?.name || "Clip removed")}</button>
          <span class="io-item-len">${missing ? "not found" : fmt(c.duration, true)}</span>
          <select class="io-place" title="Where it plays">
            ${PLACES.map((pl) => `<option value="${pl}"${pl === place ? " selected" : ""}>${pl === "before" ? "Before" : pl === "at" ? "Inside" : "After"}</option>`).join("")}
          </select>
          ${place === "at" ? "" : `<button type="button" class="io-mini" data-move="-1" title="Earlier"${k === 0 ? " disabled" : ""}><i data-lucide="chevron-up"></i></button>
          <button type="button" class="io-mini" data-move="1" title="Later"${k === shown.length - 1 ? " disabled" : ""}><i data-lucide="chevron-down"></i></button>`}
          <button type="button" class="io-mini io-danger" data-remove title="Take it out of this preset"><i data-lucide="x"></i></button>
        </div>`;
      }).join("");
      return `
      <section class="io-lane" data-lane="${place}">
        <div class="io-lane-head">
          <span class="io-lane-icon"><i data-lucide="${LANE[place].icon}"></i></span>
          <div class="min-w-0 flex-1"><div class="io-lane-title">${LANE[place].title}</div><div class="io-lane-desc">${LANE[place].desc}</div></div>
          <div class="io-add-wrap">
            <button type="button" class="io-btn io-btn--sm" data-add-menu="${place}"${data.clips.length ? "" : " disabled"}><i data-lucide="plus"></i>Add clip</button>
          </div>
        </div>
        <div class="io-lane-list" data-drop="${place}">${rows || `<div class="io-lane-empty">${data.clips.length ? "Drag a clip here from the library, or Add clip." : "Add clips to the library first (right)."}</div>`}</div>
      </section>`;
    }).join("");
  }

  function renderLibrary() {
    const list = $("io-clip-list");
    if (!list) return;
    const p = current();
    list.innerHTML = data.clips.length ? data.clips.map((c) => {
      const uses = p ? p.items.filter((it) => it.clipId === c.id).length : 0;
      return `
      <div class="io-clip${c.id === playing ? " is-on" : ""}${c.exists ? "" : " is-missing"}" data-clip="${esc(c.id)}" draggable="${c.exists ? "true" : "false"}" style="--c:${colorOf(c.id)}">
        <button type="button" class="io-thumb" data-play="${esc(c.id)}" title="Preview">
          ${c.exists ? `<video src="${esc(mediaUrl(c.path))}#t=0.5" preload="metadata" muted playsinline></video>` : '<i data-lucide="file-x"></i>'}
          <span class="io-thumb-len">${fmt(c.duration || 0)}</span>
        </button>
        <div class="io-clip-info">
          <div class="io-clip-name" title="${esc(c.path)}">${esc(c.name)}</div>
          <div class="io-clip-meta">${c.exists ? [c.width && c.height ? `${c.width}×${c.height}` : "", uses ? `used ${uses}×` : ""].filter(Boolean).join(" · ") : "File not found - add it again"}</div>
          <div class="io-clip-add">
            <button type="button" class="io-chip" data-add="before" title="Play before the video"${c.exists && p ? "" : " disabled"}>Before</button>
            <button type="button" class="io-chip" data-add="at" title="Play at a time inside the video"${c.exists && p ? "" : " disabled"}>Inside</button>
            <button type="button" class="io-chip" data-add="after" title="Play after the video"${c.exists && p ? "" : " disabled"}>After</button>
          </div>
        </div>
        <button type="button" class="io-mini io-danger io-clip-x" data-remove-clip title="Remove from the library"><i data-lucide="trash-2"></i></button>
      </div>`;
    }).join("") : `
      <div class="io-lib-empty">
        <i data-lucide="clapperboard"></i>
        <p>Your intros, outros, logos, "subscribe" and "next episode" clips go here.</p>
        <p class="io-muted">MP4, MOV or similar, up to 10 minutes each.</p>
      </div>`;
  }

  // ── Logo: an image in a corner of the dubbed video, all through it ──
  // The export's frame shape: the aspect ratio set (Ratio), else the open video's own, else the
  // default ratio new videos get; null when none is known.
  function exportShape() {
    const ar = window.customAspectRatio;
    if (ar && ar.w > 0 && ar.h > 0) return [ar.w, ar.h];
    const v = $("main-video");
    if (v && !v.classList.contains("hidden") && v.videoWidth > 0 && v.videoHeight > 0) return [v.videoWidth, v.videoHeight];
    try {
      const d = JSON.parse(localStorage.getItem("aiDubberDefaultAR") || "null");
      if (d && d.w > 0 && d.h > 0) return [d.w, d.h];
    } catch (_) { }
    return null;
  }
  const nearestShape = ([w, h]) => SHAPES.reduce((best, s) => (Math.abs(Math.log((s[1] / s[2]) / (w / h))) < Math.abs(Math.log((best[1] / best[2]) / (w / h))) ? s : best));

  // A drawing of the export's frame with the logo where, how big and how see-through it will be.
  function renderLogo(p) {
    const box = $("io-logo");
    if (!box) return;
    const l = p.logo;
    const head = `
      <div class="io-lane-head">
        <span class="io-lane-icon"><i data-lucide="image"></i></span>
        <div class="min-w-0 flex-1"><div class="io-lane-title">Logo on the video</div><div class="io-lane-desc">Stays in a corner of the dubbed video the whole time. The clips above don't get it.</div></div>
        ${l ? '<button type="button" class="io-mini io-danger" data-logo-remove title="Take the logo off this preset"><i data-lucide="x"></i></button>' : ""}
      </div>`;
    if (!l) {
      box.innerHTML = `${head}
      <div class="io-logo-empty">
        <button type="button" class="io-btn io-btn--sm io-btn--primary" data-logo-pick><i data-lucide="image-plus"></i>Choose logo</button>
        <span class="io-muted">PNG with a clear background looks best. JPG and WebP work too.</span>
      </div>`;
      return;
    }
    const missing = l.exists === false;
    const own = exportShape();
    const [w, h] = shapePick || own || [9, 16];
    const on = nearestShape([w, h])[0];
    const ownName = own ? nearestShape(own)[0] : null;
    box.innerHTML = `${head}
      <div class="io-logo-body">
        <div class="io-logo-stage">
          <div class="io-logo-frame" data-corner="${esc(l.corner)}" style="aspect-ratio:${w} / ${h};width:min(100%, ${Math.round((240 * w) / h)}px);--logo-size:${l.size}%;--logo-alpha:${l.opacity / 100};--logo-margin:${marginOf(l)}">
            <span class="io-logo-sub" aria-hidden="true"></span>
            ${missing ? '<span class="io-logo-img is-missing"><i data-lucide="file-x"></i></span>' : `<img class="io-logo-img" src="${esc(mediaUrl(l.path))}" alt="">`}
          </div>
          <div class="io-shapes" role="group" aria-label="Preview shape">
            ${SHAPES.map(([name, sw, sh]) => `<button type="button" class="io-shape${name === on ? " is-on" : ""}" data-shape="${sw}x${sh}" aria-pressed="${name === on}"${name === ownName ? ' title="Your video\'s shape"' : ""}>${name}${name === ownName ? '<i data-lucide="film"></i>' : ""}</button>`).join("")}
          </div>
        </div>
        <div class="io-logo-controls">
          <div class="io-logo-file${missing ? " is-missing" : ""}" title="${esc(l.path)}">
            <i data-lucide="${missing ? "file-x" : "image"}"></i><span>${esc(missing ? `${l.name || "Logo"} - not found` : l.name || "Logo")}</span>
            <button type="button" class="io-btn io-btn--sm" data-logo-pick>Change</button>
          </div>
          <div class="io-logo-row">
            <span class="io-logo-label">Corner</span>
            <div class="io-corners" role="group" aria-label="Logo corner">
              ${CORNERS.map(([c, name]) => `<button type="button" class="io-corner${c === l.corner ? " is-on" : ""}" data-corner="${c}" title="${name}" aria-label="${name}" aria-pressed="${c === l.corner}"><i></i></button>`).join("")}
            </div>
          </div>
          <label class="io-logo-row">
            <span class="io-logo-label">Size</span>
            <input type="range" class="io-range" data-logo-size min="4" max="40" step="1" value="${l.size}">
            <span class="io-logo-val" data-val="size">${l.size}%</span>
          </label>
          <label class="io-logo-row">
            <span class="io-logo-label">Opacity</span>
            <input type="range" class="io-range" data-logo-opacity min="10" max="100" step="5" value="${l.opacity}">
            <span class="io-logo-val" data-val="opacity">${l.opacity}%</span>
          </label>
          <label class="io-logo-row" title="Distance from the edge">
            <span class="io-logo-label">Distance</span>
            <input type="range" class="io-range" data-logo-margin min="0" max="25" step="1" value="${marginOf(l)}">
            <span class="io-logo-val" data-val="margin">${marginOf(l)}%</span>
          </label>
        </div>
      </div>`;
  }

  async function pickLogo() {
    const p = current();
    if (!p) return;
    if (!window.electronAPI?.openFile) return toast("Choosing a logo needs the desktop app.", "error");
    const r = await window.electronAPI.openFile({
      title: "Choose a logo for the video",
      filters: [{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    if (!r || r.canceled || !r.filePath) return;
    const old = p.logo || LOGO_DEFAULTS;
    p.logo = { path: r.filePath, name: r.fileName, exists: true, corner: old.corner, size: old.size, opacity: old.opacity, margin: marginOf(old) };
    saveSoon();
    render();
  }

  // Size, opacity and distance move the drawing while the slider moves; saved a moment after.
  function setLogo(change, redraw = true) {
    const p = current();
    if (!p || !p.logo) return;
    Object.assign(p.logo, change);
    p.logo.margin = marginOf(p.logo);
    saveSoon();
    if (redraw) return render();
    const frame = $("io-logo")?.querySelector(".io-logo-frame");
    if (frame) {
      frame.style.setProperty("--logo-size", `${p.logo.size}%`);
      frame.style.setProperty("--logo-alpha", String(p.logo.opacity / 100));
      frame.style.setProperty("--logo-margin", String(p.logo.margin));
    }
    $("io-logo")?.querySelectorAll("[data-val]").forEach((el) => { el.textContent = `${p.logo[el.dataset.val]}%`; });
    renderPresets();
  }

  function renderPlayer() {
    const v = $("io-player");
    const name = $("io-player-name");
    const c = clipOf(playing);
    if (!v) return;
    const src = c && c.exists ? mediaUrl(c.path) : "";
    if (v.dataset.src !== src) {
      v.dataset.src = src;
      if (src) v.src = src;
      else { v.removeAttribute("src"); v.load(); }
    }
    $("io-player-box")?.classList.toggle("is-empty", !src);
    if (name) name.textContent = c ? `${c.name} · ${fmt(c.duration || 0, true)}` : "Pick a clip to preview it";
  }

  function render() {
    if (modal.classList.contains("hidden")) return;
    renderPresets();
    const p = current();
    $("io-editor")?.classList.toggle("hidden", !p);
    $("io-empty")?.classList.toggle("hidden", !!p);
    if (p) {
      const name = $("io-preset-name");
      if (name && document.activeElement !== name) name.value = p.name;
      const use = $("io-use");
      if (use) {
        const on = data.active === p.id;
        use.classList.toggle("is-on", on);
        use.innerHTML = on ? '<i data-lucide="check"></i>Used for exports' : '<i data-lucide="circle-check-big"></i>Use for exports';
      }
      renderStrip(p);
      renderLanes(p);
      renderLogo(p);
    }
    renderLibrary();
    renderPlayer();
    icons();
  }

  // ── Add-clip menu (a lane's "Add clip") ──
  function openAddMenu(btn, place) {
    closeAddMenu();
    const menu = document.createElement("div");
    menu.className = "io-menu custom-scrollbar";
    menu.id = "io-add-menu";
    menu.innerHTML = data.clips.filter((c) => c.exists).map((c) => `
      <button type="button" data-menu-clip="${esc(c.id)}" style="--c:${colorOf(c.id)}"><span class="io-dot"></span><span class="io-menu-name">${esc(c.name)}</span><span class="io-menu-len">${fmt(c.duration || 0)}</span></button>`).join("")
      || '<p class="io-muted">No clip found. Add clips to the library.</p>';
    btn.parentElement.appendChild(menu);
    menu.addEventListener("click", (e) => {
      const b = e.target.closest("[data-menu-clip]");
      if (!b) return;
      closeAddMenu();
      addToLineup(b.dataset.menuClip, place);
    });
  }
  const closeAddMenu = () => $("io-add-menu")?.remove();

  // ── Events ──
  modal.addEventListener("click", (e) => {
    if (e.target === modal) return close();
    if (!e.target.closest(".io-add-wrap")) closeAddMenu();
    const t = e.target.closest("button, [data-preset]");
    if (!t) return;
    if (t.id === "io-close") return close();
    if (t.id === "io-add-clips" || t.id === "io-add-clips-2") return addClips();
    if (t.id === "io-preset-new" || t.id === "io-first-preset") return newPreset();
    if (t.id === "io-dup") return current() && newPreset(current());
    if (t.id === "io-del") return deletePreset();
    if (t.id === "io-use") return setActive(data.active === selected ? null : selected);
    if (t.id === "io-none") return setActive(null);
    if (t.dataset.preset) {
      saveNow();
      selected = t.dataset.preset;
      return render();
    }
    if (t.dataset.addMenu) return openAddMenu(t, t.dataset.addMenu);
    if (t.dataset.play) {
      playing = t.dataset.play;
      render();
      const v = $("io-player");
      if (v && v.src) v.play().catch(() => { });
      return;
    }
    if (t.hasAttribute("data-logo-pick")) return pickLogo();
    if (t.hasAttribute("data-logo-remove")) {
      const p = current();
      if (p) { p.logo = null; saveSoon(); render(); }
      return;
    }
    if (t.classList.contains("io-corner")) return setLogo({ corner: t.dataset.corner });
    if (t.dataset.shape) {
      shapePick = t.dataset.shape.split("x").map(Number);
      const p = current();
      if (p) { renderLogo(p); icons(); }
      return;
    }
    const item = t.closest("[data-item]")?.dataset.item;
    if (item && t.dataset.move) return moveItem(item, +t.dataset.move);
    if (item && t.hasAttribute("data-remove")) return removeItem(item);
    const clip = t.closest("[data-clip]")?.dataset.clip;
    if (clip && t.dataset.add) return addToLineup(clip, t.dataset.add);
    if (clip && t.hasAttribute("data-remove-clip")) return removeClip(clip);
  });
  modal.addEventListener("change", (e) => {
    const item = e.target.closest("[data-item]")?.dataset.item;
    if (item && e.target.classList.contains("io-place")) return setPlace(item, e.target.value);
    if (item && e.target.classList.contains("io-time")) return setTime(item, e.target.value, e.target);
    if (e.target.id === "io-example") {
      try { localStorage.setItem("aiDubberIntroOutroExample", e.target.value); } catch (_) { }
      const p = current();
      if (p) { renderStrip(p); icons(); }
    }
  });
  modal.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.stopPropagation(); return close(); }
    if (e.key === "Enter" && (e.target.classList.contains("io-time") || e.target.id === "io-preset-name" || e.target.id === "io-example")) e.target.blur();
  });
  modal.addEventListener("input", (e) => {
    if (e.target.hasAttribute?.("data-logo-size")) return setLogo({ size: +e.target.value }, false);
    if (e.target.hasAttribute?.("data-logo-opacity")) return setLogo({ opacity: +e.target.value }, false);
    if (e.target.hasAttribute?.("data-logo-margin")) return setLogo({ margin: +e.target.value }, false);
  });
  $("io-preset-name")?.addEventListener("input", (e) => {
    const p = current();
    if (!p) return;
    p.name = e.target.value.slice(0, 60);
    renderPresets();
    saveSoon();
  });
  $("io-preset-name")?.addEventListener("blur", (e) => {
    const p = current();
    if (p && !e.target.value.trim()) { e.target.value = p.name = "Preset"; saveSoon(); renderPresets(); }
  });

  // Drag a library clip into a lane, or a lineup clip to another place in its lane or another lane.
  let drag = null;
  modal.addEventListener("dragstart", (e) => {
    const item = e.target.closest?.("[data-item]");
    const clip = e.target.closest?.("[data-clip]");
    if (item) drag = { item: item.dataset.item };
    else if (clip) drag = { clip: clip.dataset.clip };
    else return;
    e.dataTransfer.effectAllowed = item ? "move" : "copy";
    try { e.dataTransfer.setData("text/plain", "io"); } catch (_) { }
    (item || clip).classList.add("is-dragging");
  });
  modal.addEventListener("dragend", () => {
    drag = null;
    modal.querySelectorAll(".is-dragging, .is-over").forEach((el) => el.classList.remove("is-dragging", "is-over"));
    modal.querySelectorAll(".io-drop-line").forEach((el) => el.remove());
  });
  // Where in a lane the drop goes: before the row under the pointer's middle.
  const dropIndex = (list, y) => {
    const rows = [...list.querySelectorAll("[data-item]")].filter((r) => r.dataset.item !== drag?.item);
    const k = rows.findIndex((r) => { const b = r.getBoundingClientRect(); return y < b.top + b.height / 2; });
    return { rows, k: k < 0 ? rows.length : k };
  };
  modal.addEventListener("dragover", (e) => {
    const list = e.target.closest?.("[data-drop]");
    if (!drag || !list) return;
    e.preventDefault();
    modal.querySelectorAll(".is-over").forEach((el) => el !== list && el.classList.remove("is-over"));
    list.classList.add("is-over");
    modal.querySelectorAll(".io-drop-line").forEach((el) => el.remove());
    if (list.dataset.drop === "at") return; // inside clips sort by their time
    const { rows, k } = dropIndex(list, e.clientY);
    const line = document.createElement("div");
    line.className = "io-drop-line";
    if (rows[k]) list.insertBefore(line, rows[k]);
    else list.appendChild(line);
  });
  modal.addEventListener("dragleave", (e) => {
    const list = e.target.closest?.("[data-drop]");
    if (list && !list.contains(e.relatedTarget)) {
      list.classList.remove("is-over");
      list.querySelectorAll(".io-drop-line").forEach((el) => el.remove());
    }
  });
  modal.addEventListener("drop", (e) => {
    const list = e.target.closest?.("[data-drop]");
    if (!drag || !list) return;
    e.preventDefault();
    const place = list.dataset.drop;
    const { k } = dropIndex(list, e.clientY);
    const p = current();
    if (drag.clip) addToLineup(drag.clip, place, place === "at" ? null : k);
    else if (p) {
      const item = p.items.find((it) => it.id === drag.item);
      if (item) {
        insertItem(p, item, place, place === "at" ? null : k);
        saveSoon();
        render();
      }
    }
    drag = null;
  });

  // ── Open / close ──
  async function open(presetId) {
    if (presetId && presetId !== "none") selected = presetId;
    shapePick = null; // the drawing starts in the export's shape
    modal.classList.remove("hidden");
    try { const ex = localStorage.getItem("aiDubberIntroOutroExample"); if (ex && $("io-example")) $("io-example").value = ex; } catch (_) { }
    savedNote("");
    render();
    await load();
    if (presetId && presetOf(presetId)) selected = presetId;
    render();
  }
  function close() {
    closeAddMenu();
    saveNow();
    const v = $("io-player");
    if (v) v.pause();
    modal.classList.add("hidden");
  }

  // ── Export Settings: which preset every video export gets ──
  function fillExportRow() {
    const sel = $("branding-preset");
    if (!sel) return;
    const keep = document.activeElement === sel;
    sel.innerHTML = `<option value="">No intro &amp; outro</option>${data.presets.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}`;
    sel.value = data.active || "";
    if (keep) sel.focus();
    const sum = $("branding-preset-summary");
    if (sum) {
      const p = presetOf(data.active);
      const gone = p ? p.items.filter((it) => clipOf(it.clipId)?.exists === false).length : 0;
      const logoGone = !!(p && p.logo && p.logo.exists === false);
      sum.textContent = p ? `${summary(p)}${gone ? ` · ${gone} clip file${gone > 1 ? "s" : ""} not found` : ""}${logoGone ? " · logo image not found" : ""}` : data.presets.length ? "Exports get no clips." : "No presets yet: Edit makes one.";
      sum.style.color = gone || logoGone ? "#f87171" : "";
    }
  }
  listeners.add(fillExportRow);

  // ── Main preview: the logo the exports get, where and how they get it ──
  // The layer fills the preview's frame (#preview-aspect-wrapper, the export's shape, like the
  // Video text layer), so the logo sits as in the exported video: its width a share of the
  // frame's, its Distance (% of the frame's shorter side) from its corner (render_service.js logoGeometry).
  // Shown on the empty frame too, so the logo can be placed before a video is open; not on an
  // audio-only tab (no picture is exported). The preset "Used for exports" (a Dub Whole Series
  // run can pick another one in its own window).
  const previewVideo = $("main-video");
  const placeholder = $("video-placeholder");
  // An audio-only tab: no video shown, the placeholder showing its music note (studio-main.js).
  const audioOnlyTab = () => !!previewVideo && previewVideo.classList.contains("hidden")
    && !!placeholder && !placeholder.classList.contains("hidden") && /music/.test(placeholder.innerHTML);
  function renderPreviewLogo() {
    const layer = $("preview-logo-layer");
    const img = $("preview-logo");
    if (!layer || !img) return;
    const p = presetOf(data.active);
    const l = p && p.logo && p.logo.exists !== false ? p.logo : null;
    const show = !!l && !audioOnlyTab();
    layer.classList.toggle("hidden", !show);
    if (!show) return;
    const src = mediaUrl(l.path);
    if (img.dataset.src !== src) { img.dataset.src = src; img.src = src; }
    layer.dataset.corner = CORNERS.some(([c]) => c === l.corner) ? l.corner : "tr";
    layer.style.setProperty("--logo-size", `${l.size}%`);
    layer.style.setProperty("--logo-alpha", String(l.opacity / 100));
    layer.style.setProperty("--logo-margin", String(marginOf(l)));
  }
  listeners.add(renderPreviewLogo);
  // A tab switched to or from audio-only shows or hides it.
  const watch = new MutationObserver(renderPreviewLogo);
  if (previewVideo) watch.observe(previewVideo, { attributes: true, attributeFilter: ["class"] });
  if (placeholder) watch.observe(placeholder, { attributes: true, attributeFilter: ["class"], childList: true });
  window.setBrandingPreset = (id) => setActive(id || null);

  window.introOutro = {
    open,
    load,
    data: () => data,
    loaded: () => loaded,
    onChange: (fn) => { listeners.add(fn); if (loaded) fn(data); return () => listeners.delete(fn); },
    summary: (preset) => summary(preset),
    fmt,
    parseTime,
  };
  load();
})();
