/**
 * DAI-Transcribe Studio — Native Pro Suite for DR Dubber Pro
 * Batch Audio & Video Transcription, Subtitle Translation & Khmer Movie Title Localization
 * Powered by Google Gemini AI & Whisper Engine
 */

(() => {
  'use strict';

  // State
  const state = {
    isOpen: false,
    activeTab: 'batch', // 'batch' | 'translator'
    queue: [],
    isBatchRunning: false,
    batchAbortController: null,
    runningItemIds: new Set(), // queue items being processed right now (several run at once)
    batchItemIds: new Set(),   // every file in the current batch (for the overall %)
    batchStartedAt: 0,
    lastBatchMs: 0,            // how long the last finished batch took
    progressTimer: null,       // ticks the % / time-left display every second
    selectedPreviewItem: null,
    outputFolder: localStorage.getItem('aiDubberAutoSaveSrtCustomPath') || '',
    
    // Tab 2: Translator State
    translator: {
      file: null,
      fileName: '',
      rawText: '',
      sourceCues: [],
      translatedCues: [],
      isRunning: false,
      abortController: null,
      requestId: null,
      mode: 'upload', // 'upload' | 'raw' | 'tabs'
      tabJobs: [],    // "All Project Tabs" queue: { ref, name, lines, total, status, note }
      progress: { done: 0, total: 0 }
    },


    // Character Glossary
    glossary: []
  };

  // Helper DOM selector
  const $ = (id) => document.getElementById(id);

  // ── Drama genre (tests/drama-genre.test.js loads this block) ──
  // The app keeps one saved genre (the studio's genre button owns it, see window.dramaGenre in
  // studio-main.js). Both genre dropdowns here show it and change it, and Transcribe/Translate
  // read it from here. These dropdowns used to keep their own value, which was Ancient/Royal
  // after every restart, so Dub Whole Series translated modern dramas with royal court words.
  const GENRE_SELECT_IDS = ['dai-genre-select', 'dai-trans-genre-select'];
  const getDramaGenre = () => {
    const api = window.dramaGenre;
    if (api && typeof api.get === 'function') return api.get();
    try { return localStorage.getItem('dr_dubber_drama_genre') || 'historical'; } catch (e) { return 'historical'; }
  };
  const setSharedDramaGenre = (g) => {
    if (!g) return;
    const api = window.dramaGenre;
    if (api && typeof api.set === 'function') api.set(g); // also fires dr-drama-genre-change
    else {
      try { localStorage.setItem('dr_dubber_drama_genre', g); } catch (e) { }
    }
    syncGenreSelects();
  };
  const syncGenreSelects = () => {
    const g = getDramaGenre();
    GENRE_SELECT_IDS.forEach(id => {
      const el = $(id);
      if (el && el.value !== g) el.value = g;
    });
  };
  // ── end drama genre ──

  // Formatting helpers
  const formatBytes = (bytes) => {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const formatSeconds = (sec) => {
    const s = Math.round(sec || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    }
    return `${m}:${String(r).padStart(2, '0')}`;
  };

  const escapeHtml = (str) => {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };

  const getBackendBase = () => {
    const port = (window.electronAPI && typeof window.electronAPI.getBackendPort === 'function')
      ? 3001
      : 3001;
    return `http://localhost:${port}`;
  };

  // Settings keys
  const getSettingsApiKeys = () => {
    try {
      const keys = JSON.parse(localStorage.getItem('aiDubberApiKeys') || '[]');
      if (Array.isArray(keys) && keys.length > 0) return keys.filter(k => k && k.trim());
    } catch (e) {}
    const single = (localStorage.getItem('aiDubberApiKey') || '').trim();
    return single ? [single] : [];
  };
  // Gemini Web Router: its ready Gmails ("gweb:<id>", /api/gemini-web/dubber-keys) join the keys.
  // With "Router first" they lead, so each Gmail gets a tab of its own in Dub Whole Series and the
  // Settings keys are backups; with "Gmails only" the Gmails alone. DR Router's window.drPool did
  // this until it was removed (bcb7540): series then ran only as many tabs as Settings keys, e.g.
  // 2 tabs for 10 Gmails, and a PC with Gmails but no Settings key could not start one.
  const routerPool = { keys: [], routerFirst: false, gmailOnly: false, taskSplit: false };
  async function refreshRouterKeys() {
    try {
      const res = await fetch(`${getBackendBase()}/api/gemini-web/dubber-keys`);
      const d = await res.json();
      if (d && d.success && Array.isArray(d.keys)) {
        Object.assign(routerPool, { keys: d.keys.filter(Boolean), routerFirst: !!d.routerFirst, gmailOnly: !!d.gmailOnly, taskSplit: !!d.taskSplit });
      }
    } catch (e) { /* backend not up yet: keep the last list */ }
    return { ...routerPool, keys: routerPool.keys.slice() };
  }
  function mergeRouterKeys(own, task = 'general') {
    const web = routerPool.keys.filter((k) => !own.includes(k));
    if (!web.length) return own;
    if (routerPool.taskSplit) {
      if (task === 'transcribe' || task === 'audio') {
        return own.length ? [...own, ...web] : web;
      }
      if (task === 'translate' || task === 'text' || task === 'refactor') {
        return [...web, ...own];
      }
    }
    if (routerPool.routerFirst) return routerPool.gmailOnly ? web : [...web, ...own];
    return [...own, ...web];
  }
  const getActiveApiKeys = (task = 'general') => mergeRouterKeys(getSettingsApiKeys(), task);
  // studio-main.js asks before refusing to start for lack of a Settings key.
  window.geminiRouterKeys = refreshRouterKeys;
  window.getActiveApiKeys = getActiveApiKeys;
  // A Gmail is listed only while ready: it ranks with the ready keys, not after them.
  const isRouterKey = (k) => String(k || '').startsWith('gweb:');

  const getActiveModel = () => {
    return localStorage.getItem('aiDubberModel') || 'gemini-3.8-flash';
  };

  const loadGlossaryFromStorage = () => {
    try {
      const raw = localStorage.getItem('aiDubberGlossary') || localStorage.getItem('aiDubberDramaGlossary');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          state.glossary = parsed;
          return;
        }
      }
    } catch (e) {}
    state.glossary = [];
  };

  const saveGlossaryToStorage = () => {
    try {
      localStorage.setItem('aiDubberGlossary', JSON.stringify(state.glossary));
      localStorage.setItem('aiDubberDramaGlossary', JSON.stringify(state.glossary));
    } catch (e) {}
  };

  // Convert cues to SRT text
  const cuesToSrt = (cues) => {
    if (!Array.isArray(cues) || cues.length === 0) return '';
    return cues.map((c, idx) => {
      const startStr = formatSrtTimestamp(timeToSeconds(c.start));
      const endStr = formatSrtTimestamp(timeToSeconds(c.end));

      const genderTag = c.gender ? `[${c.gender}${c.emotion && c.emotion !== 'Neutral' ? `:${c.emotion}` : ''}] ` : '';
      const text = (c.text || c.khmer || '').trim();
      return `${idx + 1}\n${startStr} --> ${endStr}\n${genderTag}${text}\n`;
    }).join('\n');
  };

  // The server sends cue times as "HH:MM:SS.ss" strings; SRT files also use "HH:MM:SS,mmm".
  const timeToSeconds = (t) => {
    if (typeof t === 'number') return t;
    const parts = String(t || '').trim().replace(',', '.').split(':').map(parseFloat);
    if (parts.some(n => !Number.isFinite(n))) return 0;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
  };

  const formatSrtTimestamp = (seconds) => {
    const totalMs = Math.round(Math.max(0, parseFloat(seconds) || 0) * 1000);
    const hrs = Math.floor(totalMs / 3600000);
    const mins = Math.floor((totalMs % 3600000) / 60000);
    const secs = Math.floor((totalMs % 60000) / 1000);
    const millis = totalMs % 1000;
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
  };

  const formatVttTimestamp = (seconds) => {
    return formatSrtTimestamp(seconds).replace(',', '.');
  };

  // Convert cues to VTT text
  const cuesToVtt = (cues) => {
    if (!Array.isArray(cues) || cues.length === 0) return 'WEBVTT\n\n';
    let vtt = 'WEBVTT\n\n';
    cues.forEach((c, idx) => {
      const startStr = formatVttTimestamp(timeToSeconds(c.start));
      const endStr = formatVttTimestamp(timeToSeconds(c.end));
      const genderTag = c.gender ? `[${c.gender}] ` : '';
      vtt += `${idx + 1}\n${startStr} --> ${endStr}\n${genderTag}${(c.text || '').trim()}\n\n`;
    });
    return vtt;
  };

  // Convert cues to Plain TXT
  const cuesToTxt = (cues) => {
    if (!Array.isArray(cues) || cues.length === 0) return '';
    return cues.map(c => (c.text || '').trim()).filter(Boolean).join('\n');
  };

  // Download string as file helper
  const triggerDownload = (content, filename, mimeType = 'text/plain;charset=utf-8') => {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 200);
  };

  // ──────────────────────────────────────────────────────────────────────────
  // MODAL CONTROLS & INITIALIZATION
  // ──────────────────────────────────────────────────────────────────────────

  function initDaiTranscribeStudio() {
    loadGlossaryFromStorage();
    setupEventListeners();
    updateApiStatusDisplay();
    renderQueueTable();
    updateOutputFolderDisplay();
  }

  function openDaiTranscribeModal(initialTab = 'batch') {
    const modal = $('modal-dai-transcribe');
    if (!modal) return;
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    state.isOpen = true;
    syncGenreSelects();
    switchTab(initialTab);
    updateApiStatusDisplay();
    updateOutputFolderDisplay();
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function closeDaiTranscribeModal() {
    const modal = $('modal-dai-transcribe');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    state.isOpen = false;
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    ['batch', 'translator'].forEach(t => {
      const btn = $(`dai-tab-btn-${t}`);
      const pane = $(`dai-pane-${t}`);
      if (btn && pane) {
        if (t === tabName) {
          btn.className = 'dai-tab-btn active px-4 py-2.5 rounded-xl text-xs font-bold transition-all flex items-center gap-2 border bg-indigo-500/20 border-indigo-500/50 text-indigo-300 shadow-md';
          pane.classList.remove('hidden');
          pane.classList.add('flex');
        } else {
          btn.className = 'dai-tab-btn px-4 py-2.5 rounded-xl text-xs font-semibold transition-all flex items-center gap-2 border border-transparent text-[var(--text-secondary)] hover:text-white hover:bg-[var(--bg-hover)]';
          pane.classList.add('hidden');
          pane.classList.remove('flex');
        }
      }
    });

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  // ── Per-key quota state (from the backend: what Google answered for each key so far) ──
  const formatWaitShort = (ms) => {
    if (!(ms > 0)) return '';
    if (ms < 60000) return `${Math.max(1, Math.ceil(ms / 1000))}s`;
    const min = Math.ceil(ms / 60000);
    return min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`;
  };

  // Full class names (not built from the color name) so the Tailwind build can see them.
  const KEY_STATUS_CLASSES = {
    emerald: { text: 'text-emerald-400', dot: 'bg-emerald-400', badge: 'bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-400' },
    amber: { text: 'text-amber-400', dot: 'bg-amber-400', badge: 'bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-amber-400' },
    rose: { text: 'text-rose-400', dot: 'bg-rose-400', badge: 'bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-400' },
    gray: { text: 'text-gray-400', dot: 'bg-gray-500', badge: 'bg-gray-500/10 hover:bg-gray-500/20 border border-gray-500/30 text-gray-400' }
  };

  // The app only learns a key's limits from Google's answers: "Ready" (green) is a key Google
  // answered since its daily reset; one not asked since then is "Not checked today" (grey) -
  // another computer may have used it up. elapsed: ms since the status was fetched (the
  // countdowns go on between fetches).
  function keyStatusView(s, elapsed = 0) {
    if (!s) return { color: 'emerald', text: 'Ready' };
    const left = (ms) => formatWaitShort((ms || 0) - elapsed) || 'a moment';
    if (s.state === 'invalid') {
      const why = s.message ? ` (${s.message})` : '';
      return s.dead
        ? { color: 'rose', resting: true, text: `Refused by Google · not used, tried again in ${left(s.retryAfterMs)} or when added again`, title: `Google refused this key${why}. Delete it and add it again to try it sooner.` }
        : { color: 'rose', resting: true, text: 'Rejected by Google (invalid or expired key)', title: `Rejected by Google${why}` };
    }
    if (s.state === 'daily') return { color: 'rose', resting: true, text: `Out for today · limit lifts in ${left(s.retryAfterMs)}`, title: 'Google said this key used up its daily quota. It is skipped until then (the app checks once or twice sooner, because Google sometimes says it too early).' };
    if (s.state === 'cooling') return { color: 'amber', resting: true, text: `Rate-limited · limit lifts in ${left(s.retryAfterMs)}` };
    if (s.state === 'partial') {
      const out = s.models.map(m => `${m.model.replace(/^gemini-/, '')} ${m.daily ? 'out today' : 'busy'}, lifts in ${left(m.retryAfterMs)}`);
      return { color: 'amber', text: `Ready · ${out.join(' · ')}`, title: 'Google counts each model on its own: this key still works on its other models.' };
    }
    if (s.checkedToday === false) return { color: 'gray', text: 'Not checked today', title: 'Google has not answered this key since its daily reset, so the app does not know its limits yet - another computer may have used it up. "Check limits" asks every key once.' };
    return { color: 'emerald', text: 'Ready' };
  }

  // The last statuses, kept so the countdowns and the Ready / Resting groups update every
  // second without asking the backend again.
  let shownKeyStatuses = null; // { statuses, keys, at }
  let deadKeys = []; // refused by Google for good (deleted service account, invalid / expired key)

  // "Check limits" answers per model of each key (key -> { at, checks }), shown as chips under
  // the key until the next check. A model a job used up since then shows its live rest instead.
  const keyModelChecks = new Map();
  function modelChipView(c, left) {
    const name = String(c.model).replace(/^gemini-/, '');
    if (c.state === 'ok') return { color: 'emerald', text: `${name} ✓`, title: `${c.model}: ready - Google answered it.` };
    if (c.noQuota) return { color: 'gray', text: `${name} · no quota`, title: `${c.model}: this key's plan has no quota for it (Google: "limit: 0"). Jobs skip it.` };
    if (c.state === 'daily') return c.ms > 0
      ? { color: 'rose', text: `${name} · out today · ${left(c.ms)}`, title: `${c.model}: daily quota used up on this key. Resting; it is asked again in ${left(c.ms)}.` }
      : { color: 'gray', text: `${name} · rest over`, title: `${c.model}: its rest is over - not asked again yet.` };
    if (c.state === 'minute') return c.ms > 0
      ? { color: 'amber', text: `${name} · rest ${left(c.ms)}`, title: `${c.model}: per-minute limit hit. Resting for ${left(c.ms)}.` }
      : { color: 'gray', text: `${name} · rest over`, title: `${c.model}: its rest is over - not asked again yet.` };
    if (c.state === 'busy') return { color: 'amber', text: `${name} · Google busy`, title: `${c.model}: Google is overloaded on this model right now - says nothing about this key's limit.` };
    if (c.state === 'gone') return { color: 'gray', text: `${name} · not available`, title: `${c.model}: Google says this key cannot use it.` };
    if (c.state === 'invalid') return { color: 'rose', text: `${name} · key refused`, title: c.message || 'Google refused the key.' };
    return { color: 'gray', text: `${name} · error`, title: c.message || 'No clear answer from Google.' };
  }
  function drawKeyModelChips(el, key, s, elapsed) {
    const col = el.parentElement;
    if (!col) return;
    let box = col.querySelector('[data-dai-keymodels]');
    const check = keyModelChecks.get(key);
    if (!check) { if (box) box.remove(); return; }
    if (!box) {
      box = document.createElement('div');
      box.dataset.daiKeymodels = '1';
      box.className = 'flex flex-wrap gap-1 mt-1';
      col.appendChild(box);
    }
    const sinceCheck = Date.now() - check.at;
    const live = new Map((s && s.models || []).map((m) => [m.model, m]));
    const html = check.checks.map((c0) => {
      // A rest that began after the check (a job used the model up) wins over the check's answer.
      const l = live.get(c0.model);
      const c = l && (c0.state === 'ok' || !(c0.retryAfterMs - sinceCheck > 0))
        ? { ...c0, state: l.daily ? 'daily' : 'minute', ms: l.retryAfterMs - elapsed }
        : { ...c0, ms: (c0.retryAfterMs || 0) - sinceCheck };
      const v = modelChipView(c, (ms) => formatWaitShort(ms) || 'a moment');
      const k = KEY_STATUS_CLASSES[v.color];
      return `<span class="inline-flex items-center gap-1 text-[10px] leading-none px-1.5 py-0.5 rounded ${k.badge}" title="${escapeHtml(v.title)}">${escapeHtml(v.text)}</span>`;
    }).join('');
    if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
  }

  function drawKeyStatuses() {
    if (!shownKeyStatuses) return;
    const elapsed = Date.now() - shownKeyStatuses.at;
    const resting = new Set();
    deadKeys = shownKeyStatuses.statuses.map((s, idx) => (s.state === 'invalid' && s.dead ? shownKeyStatuses.keys?.[idx] : null)).filter(Boolean);
    shownKeyStatuses.statuses.forEach((s, idx) => {
      const el = document.querySelector(`[data-dai-keystatus="${idx}"]`);
      if (!el) return;
      const v = keyStatusView(s, elapsed);
      if (v.resting && !((s.retryAfterMs || 0) - elapsed <= 0 && s.state !== 'invalid')) resting.add(idx);
      const c = KEY_STATUS_CLASSES[v.color];
      el.className = `text-[10px] ${c.text} flex items-center gap-1 min-w-0`;
      el.innerHTML = `<span class="w-1.5 h-1.5 rounded-full ${c.dot} shrink-0"></span> <span class="truncate">${escapeHtml(v.text)}</span>`;
      el.title = v.title || v.text;
      const key = shownKeyStatuses.keys?.[idx];
      if (key) drawKeyModelChips(el, key, s, elapsed);
    });
    groupKeyRows(resting);
  }

  // Settings' key list: the keys that can work first, then a "Resting" group (skipped until
  // their limit lifts). Only the rows move; each keeps its own number.
  function groupKeyRows(resting) {
    const list = document.getElementById('api-keys-list');
    if (!list) return;
    const rows = [...list.querySelectorAll('.api-key-row')].filter((r) => r.querySelector('[data-dai-keystatus]'));
    if (!rows.length) return;
    const idxOf = (r) => Number(r.querySelector('[data-dai-keystatus]').dataset.daiKeystatus);
    const ordered = [...rows].sort((a, b) => (resting.has(idxOf(a)) - resting.has(idxOf(b))) || idxOf(a) - idxOf(b));
    let head = document.getElementById('api-keys-resting-head');
    if (resting.size && !head) {
      head = document.createElement('div');
      head.id = 'api-keys-resting-head';
      head.className = 'text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)] pt-2 pb-0.5 px-1';
    }
    if (head) {
      head.className = 'flex items-center justify-between gap-2 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)] pt-2 pb-0.5 px-1';
      const html = `<span>Resting · ${resting.size} key${resting.size === 1 ? '' : 's'} skipped until the limit lifts</span>` +
        (deadKeys.length ? `<button type="button" class="remove-dead-keys normal-case tracking-normal text-[11px] font-semibold px-2 py-0.5 rounded-md border border-rose-500/40 text-rose-400 hover:bg-rose-500/10" title="Google refused these keys for good (a deleted service account, an invalid or expired key) - they are retried every day and refused every time.">Remove ${deadKeys.length} dead key${deadKeys.length === 1 ? '' : 's'}</button>` : '');
      if (head.dataset.html !== html) { head.innerHTML = html; head.dataset.html = html; }
    }
    const want = [];
    ordered.forEach((r) => {
      if (head && resting.size && resting.has(idxOf(r)) && !want.includes(head)) want.push(head);
      want.push(r);
    });
    if (!resting.size && head) head.remove();
    // Re-append only when the order changed (the list is redrawn every second).
    const current = [...list.children].filter((el) => el.classList.contains('api-key-row') || el.id === 'api-keys-resting-head');
    if (current.length === want.length && current.every((el, i) => el === want[i])) return;
    want.forEach((el) => list.appendChild(el));
  }

  setInterval(() => {
    if (shownKeyStatuses && document.querySelector('[data-dai-keystatus]')) drawKeyStatuses();
  }, 1000);

  document.addEventListener('click', async (e) => {
    if (!e.target.closest('.remove-dead-keys') || !deadKeys.length || typeof window.removeGeminiApiKeys !== 'function') return;
    const removed = await window.removeGeminiApiKeys(deadKeys);
    if (removed) {
      showToast(`Removed ${removed} dead key(s).`, 'success');
      refreshKeyStatuses();
    }
  });

  // Settings' "Check limits": asks every key which of its job models (the chosen one and the
  // backups) Google limited today - one tiny request per model, a used-up model is refused at
  // no cost - and shows the answer per model under each key (drawKeyModelChips).
  // auto: the one retry it makes by itself when Google was overloaded (3 minutes later).
  let recheckTimer = null;
  const RECHECK_MS = 3 * 60 * 1000;
  async function checkKeyLimits(btn, { auto = false } = {}) {
    clearTimeout(recheckTimer); // pressed again by hand: that is the retry
    recheckTimer = null;
    // Gemini Web Router Gmails ("gweb:") show their credits in the router page; asking them here
    // would only spend those credits.
    const keys = getActiveApiKeys().filter((k) => !String(k).startsWith('gweb:'));
    if (!keys.length) return showToast('Add a Gemini API key first.', 'warning');
    btn = btn || $('btn-check-key-limits');
    if (btn) btn.disabled = true;
    const model = $('dai-model-select')?.value || getActiveModel();
    showToast(auto ? `Checking the keys again on ${model}…` : `Checking ${keys.length} key(s) on ${model}…`, 'info');
    // Live count on the button while it runs (a big key list takes a minute or more).
    const label = btn && [...btn.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
    const labelText = label ? label.textContent : '';
    const progressTimer = label && setInterval(async () => {
      try {
        const p = await (await fetch(`${getBackendBase()}/api/gemini-check-limits/progress`)).json();
        if (p.running && p.total) label.textContent = ` Checking ${p.done}/${p.total}… `;
      } catch (e) { }
    }, 1000);
    try {
      const res = await fetch(`${getBackendBase()}/api/gemini-check-limits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys, model })
      });
      const d = await res.json();
      if (!d.success) throw new Error(d.error || 'check failed');
      const checkedAt = Date.now();
      (d.keys || []).forEach((s, i) => { if (s && Array.isArray(s.checks) && keys[i]) keyModelChecks.set(keys[i], { at: checkedAt, checks: s.checks }); });
      shownKeyStatuses = { statuses: d.keys, keys, at: checkedAt };
      drawKeyStatuses();
      updateApiStatusDisplay();
      if (d.stoppedBusy) {
        // "High demand" says nothing about a key's limits: one more try by itself a little later.
        if (!auto) {
          recheckTimer = setTimeout(() => checkKeyLimits(null, { auto: true }), RECHECK_MS);
          showToast(`Google is overloaded on ${model} and its backup models right now - every key answered "high demand", which says nothing about its limits. Checking again by itself in 3 minutes.`, 'warning');
        } else {
          showToast(`Google is still overloaded on ${model} and its backups. Press Check limits again later - a series started now would be slow too.`, 'warning');
        }
        return;
      }
      const parts = [`${d.ready} ready`];
      if (d.limited) parts.push(`${d.limited} out of quota`);
      if (d.refused) parts.push(`${d.refused} refused`);
      if (d.busy) parts.push(`${d.busy} not known (Google busy)`);
      if (d.alreadyResting) parts.push(`${d.alreadyResting} already resting (not asked)`);
      // Per model, over all keys: ready on N, resting on N, out today on N, no quota.
      const short = (m) => String(m).replace(/^gemini-/, '');
      const perModel = Object.entries(d.models || {}).map(([m, s]) => {
        const bits = [];
        if (s.ready) bits.push(`${s.ready} ready`);
        if (s.minute) bits.push(`${s.minute} resting`);
        if (s.daily) bits.push(`${s.daily} out today`);
        if (s.noQuota) bits.push('no quota');
        if (s.other) bits.push(`${s.other} busy/other`);
        return `${short(m)}: ${bits.join(', ')}`;
      });
      const note = perModel.length ? ` Models - ${perModel.join(' · ')}. Details under each key.` : '';
      showToast(`Key check on ${model}: ${parts.join(', ')}.${note}`, d.ready ? 'success' : 'warning');
    } catch (e) {
      showToast(`Could not check the keys: ${e.message}`, 'error');
    } finally {
      clearInterval(progressTimer);
      if (label) label.textContent = labelText;
      if (btn) btn.disabled = false;
    }
  }

  let keyStatusFetchedAt = 0;
  async function refreshKeyStatuses() {
    const keys = getActiveApiKeys();
    if (!keys.length) return;
    keyStatusFetchedAt = Date.now();
    let statuses;
    try {
      const res = await fetch(`${getBackendBase()}/api/gemini-key-status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys })
      });
      statuses = (await res.json()).keys;
    } catch (e) { return; }
    if (!Array.isArray(statuses)) return;

    // Key list in the API key modal (rows are in the same order as the keys).
    shownKeyStatuses = { statuses, keys, at: Date.now() };
    drawKeyStatuses();

    // Header badge: how many keys can take work right now.
    const badge = $('dai-api-key-badge');
    if (!badge) return;
    const ready = statuses.filter(s => s.state === 'ok' || s.state === 'partial').length;
    const allDaily = statuses.every(s => s.state === 'daily' || s.state === 'invalid');
    const soonest = Math.min(...statuses.filter(s => s.retryAfterMs > 0).map(s => s.retryAfterMs));
    const color = ready === keys.length ? 'emerald' : ready > 0 ? 'amber' : 'rose';
    const unchecked = statuses.filter(s => s.state === 'ok' && s.checkedToday === false).length;
    const label = ready === keys.length
      ? `${keys.length} API Key${keys.length > 1 ? 's' : ''} Active${unchecked ? ` · ${keys.length - unchecked} checked today` : ''}`
      : ready > 0
        ? `${ready}/${keys.length} Keys Ready`
        : allDaily ? `Daily Limit Reported · rechecking in ${formatWaitShort(soonest)}` : `All Keys Rate-Limited · ${formatWaitShort(soonest)}`;
    const c = KEY_STATUS_CLASSES[color];
    badge.innerHTML = `<span class="w-2 h-2 rounded-full ${c.dot}${color === 'emerald' ? ' animate-pulse' : ''}"></span>
      <span>${escapeHtml(label)}</span>
      <i data-lucide="key" class="w-3 h-3 ml-0.5 opacity-80"></i>`;
    badge.className = `flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-semibold ${c.badge} cursor-pointer transition-all shadow-sm active:scale-95`;
    badge.title = color === 'emerald' ? '' : 'Click to see the quota state of each key';
    if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
  }

  function updateApiStatusDisplay() {
    const keys = getActiveApiKeys();
    const model = getActiveModel();
    const badge = $('dai-api-key-badge');
    const modelSelect = $('dai-model-select');
    const transModelSelect = $('dai-trans-model-select');

    if (badge) {
      badge.onclick = () => openApiKeySettings();
      if (keys.length > 0) {
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
          <span>${keys.length} API Key${keys.length > 1 ? 's' : ''} Active</span>
          <i data-lucide="key" class="w-3 h-3 ml-0.5 opacity-80"></i>`;
        badge.className = 'flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-semibold bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-400 cursor-pointer transition-all shadow-sm active:scale-95';
        refreshKeyStatuses();
      } else {
        badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-rose-400"></span>
          <span>No Gemini Key (Click to Add)</span>
          <i data-lucide="key" class="w-3 h-3 ml-0.5 opacity-80"></i>`;
        badge.className = 'flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-semibold bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-400 cursor-pointer transition-all shadow-sm active:scale-95';
      }
      if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
      }
    }

    [modelSelect, transModelSelect].forEach(sel => {
      if (sel) {
        if ([...sel.options].some(o => o.value === model)) {
          sel.value = model;
        }
      }
    });
  }

  function updateOutputFolderDisplay() {
    const folder = state.outputFolder || localStorage.getItem('aiDubberAutoSaveSrtCustomPath') || 'Desktop ➔ transcribe output';
    const el = $('dai-output-folder-text');
    if (el) {
      // Shown from the end (the folder's own name stays in view); the mark keeps the path's
      // first character in place in that right-to-left box.
      el.textContent = '\u200E' + folder;
      el.title = folder;
    }
  }

  // ──────────────────────────────────────────────────────────────────────────
  // TAB 1: BATCH QUEUE LOGIC
  // ──────────────────────────────────────────────────────────────────────────

  async function probeMediaDuration(fileOrPath) {
    return new Promise((resolve) => {
      try {
        const media = document.createElement('video');
        media.preload = 'metadata';
        let url;
        if (typeof fileOrPath === 'string') {
          url = fileOrPath.startsWith('http') ? fileOrPath : `${getBackendBase()}/api/audio?path=${encodeURIComponent(fileOrPath)}`;
        } else if (fileOrPath instanceof Blob) {
          url = URL.createObjectURL(fileOrPath);
        }
        if (!url) return resolve(0);

        media.onloadedmetadata = () => {
          if (fileOrPath instanceof Blob) URL.revokeObjectURL(url);
          resolve(media.duration || 0);
        };
        media.onerror = () => {
          if (fileOrPath instanceof Blob) URL.revokeObjectURL(url);
          resolve(0);
        };
        media.src = url;
      } catch (e) {
        resolve(0);
      }
    });
  }

  // "+ Add All Dubber Tabs": every open tab's video goes into the queue. Start Batch then extracts
  // its audio (saving transcribe_<episode>.mp3 in the Save Folder) and makes the SRT, and
  // "Open All as Dubber Tabs" puts each SRT back into the tab it came from.
  function addDubberTabsToQueue() {
    const bridge = window.dubberBridge;
    if (!bridge) {
      showToast('DR Dubber Pro projects engine not loaded.', 'error');
      return;
    }
    const tabs = bridge.tabList();
    const usable = tabs.filter((t) => t.path);
    if (usable.length === 0) {
      showToast(tabs.length ? 'None of the open tabs has a video file on disk.' : 'No Dubber tabs are open. Load your videos in DR Dubber first.', 'warning');
      return;
    }
    const before = state.queue.length;
    addFilesToQueue(usable.map((t) => ({
      filePath: t.path,
      fileName: t.path.split(/[\\/]/).pop(),
      fileUrl: `${getBackendBase()}/api/audio?path=${encodeURIComponent(t.path)}`,
      targetTab: t.ref,
      partIndex: t.number,
    })), { quiet: true });
    const added = state.queue.length - before;
    const skipped = tabs.length - usable.length;
    if (!added) {
      showToast('All open tabs are already in the queue.', 'info');
      return;
    }
    showToast(`Added ${added} tab(s) to the queue${usable.length > added ? ` (${usable.length - added} already in it)` : ''}${skipped ? `, ${skipped} tab(s) without a video file skipped` : ''}. Press Start Batch to make their SRTs.`, 'success');
  }

  // "Transcribe All Tabs" (main window): every tab with a video on disk is transcribed by this
  // batch engine (parallel, live %, quota-aware) and each transcript is written straight back
  // into its tab. Resolves with the batch summary, or null when nothing ran.
  // onlyRefs (optional Set of project objects): transcribe just those tabs, e.g. a retry of
  // the tabs that came back empty.
  // oneAtATime: one tab at a time, like pressing Transcribe on each tab. Several tabs at once
  // multiply the Gemini requests, and rate-limited chunks then go to a fallback model that
  // splits the dialogue differently (fewer, longer lines).
  // keyPerTab: one tab per API key, all at once - each key (its own Google project) carries
  // one request at a time, and a rate limit is waited out on the same model.
  async function transcribeAllTabs({ onlyRefs = null, oneAtATime = false, keyPerTab = false } = {}) {
    const bridge = window.dubberBridge;
    if (!bridge) {
      showToast('DR Dubber Pro projects engine not loaded.', 'error');
      return null;
    }
    if (state.isBatchRunning) {
      openDaiTranscribeModal('batch');
      showToast('A batch is already running - see its progress here.', 'info');
      return null;
    }
    const tabs = bridge.tabList().filter((t) => t.path && (!onlyRefs || onlyRefs.has(t.ref)));
    const busy = tabs.filter((t) => bridge.isTabBusy(t.ref));
    const usable = tabs.filter((t) => !bridge.isTabBusy(t.ref));
    if (!usable.length) {
      showToast(busy.length ? 'Every tab is busy (generating voice or transcribing).' : 'No tab has a video file on disk.', 'warning');
      return null;
    }
    await addFilesToQueue(usable.map((t) => ({
      filePath: t.path,
      fileName: t.path.split(/[\\/]/).pop(),
      fileUrl: `${getBackendBase()}/api/audio?path=${encodeURIComponent(t.path)}`,
      targetTab: t.ref,
      partIndex: t.number,
    })), { quiet: true });
    // Files already in the queue (even finished ones) are transcribed again for their tab; a
    // part done in the last few hours comes back from the server's cache without using quota.
    // Only these tabs' items run: older queue items (e.g. from a previous series part whose
    // tabs are closed) must not be re-run or counted in this batch's summary.
    const runIds = new Set();
    for (const t of usable) {
      const item = state.queue.find((q) => q.filePath === t.path);
      if (!item || ['extracting', 'transcribing'].includes(item.status)) continue;
      Object.assign(item, { targetTab: t.ref, partIndex: t.number, autoApplyToTab: true, appliedToTab: false, repairIncomplete: false, status: 'pending', error: null, progress: 0 });
      runIds.add(item.id);
    }
    renderQueueTable();
    if (busy.length) showToast(`${busy.length} busy tab(s) skipped (generating voice or transcribing).`, 'warning');
    if (!runIds.size) return null;
    openDaiTranscribeModal('batch');
    return startBatch(runIds, { maxParallel: oneAtATime ? 1 : null, keyPerTab });
  }

  async function addFilesToQueue(files, { quiet = false } = {}) {
    if (!files || files.length === 0) return;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const isElectronObj = f && typeof f === 'object' && f.filePath;
      const fileName = isElectronObj ? f.fileName : f.name;
      const filePath = isElectronObj ? f.filePath : (f.path || null);
      const size = isElectronObj ? 0 : (f.size || 0);

      // Check if already in queue
      // By path when there is one: the same file name in another folder is a different file.
      const existing = state.queue.find(q => (filePath ? q.filePath === filePath : q.fileName === fileName));
      if (existing) continue;

      const ext = (fileName || '').split('.').pop().toLowerCase();
      const isAudio = ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma'].includes(ext);
      const isSubtitle = ['srt', 'vtt'].includes(ext);

      const queueItem = {
        id: `q_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        rawFile: isElectronObj ? null : f,
        fileName: fileName,
        filePath: filePath,
        fileUrl: isElectronObj ? f.fileUrl : null,
        fileExt: ext,
        isAudio,
        isSubtitle,
        size: size,
        duration: 0,
        status: 'pending', // 'pending' | 'extracting' | 'transcribing' | 'completed' | 'failed'
        progress: 0,
        progressText: 'Queued',
        cuesCount: 0,
        subtitles: [],
        srtText: '',
        error: null,
        requestId: `dai_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        // From "+ Add All Dubber Tabs": the tab the episode came from, so its SRT goes back there.
        targetTab: (isElectronObj && f.targetTab) || null,
        partIndex: (isElectronObj && f.partIndex) || 1
      };

      state.queue.push(queueItem);
      renderQueueTable();

      // Probe duration in background
      probeMediaDuration(filePath || f).then(dur => {
        queueItem.duration = dur;
        renderQueueTable();
      });
    }

    renderQueueTable();
    if (!quiet) showToast(`Added ${files.length} file(s) to Batch Queue`, 'success');
  }

  function removeQueueItem(id) {
    const idx = state.queue.findIndex(q => q.id === id);
    if (idx !== -1) {
      state.queue.splice(idx, 1);
      renderQueueTable();
    }
  }

  function clearQueue() {
    if (state.isBatchRunning) {
      if (!confirm('A batch job is currently running. Stop and clear queue?')) return;
      stopBatch();
    }
    state.queue = [];
    renderQueueTable();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // PROGRESS ESTIMATES
  // ──────────────────────────────────────────────────────────────────────────
  // The server only reports when a whole chunk is finished, and with API Saver a part is ONE
  // chunk, so on its own the bar would sit still for many minutes. Between reports the bar moves
  // on time instead, using how long earlier files took per second of audio (remembered across
  // sessions, separately for API Saver on/off since their speed differs).
  //   0-10%  extract audio   10-90%  Gemini transcribe   90-98%  double-check / fix Khmer   100% saved
  const DEFAULT_SEC_PER_AUDIO_SEC = 1.0;
  const EXTRACT_EXPECTED_MS = 20000;
  const REPAIR_EXPECTED_MS = 120000; // the server's gap-check time budget

  const rateStorageKey = (apiSaver) => `daiTranscribeSecPerAudioSec${apiSaver ? '_saver' : ''}`;
  function getTranscribeRate(apiSaver) {
    try {
      const v = parseFloat(localStorage.getItem(rateStorageKey(apiSaver)));
      if (v > 0.05 && v < 20) return v;
    } catch (e) {}
    return DEFAULT_SEC_PER_AUDIO_SEC;
  }
  function learnTranscribeRate(item) {
    const audioSec = Number(item.duration) || 0;
    if (!(audioSec > 30) || !item.transcribeStartedAt) return;
    const sample = ((item.repairStartedAt || Date.now()) - item.transcribeStartedAt) / 1000 / audioSec;
    // Smoothed, so one slow file (Google busy) doesn't throw off every later estimate.
    const next = getTranscribeRate(item.apiSaver) * 0.6 + sample * 0.4;
    try { localStorage.setItem(rateStorageKey(item.apiSaver), String(next)); } catch (e) {}
  }

  // Linear up to 85% of the expected time, then slows down and never reaches the end, so a
  // stage that runs late keeps creeping instead of showing a finished bar.
  const easeShare = (t) => (t <= 0.85 ? Math.max(0, t) : 0.85 + 0.13 * (1 - Math.exp(-(t - 0.85) / 0.6)));

  function computeItemProgress(item, now = Date.now()) {
    if (item.status === 'completed') return 100;
    if (item.status === 'failed') return item.progress || 0;
    if (item.status === 'extracting') {
      return 1 + 9 * easeShare((now - (item.extractStartedAt || now)) / EXTRACT_EXPECTED_MS);
    }
    if (item.status === 'transcribing') {
      if (item.repairStartedAt) {
        const share = item.repairTotal > 0
          ? item.repairDone / item.repairTotal
          : (now - item.repairStartedAt) / REPAIR_EXPECTED_MS;
        return 90 + 8 * easeShare(share);
      }
      const chunkShare = item.chunkTotal > 0 ? item.chunkDone / item.chunkTotal : 0;
      const expectedMs = Math.max(30000, (Number(item.duration) || 300) * getTranscribeRate(item.apiSaver) * 1000);
      const timeShare = easeShare((now - (item.transcribeStartedAt || now)) / expectedMs);
      return 10 + 80 * Math.min(0.99, Math.max(chunkShare, timeShare));
    }
    return 0;
  }

  const formatDurationShort = (ms) => {
    const totalMin = Math.round(ms / 60000);
    if (totalMin < 1) return '<1m';
    const h = Math.floor(totalMin / 60);
    return h > 0 ? `${h}h ${String(totalMin % 60).padStart(2, '0')}m` : `${totalMin}m`;
  };

  // Remaining time from progress so far: elapsed * (left / done). Hidden until there is
  // enough progress for the guess to mean anything.
  function etaText(pct, elapsedMs) {
    if (!(pct >= 3) || elapsedMs < 10000 || pct >= 100) return '';
    return `~${formatDurationShort(elapsedMs * (100 - pct) / pct)} left`;
  }

  function itemStageLabel(item) {
    if (item.status === 'extracting') return 'Extracting audio';
    if (item.status !== 'transcribing') return item.progressText || '';
    const note = item.progressNote || '';
    if (/retrying/i.test(note)) return /connection/i.test(note) ? 'Connection retry' : 'Google busy, retrying';
    if (item.repairStartedAt) return /translating/i.test(note) ? 'Fixing Khmer lines' : 'Double-checking';
    return item.chunkTotal > 1 ? `Transcribing ${item.chunkDone}/${item.chunkTotal}` : 'Transcribing';
  }

  const batchItems = () => state.queue.filter(q => state.batchItemIds.has(q.id));

  // Updates only the numbers/bars in place (called every second while a batch runs); the
  // table itself is rebuilt by renderQueueTable() only when a file changes status.
  function updateProgressDom() {
    const now = Date.now();
    for (const item of state.queue) {
      const running = item.status === 'extracting' || item.status === 'transcribing';
      if (!running) continue;
      const pct = Math.floor(computeItemProgress(item, now));
      item.progress = pct;
      const sel = (attr) => document.querySelector(`[${attr}="${CSS.escape(item.id)}"]`);
      const pctEl = sel('data-dai-pct');
      const barEl = sel('data-dai-bar');
      const labelEl = sel('data-dai-label');
      const etaEl = sel('data-dai-eta');
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (barEl) barEl.style.width = `${pct}%`;
      if (labelEl) labelEl.textContent = itemStageLabel(item);
      if (etaEl) {
        const elapsed = now - (item.startedAt || now);
        etaEl.textContent = [etaText(pct, elapsed), `${formatSeconds(elapsed / 1000)} elapsed`].filter(Boolean).join(' · ');
        etaEl.title = item.progressNote || '';
      }
    }

    // Overall: progress of the files in this batch, weighted by their length (a failed
    // file counts as finished - there is nothing more to wait for on it).
    const overallBar = $('dai-overall-progress-bar');
    const overallPct = $('dai-overall-percent');
    const overallEta = $('dai-overall-eta');
    let pct;
    let eta = '';
    const items = batchItems();
    if (state.isBatchRunning && items.length) {
      let sum = 0, weightSum = 0;
      for (const item of items) {
        const w = Number(item.duration) > 0 ? Number(item.duration) : 300;
        sum += w * (item.status === 'failed' ? 100 : computeItemProgress(item, now));
        weightSum += w;
      }
      pct = Math.min(99, Math.floor(sum / weightSum));
      const elapsed = now - state.batchStartedAt;
      eta = [etaText(pct, elapsed), `${formatSeconds(elapsed / 1000)} elapsed`].filter(Boolean).join(' · ');
    } else {
      const total = state.queue.length;
      pct = total === 0 ? 0 : Math.round(state.queue.filter(q => q.status === 'completed').length / total * 100);
      if (state.lastBatchMs) eta = `Finished in ${formatDurationShort(state.lastBatchMs)}`;
    }
    // Keep the key badge current while Google rate-limits keys mid-batch.
    if (state.isBatchRunning && now - keyStatusFetchedAt > 10000) refreshKeyStatuses();
    if (overallBar) overallBar.style.width = `${pct}%`;
    if (overallPct) overallPct.textContent = `${pct}%`;
    if (overallEta) overallEta.textContent = eta;
    try { window.electronAPI?.setTaskbarProgress?.(state.isBatchRunning ? pct / 100 : -1); } catch (e) {}
  }

  function renderQueueTable() {
    const list = $('dai-queue-list');
    const emptyState = $('dai-queue-empty');
    const countBadge = $('dai-queue-count-badge');
    const statsSummary = $('dai-queue-stats-summary');
    const btnStart = $('dai-btn-start-batch');

    if (!list) return;

    const total = state.queue.length;
    const completed = state.queue.filter(q => q.status === 'completed').length;
    const failed = state.queue.filter(q => q.status === 'failed').length;
    const processing = state.queue.filter(q => ['extracting', 'transcribing'].includes(q.status)).length;
    const pending = total - completed - failed - processing;

    if (countBadge) countBadge.textContent = `${total} File${total === 1 ? '' : 's'}`;
    if (statsSummary) {
      statsSummary.textContent = `${completed} Done · ${processing} Running · ${pending} Pending${failed > 0 ? ` · ${failed} Failed` : ''}`;
    }

    if (total === 0) {
      if (emptyState) emptyState.classList.remove('hidden');
      list.innerHTML = '';
      updateProgressDom();
      if (btnStart) {
        btnStart.disabled = true;
        btnStart.classList.add('opacity-50', 'cursor-not-allowed');
      }
      return;
    }

    if (emptyState) emptyState.classList.add('hidden');
    if (btnStart) {
      btnStart.disabled = false;
      btnStart.classList.remove('opacity-50', 'cursor-not-allowed');
    }

    // Row buttons use one delegated listener (no inline onclick attributes).
    if (!list.dataset.daiActionsBound) {
      list.dataset.daiActionsBound = '1';
      list.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-dai-action]');
        if (!btn || !list.contains(btn)) return;
        const id = btn.getAttribute('data-dai-item');
        const fn = {
          preview: 'previewItem',
          export: 'exportItemSrt',
          dubber: 'sendItemToDubber',
          retry: 'retryItem',
          remove: 'removeItem'
        }[btn.getAttribute('data-dai-action')];
        if (fn) window.daiStudio[fn](id);
      });
    }

    list.innerHTML = state.queue.map((item, idx) => {
      let statusBadge = '';
      if (item.status === 'completed') {
        statusBadge = `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 flex items-center gap-1">
          <i data-lucide="check-circle-2" class="w-3.5 h-3.5"></i> ${item.cuesCount} Lines
        </span>`;
      } else if (item.status === 'extracting') {
        statusBadge = `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/15 border border-amber-500/30 text-amber-400 flex items-center gap-1 min-w-0">
          <i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin shrink-0"></i> <span data-dai-label="${escapeHtml(item.id)}" class="truncate">${escapeHtml(itemStageLabel(item))}</span>
        </span>`;
      } else if (item.status === 'transcribing') {
        statusBadge = `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-indigo-500/15 border border-indigo-500/30 text-indigo-400 flex items-center gap-1 min-w-0">
          <i data-lucide="sparkles" class="w-3.5 h-3.5 animate-spin shrink-0"></i> <span data-dai-label="${escapeHtml(item.id)}" class="truncate">${escapeHtml(itemStageLabel(item))}</span>
        </span>`;
      } else if (item.status === 'failed') {
        statusBadge = `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/15 border border-rose-500/30 text-rose-400 flex items-center gap-1" title="${escapeHtml(item.error || 'Failed')}">
          <i data-lucide="alert-circle" class="w-3.5 h-3.5"></i> Error
        </span>`;
      } else {
        statusBadge = `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[var(--bg-hover)] border border-[var(--border-light)] text-[var(--text-muted)]">
          Queued
        </span>`;
      }

      const mediaIcon = item.isSubtitle ? 'captions' : (item.isAudio ? 'music' : 'film');
      const iconColor = item.isSubtitle ? 'text-indigo-400' : (item.isAudio ? 'text-pink-400' : 'text-sky-400');

      return `
        <tr class="border-b border-[var(--border-color)] hover:bg-[var(--bg-hover)]/30 transition-colors group">
          <td class="px-3 py-3 text-xs font-mono text-[var(--text-muted)] text-center">${idx + 1}</td>
          <td class="px-3 py-3">
            <div class="flex items-center gap-2.5 max-w-[360px]">
              <div class="w-7 h-7 rounded-lg bg-[var(--bg-base)] border border-[var(--border-light)] flex items-center justify-center shrink-0">
                <i data-lucide="${mediaIcon}" class="w-4 h-4 ${iconColor}"></i>
              </div>
              <div class="flex flex-col truncate">
                <span class="text-xs font-semibold text-[var(--text-primary)] truncate group-hover:text-white" title="${escapeHtml(item.fileName)}">
                  ${escapeHtml(item.fileName)}
                </span>
                <span class="text-[10px] text-[var(--text-muted)] font-mono truncate">
                  ${escapeHtml(item.filePath || 'Browser File')}
                </span>
              </div>
            </div>
          </td>
          <td class="px-3 py-3 text-xs font-mono text-[var(--text-secondary)] whitespace-nowrap">
            ${item.duration > 0 ? formatSeconds(item.duration) : '--:--'}
            ${item.size > 0 ? ` · ${formatBytes(item.size)}` : ''}
          </td>
          <td class="px-3 py-3">
            <div class="flex flex-col gap-1 min-w-[190px] max-w-[260px]">
              <div class="flex items-center justify-between gap-2 min-w-0">
                ${statusBadge}
                ${item.status === 'transcribing' || item.status === 'extracting' ? `<span data-dai-pct="${escapeHtml(item.id)}" class="text-[11px] font-mono text-indigo-300 font-bold shrink-0">${item.progress}%</span>`
                  : item.status === 'failed' && item.progress > 0 ? `<span class="text-[10px] font-mono text-rose-400 font-bold shrink-0">${item.progress}%</span>` : ''}
              </div>
              ${item.status === 'transcribing' || item.status === 'extracting' ? `
                <div class="w-full h-1.5 rounded-full bg-[var(--bg-base)] overflow-hidden">
                  <div data-dai-bar="${escapeHtml(item.id)}" class="h-full bg-gradient-to-r from-indigo-500 to-cyan-400 transition-all duration-700" style="width: ${item.progress}%"></div>
                </div>
                <span data-dai-eta="${escapeHtml(item.id)}" class="text-[10px] font-mono text-[var(--text-muted)] truncate"></span>
              ` : ''}
              ${item.status === 'completed' && item.elapsedMs ? `<span class="text-[10px] font-mono text-[var(--text-muted)]">Done in ${formatSeconds(item.elapsedMs / 1000)}</span>` : ''}
              ${item.status === 'failed' && item.error ? `<span class="text-[10px] text-rose-300 truncate" title="${escapeHtml(item.error)}">${escapeHtml(item.error)}</span>` : ''}
            </div>
          </td>
          <td class="px-3 py-3 text-right">
            <div class="flex items-center justify-end gap-1.5">
              ${item.status === 'completed' ? `
                <button data-dai-action="preview" data-dai-item="${escapeHtml(item.id)}"
                  title="Preview / Edit Subtitle Cues"
                  class="p-1.5 rounded-lg border border-[var(--border-light)] bg-[var(--bg-base)] hover:bg-indigo-500/20 hover:border-indigo-400 hover:text-indigo-300 text-[var(--text-secondary)] transition-all">
                  <i data-lucide="eye" class="w-3.5 h-3.5"></i>
                </button>
                <button data-dai-action="export" data-dai-item="${escapeHtml(item.id)}"
                  title="Download .SRT"
                  class="p-1.5 rounded-lg border border-[var(--border-light)] bg-[var(--bg-base)] hover:bg-emerald-500/20 hover:border-emerald-400 hover:text-emerald-300 text-[var(--text-secondary)] transition-all">
                  <i data-lucide="download" class="w-3.5 h-3.5"></i>
                </button>
                <button data-dai-action="dubber" data-dai-item="${escapeHtml(item.id)}"
                  title="Load into DR Dubber Tab"
                  class="p-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/25 text-amber-300 transition-all flex items-center gap-1 text-[11px] font-bold">
                  <i data-lucide="plus-circle" class="w-3.5 h-3.5"></i>
                  <span>Dubber Tab</span>
                </button>
              ` : ''}
              ${item.status === 'failed' ? `
                <button data-dai-action="retry" data-dai-item="${escapeHtml(item.id)}"
                  title="Retry"
                  class="p-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 transition-all">
                  <i data-lucide="rotate-ccw" class="w-3.5 h-3.5"></i>
                </button>
              ` : ''}
              <button data-dai-action="remove" data-dai-item="${escapeHtml(item.id)}"
                title="Remove from queue"
                class="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-rose-400 hover:bg-[var(--bg-hover)] transition-all">
                <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
    updateProgressDom();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // BATCH EXECUTION RUNNER
  // ──────────────────────────────────────────────────────────────────────────

  // Max files transcribed at the same time (also capped by the number of API keys).
  const BATCH_MAX_PARALLEL_FILES = 6;
  // Dub Whole Series (one key per tab): a part is often 7 tabs, and with a cap of 6 the 7th
  // started only when another finished - 5-6 minutes later on a busy day. Its window's
  // "Episodes at once" (1-10) and "Retry failed" (Off-5) change these for series runs.
  const SERIES_MAX_PARALLEL_FILES = 8;
  // Dub Whole Series with more ready keys than tabs: each tab borrows up to this many keys in all
  // (its own + spares) and its pieces are asked at the same time, one key each.
  const SERIES_MAX_LANES_PER_TAB = 4;
  const savedSeriesNumber = (key, lo, hi, dflt) => {
    let n = NaN;
    try { n = parseInt(localStorage.getItem(key), 10); } catch (e) { } // storage blocked: the default
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  // A small PC works on fewer tabs at once (Settings > Performance, js/pc-profile.js); the saved
  // "Episodes at once" still wins.
  const pcLimitOr = (name, dflt) => (typeof pcLimit === 'function' ? pcLimit(name, dflt) : dflt);
  const seriesParallelFiles = () => savedSeriesNumber('aiDubberSeriesParallel', 1, 20, pcLimitOr('transcribeTabs', SERIES_MAX_PARALLEL_FILES));
  const batchParallelFiles = () => pcLimitOr('batchTabs', BATCH_MAX_PARALLEL_FILES);

  // How usable a key is for `model`, from /api/gemini-key-status: 0 ready, 1 maybe (limits on
  // other models, or not known yet), 9 resting (refused by Google, or out for the day).
  function keyStatusRank(st, model) {
    if (!st) return 1;
    if (st.state === 'invalid' || st.state === 'daily') return 9;
    if ((st.models || []).some((m) => m.daily && m.model === model)) return 9;
    return st.state === 'ok' ? 0 : 1;
  }

  // A tab that failed for a passing reason is tried again right away, up to TAB_RETRIES more
  // times, instead of waiting for every other tab to finish first (Dub Whole Series' "again"
  // pass). Passing: Google busy or slow, a server hiccup (5xx), a per-minute rate limit. Not:
  // a bad key, the daily quota, blocked or too-large audio, no speech.
  const TAB_RETRIES = 2;
  const seriesTabRetries = () => savedSeriesNumber('aiDubberSeriesRetries', 0, 5, TAB_RETRIES);
  function isRetryableTabError(err) {
    if (!err || err.name === 'AbortError' || err.isDailyQuota || err.code === 'INVALID_API_KEY') return false;
    const status = Number(err.status);
    return status === 429 || status >= 500;
  }

  // onlyIds (Set of queue item ids) limits the batch to those items; the Start button
  // passes a click event, which means "everything pending".
  async function startBatch(onlyIds, { maxParallel = null, keyPerTab = false } = {}) {
    if (state.isBatchRunning) return;
    if (!(onlyIds instanceof Set)) onlyIds = null;

    await refreshRouterKeys(); // the Router's ready Gmails, as of now
    const apiKeys = getActiveApiKeys('transcribe');
    if (apiKeys.length === 0) {
      showToast('Please add at least one Gemini API Key in Settings ➔ API Keys, or sign in a Gmail in the Gemini Web Router.', 'error');
      document.getElementById('btn-open-settings')?.click();
      return;
    }

    const pendingItems = state.queue.filter(q => (q.status === 'pending' || q.status === 'failed') && (!onlyIds || onlyIds.has(q.id)));
    pendingItems.forEach((q) => { q.retries = 0; }); // TAB_RETRIES count per run
    if (pendingItems.length === 0) {
      showToast('No pending files to process in the queue.', 'info');
      return;
    }

    state.isBatchRunning = true;
    state.batchAbortController = new AbortController();
    state.batchItemIds = new Set(pendingItems.map(q => q.id));
    state.batchStartedAt = Date.now();
    state.lastBatchMs = 0;
    for (const item of pendingItems) item.progress = 0;
    clearInterval(state.progressTimer);
    state.progressTimer = setInterval(updateProgressDom, 1000);
    updateBatchControlsState();

    const genre = getDramaGenre(); // the app's saved genre (Dub Whole Series runs through here)
    const model = $('dai-model-select')?.value || getActiveModel();
    const customFolder = state.outputFolder || localStorage.getItem('aiDubberAutoSaveSrtCustomPath') || '';
    loadGlossaryFromStorage(); // pick up names saved elsewhere (All Tabs > Make names consistent)
    const glossaryDict = state.glossary.length > 0
      ? state.glossary.reduce((acc, cur) => {
          if (cur.original && cur.khmer) acc[cur.original.trim()] = cur.khmer.trim();
          return acc;
        }, {})
      : null;

    showToast(`🚀 Starting Batch Transcribe for ${pendingItems.length} file(s)...`, 'info');

    // Files run in parallel: one file only keeps one or two keys busy (an API Saver part is a
    // single Gemini request), so a one-at-a-time queue left most keys idle and a 2 hour movie
    // took hours. Each file starts on a different key so they don't all pile onto key #1; the
    // server's per-key cooldowns spread any rate limits across the rest.
    // keyPerTab: the keys that are ready come first, and only they get a tab of their own - a key
    // refused by Google or out for the day only made its tab borrow another tab's key.
    let ownKeyOrder = apiKeys;
    if (keyPerTab) {
      let statuses = [];
      try {
        const res = await fetch(`${getBackendBase()}/api/gemini-key-status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys: apiKeys })
        });
        statuses = (await res.json()).keys || [];
      } catch (e) { /* no statuses: the keys in their own order */ }
      const ready = apiKeys
        .map((k, i) => ({ k, r: isRouterKey(k) ? 0 : keyStatusRank(statuses[i], model) }))
        .filter((c) => c.r < 9)
        .sort((a, b) => a.r - b.r)
        .map((c) => c.k);
      if (ready.length) ownKeyOrder = ready;
    }
    const retryLimit = keyPerTab ? seriesTabRetries() : TAB_RETRIES; // a tab that failed for a passing reason
    const concurrency = Math.max(1, Math.min(maxParallel || (keyPerTab ? seriesParallelFiles() : batchParallelFiles()), ownKeyOrder.length, pendingItems.length));
    const keyStride = Math.max(1, Math.floor(apiKeys.length / concurrency));
    const batchAbort = state.batchAbortController;
    const todo = [...pendingItems];
    // keyPerTab: worker w owns key w; the other keys replace a key that runs out of its daily
    // quota. The key list is read live (keys added while the batch runs are used), and a
    // spare is chosen by what the server knows about it: never a rejected key or one already
    // out for today on this model, fully ready keys first.
    const ownedKeys = new Set(keyPerTab ? ownKeyOrder.slice(0, concurrency) : []);
    const outKeys = new Set(); // ran out of daily quota during this batch
    // keyPerTab with more ready keys than tabs (e.g. 20 keys, 5 tabs): the keys no tab owns sat
    // idle as backups while each tab sent its whole video (7 min) in one long request on one key.
    // Now worker w borrows every concurrency-th spare key (w, w+concurrency, ...) as extra lanes:
    // the server cuts the tab into ~2-minute pieces and asks them at the same time, one key
    // each. A spare that became some tab's own key, or ran out for today, is not borrowed.
    const spareKeys = keyPerTab ? ownKeyOrder.slice(concurrency).filter((k) => !String(k).startsWith('gweb:')) : [];
    const laneKeysOf = (w, ownKey) => (String(ownKey || '').startsWith('gweb:') ? [] : spareKeys
      .filter((k, i) => i % concurrency === w && k !== ownKey && !ownedKeys.has(k) && !outKeys.has(k))
      .slice(0, SERIES_MAX_LANES_PER_TAB - 1));
    const takeSpareKey = async () => {
      await refreshRouterKeys(); // a Gmail signed in or back from its credit refill counts
      const candidates = getActiveApiKeys('transcribe').filter((k) => !ownedKeys.has(k) && !outKeys.has(k));
      if (!candidates.length) return null;
      let statuses = [];
      try {
        const res = await fetch(`${getBackendBase()}/api/gemini-key-status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys: candidates })
        });
        statuses = (await res.json()).keys || [];
      } catch (e) { /* no statuses: take the first candidate */ }
      const best = candidates
        .map((k, i) => ({ k, r: isRouterKey(k) ? 0 : keyStatusRank(statuses[i], model) }))
        .filter((c) => c.r < 9)
        .sort((a, b) => a.r - b.r)[0];
      if (!best || ownedKeys.has(best.k)) return null; // another worker took it meanwhile
      ownedKeys.add(best.k);
      return best.k;
    };
    let activeWorkers = concurrency;
    let waitingWorkers = 0;
    let stopToastShown = false;

    // Every key out of its daily quota: the remaining files would all fail the same way, so they
    // stay queued (Start again once the quota resets or billing is on).
    let quotaOut = false;

    let inFlight = 0; // files being worked on - one can come back to `todo` (its key ran out)
    const worker = async (w) => {
      let ownKey = keyPerTab ? ownKeyOrder[w] : null;
      while (todo.length || (keyPerTab && inFlight)) {
        if (!state.isBatchRunning || state.batchAbortController?.signal.aborted || quotaOut) return;
        // keyPerTab worker whose key ran out with no spare: wait for one (a key added in
        // Settings counts) while other workers are still going. When every worker is stuck
        // or nothing is left to do, stop.
        if (keyPerTab && !ownKey) {
          waitingWorkers++;
          try {
            while (!ownKey) {
              if (!state.isBatchRunning || batchAbort.signal.aborted || quotaOut || waitingWorkers >= activeWorkers || (!todo.length && !inFlight)) return;
              await new Promise((r) => setTimeout(r, 5000));
              ownKey = await takeSpareKey();
            }
          } finally {
            waitingWorkers--;
          }
          console.warn(`[DAI Batch] Worker ${w + 1} continues with key …${ownKey.slice(-4)}.`);
          continue;
        }
        if (!todo.length) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        const item = todo.shift();
        inFlight++;
        const liveKeys = getActiveApiKeys('transcribe'); // keys added while the batch runs are backups too
        const offset = (pendingItems.indexOf(item) * keyStride) % Math.max(1, liveKeys.length);
        const laneKeys = keyPerTab && ownKey ? laneKeysOf(w, ownKey) : [];
        state.runningItemIds.add(item.id);
        if (item.autoApplyToTab) window.dubberBridge?.setTabWorking(item.targetTab, true);
        try {
          await processSingleBatchItem(item, {
            // keyPerTab: own key first, the others only as backups (one request at a time), so a
            // rate-limited key passes the next chunk to an idle key instead of waiting. When there
            // are fewer tabs than Gmails (e.g. 1-2 tabs and 5 Gmails), spare Gmails share the tab's lanes.
            // Borrowed spare API keys come right after the own key: the server's lane n starts on key n.
            apiKeys: ownKey ? [ownKey, ...laneKeys, ...liveKeys.filter((k) => k !== ownKey && !laneKeys.includes(k))] : [...liveKeys.slice(offset), ...liveKeys.slice(0, offset)],
            maxLanes: keyPerTab ? (String(ownKey || '').startsWith('gweb:') ? Math.max(1, Math.floor(ownKeyOrder.filter((k) => String(k).startsWith('gweb:')).length / concurrency)) : 1 + laneKeys.length) : null,
            spread: laneKeys.length > 0,
            stayOnModel: keyPerTab,
            forSeries: keyPerTab,
            model,
            genre,
            glossaryDict,
            customFolder,
            signal: state.batchAbortController.signal
          });
        } catch (err) {
          if (err.name === 'AbortError') {
            if (!stopToastShown) showToast('Batch transcription stopped.', 'warning');
            stopToastShown = true;
            return;
          }
          if (err.isDailyQuota && ownKey) {
            // This key is out for today: the file goes back in line for a key that still has
            // quota, and this worker carries on with a spare key (or stops).
            Object.assign(item, { status: 'pending', error: null, progress: 0 });
            todo.unshift(item);
            const lostKey = ownKey;
            outKeys.add(lostKey);
            ownedKeys.delete(lostKey);
            ownKey = await takeSpareKey();
            console.warn(`[DAI Batch] Key …${lostKey.slice(-4)} is out of daily quota${ownKey ? ` - using spare key …${ownKey.slice(-4)}` : ' - waiting for a free key'}.`);
            renderQueueTable();
            continue; // no spare: the top of the loop waits for one
          }
          if (isRetryableTabError(err) && (item.retries || 0) < retryLimit && !quotaOut) {
            item.retries = (item.retries || 0) + 1;
            console.warn(`[DAI Batch] ${item.fileName} failed (${err.message}) - trying again now (${item.retries}/${retryLimit})`);
            Object.assign(item, { status: 'pending', error: null, progress: 0 });
            todo.unshift(item); // this worker takes it again next
            renderQueueTable();
            continue;
          }
          item.status = 'failed';
          item.error = err.message || 'Processing failed';
          item.errorCode = err.code || null; // INVALID_API_KEY: Google refused every key tried
          console.error(`[DAI Batch] Error processing ${item.fileName}:`, err);
          if (err.isDailyQuota && !quotaOut) {
            quotaOut = true;
            showToast(`⛔ ${item.error} The remaining files stay in the queue.`, 'error');
            refreshKeyStatuses();
          }
          renderQueueTable();
        } finally {
          inFlight--;
          state.runningItemIds.delete(item.id);
          if (item.autoApplyToTab) window.dubberBridge?.setTabWorking(item.targetTab, false);
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, (_, w) => worker(w).finally(() => { activeWorkers--; })));
    // keyPerTab: every key ran out of its daily quota with files left.
    if (keyPerTab && todo.length && !batchAbort.signal.aborted) {
      quotaOut = true;
      todo.forEach((item) => Object.assign(item, { status: 'failed', error: 'Every API key is out of its daily Gemini quota.' }));
      showToast(`⛔ Every API key is out of its daily quota. ${todo.length} file(s) stay in the queue.`, 'error');
      refreshKeyStatuses();
    }

    // Stopped (and maybe already restarted): stopBatch() has cleaned up, leave the new run alone.
    // A transcript that never reached its tab (tab closed) doesn't count as done.
    const reachedTab = (q) => q.status === 'completed' && (!q.autoApplyToTab || q.appliedToTab);
    const batchSummary = () => ({
      completed: pendingItems.filter(reachedTab).length,
      failed: pendingItems.filter(q => q.status === 'failed' || (q.status === 'completed' && !reachedTab(q))).length,
      partial: pendingItems.filter(q => reachedTab(q) && q.repairIncomplete).length,
      fallbackTabs: pendingItems.filter(q => reachedTab(q) && q.fallbackModels?.length).map(q => ({ tab: q.targetTab, models: q.fallbackModels })),
      total: pendingItems.length,
      quotaOut,
      // Google's own words for a refused key (dead, deleted or restricted): trying again can't
      // fix it, a new key in Settings can.
      keyRefused: pendingItems.find(q => q.status === 'failed' && q.errorCode === 'INVALID_API_KEY')?.error || null,
      stopped: batchAbort.signal.aborted
    });
    if (state.batchAbortController !== batchAbort || batchAbort.signal.aborted) return batchSummary();

    clearInterval(state.progressTimer);
    state.progressTimer = null;
    state.lastBatchMs = quotaOut ? 0 : Date.now() - state.batchStartedAt;
    state.isBatchRunning = false;
    updateBatchControlsState();
    renderQueueTable();

    const successCount = state.queue.filter(q => q.status === 'completed').length;
    const failedItems = pendingItems.filter(q => q.status === 'failed'); // this run's files only
    if (quotaOut) {
      showToast(`Batch paused: daily Gemini quota used up. ${successCount}/${state.queue.length} completed - press Start again after the reset to continue.`, 'warning');
    } else if (failedItems.length === pendingItems.length && failedItems.length) {
      showToast(`Batch failed: 0/${pendingItems.length} completed. ${failedItems[0].error || ''}`.trim(), 'error');
    } else {
      showToast(`🎉 Batch processing finished! ${successCount}/${state.queue.length} completed.`, 'success');
    }
    return batchSummary();
  }

  function stopBatch() {
    if (state.batchAbortController) {
      state.batchAbortController.abort();
    }
    // Aborting the fetch doesn't stop the server's Gemini calls - cancel those too, and mark
    // every interrupted file as failed so it can be retried.
    for (const current of state.queue.filter(q => state.runningItemIds.has(q.id))) {
      if (current.status === 'completed') continue;
      fetch(`${getBackendBase()}/api/cancel-transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: current.requestId })
      }).catch(() => {});
      current.status = 'failed';
      current.error = 'Stopped';
    }
    state.runningItemIds.clear();
    clearInterval(state.progressTimer);
    state.progressTimer = null;
    state.isBatchRunning = false;
    updateBatchControlsState();
    renderQueueTable();
    showToast('Batch transcription stopped by user.', 'warning');
  }

  function updateBatchControlsState() {
    const btnStart = $('dai-btn-start-batch');
    const btnStop = $('dai-btn-stop-batch');
    if (!btnStart || !btnStop) return;

    if (state.isBatchRunning) {
      btnStart.classList.add('hidden');
      btnStop.classList.remove('hidden');
    } else {
      btnStart.classList.remove('hidden');
      btnStop.classList.add('hidden');
    }
  }

  // The result kept by /api/batch-result/save for this file (unchanged since), or null.
  // Dub Whole Series: the next part's pieces, transcribed while the current part makes its voices
  // and blurs (Edge TTS and the CPU - the Gemini keys sit idle then). No tab and no queue row:
  // each finished result is only saved (batch-result), and the part's own Transcribe step picks it
  // up instead of asking Gemini again. Same keys as that step: one ready key per piece, spare keys
  // lent as extra lanes. Best-effort: a piece that fails, comes back incomplete (not saved) or
  // runs into the daily quota is simply left for that step. onProgress(finished, total).
  async function transcribeFilesEarly(filePaths, { signal = null, onProgress = null } = {}) {
    const files = (filePaths || []).filter(Boolean);
    const summary = { total: files.length, done: 0, failed: 0 };
    if (files.length) await refreshRouterKeys(); // the Router's ready Gmails get files too
    const apiKeys = getActiveApiKeys();
    if (!files.length || !apiKeys.length) return summary;
    const backendBase = getBackendBase();
    const genre = getDramaGenre();
    const model = $('dai-model-select')?.value || getActiveModel();
    const customFolder = state.outputFolder || localStorage.getItem('aiDubberAutoSaveSrtCustomPath') || '';
    loadGlossaryFromStorage(); // names the part before saved (Make names consistent)
    const glossaryDict = state.glossary.length > 0
      ? state.glossary.reduce((acc, cur) => {
          if (cur.original && cur.khmer) acc[cur.original.trim()] = cur.khmer.trim();
          return acc;
        }, {})
      : null;
    let statuses = [];
    try {
      const res = await fetch(`${backendBase}/api/gemini-key-status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: apiKeys }),
        signal
      });
      statuses = (await res.json()).keys || [];
    } catch (e) {
      if (e.name === 'AbortError') return summary;
    }
    const ready = apiKeys
      .map((k, i) => ({ k, r: isRouterKey(k) ? 0 : keyStatusRank(statuses[i], model) }))
      .filter((c) => c.r < 9)
      .sort((a, b) => a.r - b.r)
      .map((c) => c.k);
    if (!ready.length) return summary; // every key resting: the part's own step says why
    const concurrency = Math.max(1, Math.min(seriesParallelFiles(), ready.length, files.length));
    const spares = ready.slice(concurrency).filter((k) => !String(k).startsWith('gweb:'));
    const running = new Map(); // requestId -> true, to cancel on the server when stopped
    const cancelRunning = () => {
      for (const requestId of running.keys()) {
        fetch(`${backendBase}/api/cancel-transcribe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId })
        }).catch(() => {});
      }
    };
    if (signal) signal.addEventListener('abort', cancelRunning, { once: true });
    let next = 0;
    const worker = async (w) => {
      const ownKey = ready[w];
      const laneKeys = String(ownKey).startsWith('gweb:') ? []
        : spares.filter((k, i) => i % concurrency === w).slice(0, SERIES_MAX_LANES_PER_TAB - 1);
      while (next < files.length) {
        if (signal && signal.aborted) return;
        const filePath = files[next++];
        const fileName = String(filePath).split(/[\\/]/).pop();
        const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const item = {
          id: `early_${stamp}`, fileName, filePath, fileExt: (fileName.split('.').pop() || '').toLowerCase(),
          duration: 0, requestId: `dai_early_${stamp}`, partIndex: next, status: 'pending'
        };
        running.set(item.requestId, true);
        try {
          await processSingleBatchItem(item, {
            apiKeys: [ownKey, ...laneKeys, ...getActiveApiKeys('transcribe').filter((k) => k !== ownKey && !laneKeys.includes(k))],
            maxLanes: 1 + laneKeys.length,
            spread: laneKeys.length > 0,
            stayOnModel: true,
            forSeries: true,
            early: true,
            model, genre, glossaryDict, customFolder, signal
          });
          summary.done++;
        } catch (e) {
          if (e.name === 'AbortError' || (signal && signal.aborted)) return;
          summary.failed++;
          console.warn(`[Early transcribe] ${fileName}: ${e.message} - left for the part's own Transcribe step`);
          if (e.isDailyQuota || e.code === 'INVALID_API_KEY') return; // this worker's key is done for now
        } finally {
          running.delete(item.requestId);
        }
        if (onProgress) onProgress(summary.done + summary.failed, summary.total);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, (_, w) => worker(w)));
    if (signal) signal.removeEventListener('abort', cancelRunning);
    return summary;
  }

  // A result with holes: lines left without Khmer, a missed-dialogue check that failed or was
  // cut short, or a quota error. Never reused from disk - it is transcribed again.
  // Incomplete: holes, or pieces from a fallback model (they split lines differently). The app
  // never saves an incomplete result itself.
  function hasHoles(result) {
    const repair = (result && result.repair) || {};
    return repair.stillUntranslated > 0 || !!repair.translateError || !!repair.quotaError || !!repair.gapsFailed || !!repair.gapsSkippedForTime;
  }
  function isIncompleteResult(result) {
    return hasHoles(result) || ((result && result.fallbackModels) || []).length > 0;
  }

  // An early transcript (Dub Whole Series, the next part) from a fallback model is reused: Google
  // falls back when the asked model is busy, and asking again while it is busy falls back the same
  // way - on 2026-12-02 all 13 early tabs were thrown away for that and sent to Gemini again (about
  // an hour, twice the requests). The part's own Transcribe step keeps fallback results too; its
  // note names the tabs (item.fallbackModels), so they can be re-transcribed by hand.
  function isReusableSavedResult(result) {
    if (!result || !Array.isArray(result.data) || !result.data.length) return false;
    return result.early ? !hasHoles(result) : !isIncompleteResult(result);
  }

  async function loadSavedBatchResult(backendBase, filePath, signal) {
    try {
      const res = await fetch(`${backendBase}/api/batch-result/get`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceFilePath: filePath }),
        signal
      });
      const data = await res.json();
      // The server keeps an early transcript (Dub Whole Series, the next part) as it came, holes
      // and all: reusing one with holes would keep them for good, as the batch never asks again.
      return data.found && isReusableSavedResult(data.result)
        ? { success: true, ...data.result }
        : null;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      return null; // can't ask: transcribe as usual
    }
  }

  async function processSingleBatchItem(item, opts) {
    const { apiKeys, model, genre, glossaryDict, customFolder, signal, stayOnModel = false, maxLanes = null, forSeries = false, spread = false, early = false } = opts;
    const backendBase = getBackendBase();

    // Step 1: Extract Audio (if video or not already an mp3)
    Object.assign(item, {
      status: 'extracting', progress: 0, progressText: 'Extracting Audio...', progressNote: '',
      startedAt: Date.now(), extractStartedAt: Date.now(), transcribeStartedAt: 0, repairStartedAt: 0,
      chunkDone: 0, chunkTotal: 0, repairDone: 0, repairTotal: 0, elapsedMs: 0,
      apiSaver: localStorage.getItem('aiDubberApiSaver') !== 'false'
    });
    renderQueueTable();

    // Finished in an earlier run (before a restart, or a second Start Batch): use that result
    // instead of sending the part to Gemini again.
    let transcribeResult = item.filePath ? await loadSavedBatchResult(backendBase, item.filePath, signal) : null;
    item.reusedSaved = !!transcribeResult;
    if (item.reusedSaved) {
      console.log(`[DAI Batch] ${item.fileName}: using the result saved by an earlier run (no Gemini request)`);
    } else {
      let audioPath = null;
      let audioBase64 = null;

      if (item.filePath) {
        // Local path available on Electron
        const ext = (item.fileExt || '').toLowerCase();
        if (['mp3', 'wav', 'm4a'].includes(ext)) {
          audioPath = item.filePath;
        } else {
          const extractRes = await fetch(`${backendBase}/api/extract-audio`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              videoPath: item.filePath,
              videoName: item.fileName,
              partIndex: item.partIndex || 1,
              customFolder,
              sourceFilePath: item.filePath
            }),
            signal
          });
          const extractData = await extractRes.json();
          if (!extractData.success || !extractData.audioPath) {
            throw new Error(extractData.error || 'Failed to extract audio with FFmpeg');
          }
          audioPath = extractData.audioPath;
        }
      } else if (item.rawFile) {
        // Browser File object (upload via FormData)
        const formData = new FormData();
        formData.append('videoFile', item.rawFile);
        formData.append('videoName', item.fileName);
        formData.append('partIndex', '1');
        formData.append('customFolder', customFolder);

        const extractRes = await fetch(`${backendBase}/api/extract-audio`, {
          method: 'POST',
          body: formData,
          signal
        });
        const extractData = await extractRes.json();
        if (!extractData.success || !extractData.audioPath) {
          throw new Error(extractData.error || 'Failed to extract audio from uploaded file');
        }
        audioPath = extractData.audioPath;
      } else {
        throw new Error('No valid file source found for this queue item');
      }

      // Step 2: Gemini Transcribe & Translate
      item.status = 'transcribing';
      item.progress = 10;
      item.progressText = 'Transcribing with Gemini...';
      item.transcribeStartedAt = Date.now();
      renderQueueTable();

      // Start progress polling
      const pollInterval = window.backendJobs.pollEvery(1500, async (pollSignal) => {
        const pRes = await fetch(`${backendBase}/api/transcribe-progress?requestId=${encodeURIComponent(item.requestId)}`, { signal: pollSignal });
        const pData = await pRes.json();
        if (pData.success && pData.total > 0) {
          // Only store what the server said; updateProgressDom() turns it into % every second.
          item.chunkDone = pData.done;
          item.chunkTotal = pData.total;
          // After the last chunk the server double-checks gaps / fills missing Khmer, and says so in
          // `note` with "(x/y)" (also "Google is busy - retrying..." while waiting).
          item.progressNote = pData.note || '';
          if (pData.done >= pData.total && !item.repairStartedAt) item.repairStartedAt = Date.now();
          const m = item.repairStartedAt && /\((\d+)\/(\d+)\)/.exec(item.progressNote);
          item.repairDone = m ? +m[1] : 0;
          item.repairTotal = m ? +m[2] : 0;
        }
      });

      try {
        // A background job: 6 files transcribing at once must not hold every connection to the backend.
        const transcribeRes = await window.backendJobs.postJob(`${backendBase}/api/transcribe`, {
          body: JSON.stringify({
            audioPath,
            videoName: item.fileName,
            duration: item.duration || 60,
            genre,
            dramaRegister: genre,
            glossary: glossaryDict,
            apiKey: apiKeys[0],
            apiKeys,
            model,
            requestId: item.requestId,
            customFolder,
            sourceFilePath: item.filePath,
            apiSaver: localStorage.getItem('aiDubberApiSaver') !== 'false',
            review: localStorage.getItem('aiDubberReviewPass') !== 'false',
            stayOnModel,
            // Dub Whole Series matches the lines to the video and fits the voices afterwards.
            ...(forSeries ? { fitToTime: false } : {}),
            ...(maxLanes ? { maxLanes } : {}),
            ...(spread ? { spread: true } : {}),
            // Early transcribe (Dub Whole Series): the server keeps the result itself.
            ...(early ? { saveResult: true } : {})
          }),
          signal
        });

        transcribeResult = await transcribeRes.json();
        window.reportNameClashes?.(transcribeResult);
      } finally {
        clearInterval(pollInterval);
      }
    }

    if (!transcribeResult || !transcribeResult.success) {
      const err = new Error(transcribeResult?.message || transcribeResult?.error || 'Gemini transcription failed');
      err.isDailyQuota = !!transcribeResult?.isDailyQuota;
      err.status = transcribeResult?.status;
      err.code = transcribeResult?.error;
      throw err;
    }

    const rawCues = transcribeResult.data || transcribeResult.subtitles || transcribeResult.cues || [];
    if (!Array.isArray(rawCues) || rawCues.length === 0) {
      throw new Error('No spoken dialogue detected in audio.');
    }
    // Kept for a later run only when it is complete: a result with holes (lines left without
    // Khmer, a missed-dialogue check that failed, lines merged by a fallback model) is
    // transcribed again next time instead of being reused as it is.
    const incomplete = isIncompleteResult(transcribeResult);
    if (!item.reusedSaved && item.filePath && !incomplete && !early) { // early: the server saved it
      // Waited for (a local file, milliseconds): an early-transcribed piece must be on disk before
      // its part's Transcribe step looks for it.
      await fetch(`${backendBase}/api/batch-result/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceFilePath: item.filePath,
          result: { data: rawCues, repair: transcribeResult.repair || {}, fallbackModels: transcribeResult.fallbackModels || [] }
        })
      }).catch((e) => console.warn('[DAI Batch] Could not keep the result for a later run:', e));
    }

    // Standardize cues
    const standardized = rawCues.map((c, i) => ({
      id: i + 1,
      start: c.start || '00:00.00',
      end: c.end || '00:00.00',
      text: c.text || c.khmer || '',
      originalText: c.originalText || c.source || '',
      gender: c.gender || 'Female',
      emotion: c.emotion || 'Neutral'
    }));

    // The server's missed-dialogue / translation pass didn't finish: the tab may have holes
    // or lines without Khmer. Fix Missing fills them.
    const rep = transcribeResult.repair || {};
    item.repairIncomplete = !!(rep.gapsSkippedForTime || rep.gapsFailed || rep.quotaError || rep.stillUntranslated);

    item.fallbackModels = transcribeResult.fallbackModels || [];

    item.subtitles = standardized;
    item.cuesCount = standardized.length;
    item.srtText = cuesToSrt(standardized);
    item.status = 'completed';
    item.progress = 100;
    item.elapsedMs = Date.now() - item.startedAt;
    if (!item.reusedSaved) learnTranscribeRate(item); // a reused result says nothing about speed
    item.progressText = item.reusedSaved ? 'Completed (saved from an earlier run)' : 'Completed';

    // Auto-save SRT file
    try {
      await fetch(`${backendBase}/api/save-srt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: item.srtText,
          fileName: (item.fileName || '').replace(/\.[^/.]+$/, ''), // EP01.mp4 -> EP01.srt
          sourceFilePath: item.filePath,
          customFolder
        })
      });
    } catch (e) {
      console.warn('[DAI Studio] Auto-save SRT warning:', e);
    }

    // From "Transcribe All Tabs": the transcript goes straight back into its tab (in the
    // background - no tab switch), with original text / gender / emotion, like a normal Transcribe.
    if (item.autoApplyToTab && item.targetTab) {
      const bridge = window.dubberBridge;
      if (bridge && bridge.applyTranscriptToTab(item.targetTab, rawCues)) {
        item.appliedToTab = true;
      } else {
        showToast(`"${episodeName(item.fileName)}": its tab was closed - the SRT is saved, use "Open All as Dubber Tabs" to load it.`, 'warning');
      }
    }

    renderQueueTable();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // PREVIEW / SUBTITLE EDITOR DRAWER
  // ──────────────────────────────────────────────────────────────────────────

  function previewItem(itemId) {
    const item = state.queue.find(q => q.id === itemId);
    if (!item || !item.subtitles || item.subtitles.length === 0) {
      showToast('No subtitles available for this item.', 'warning');
      return;
    }

    state.selectedPreviewItem = item;
    const modal = $('dai-preview-modal');
    const titleEl = $('dai-preview-title');
    const tableBody = $('dai-preview-table-body');
    const countEl = $('dai-preview-lines-count');

    if (titleEl) titleEl.textContent = `Subtitle Preview: ${item.fileName}`;
    if (countEl) countEl.textContent = `${item.subtitles.length} Lines`;

    renderPreviewCuesTable();
    if (modal) {
      modal.classList.remove('hidden');
      modal.classList.add('flex');
    }
  }

  function closePreviewModal() {
    const modal = $('dai-preview-modal');
    if (modal) {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }
    state.selectedPreviewItem = null;
  }

  function renderPreviewCuesTable(filterKeyword = '') {
    const item = state.selectedPreviewItem;
    const tableBody = $('dai-preview-table-body');
    if (!item || !tableBody) return;

    const kw = filterKeyword.toLowerCase().trim();
    const cues = item.subtitles.filter(c => {
      if (!kw) return true;
      return (c.text || '').toLowerCase().includes(kw) ||
             (c.originalText || '').toLowerCase().includes(kw) ||
             (c.gender || '').toLowerCase().includes(kw);
    });

    tableBody.innerHTML = cues.map((cue, idx) => {
      const genderBg = cue.gender === 'Male' ? 'bg-sky-500/20 text-sky-300 border-sky-500/40' : 'bg-pink-500/20 text-pink-300 border-pink-500/40';
      return `
        <tr class="border-b border-[var(--border-color)] hover:bg-[var(--bg-hover)]/30 text-xs">
          <td class="px-2.5 py-2 font-mono text-[var(--text-muted)] text-center w-12">${idx + 1}</td>
          <td class="px-2.5 py-2 font-mono text-[var(--text-secondary)] whitespace-nowrap w-36">
            <div class="flex items-center gap-1 text-[11px]">
              <span>${escapeHtml(cue.start)}</span>
              <span class="text-[var(--text-muted)]">➔</span>
              <span>${escapeHtml(cue.end)}</span>
            </div>
          </td>
          <td class="px-2 py-2 w-24">
            <span class="px-2 py-0.5 rounded text-[10px] font-bold border ${genderBg}">
              ${escapeHtml(cue.gender || 'Female')}
            </span>
          </td>
          <td class="px-2.5 py-2 text-[var(--text-muted)] text-[11px] max-w-[200px] truncate" title="${escapeHtml(cue.originalText || '')}">
            ${escapeHtml(cue.originalText || '-')}
          </td>
          <td class="px-2.5 py-2">
            <input type="text"
              class="w-full h-7 px-2 rounded border border-[var(--border-light)] bg-[var(--bg-base)] text-xs text-[var(--text-primary)] focus:border-indigo-400 outline-none font-khmer"
              value="${escapeHtml(cue.text || '')}"
              data-cue-idx="${idx}" />
          </td>
        </tr>
      `;
    }).join('');

    tableBody.querySelectorAll('input[data-cue-idx]').forEach((input) => {
      const cue = cues[Number(input.getAttribute('data-cue-idx'))];
      if (!cue) return;
      input.addEventListener('change', (e) => window.daiStudio.updateCueText(cue.id, e.target.value));
    });
  }

  function updateCueText(cueId, newText) {
    if (!state.selectedPreviewItem) return;
    const cue = state.selectedPreviewItem.subtitles.find(c => c.id === cueId);
    if (cue) {
      cue.text = newText;
      state.selectedPreviewItem.srtText = cuesToSrt(state.selectedPreviewItem.subtitles);
    }
  }

  function savePreviewChanges() {
    if (!state.selectedPreviewItem) return;
    state.selectedPreviewItem.srtText = cuesToSrt(state.selectedPreviewItem.subtitles);
    
    // Save to disk if on Electron
    const backendBase = getBackendBase();
    fetch(`${backendBase}/api/save-srt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: state.selectedPreviewItem.srtText,
        fileName: (state.selectedPreviewItem.fileName || '').replace(/\.[^/.]+$/, ''),
        sourceFilePath: state.selectedPreviewItem.filePath,
        customFolder: state.outputFolder
      })
    }).then(() => {
      showToast('Subtitle edits saved successfully!', 'success');
      closePreviewModal();
      renderQueueTable();
    }).catch(e => {
      showToast('Edits updated in memory.', 'info');
      closePreviewModal();
      renderQueueTable();
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // EXPORT & DUBBER PRO INTEGRATION
  // ──────────────────────────────────────────────────────────────────────────

  function exportItemSrt(itemId) {
    const item = state.queue.find(q => q.id === itemId);
    if (!item || !item.srtText) {
      showToast('No SRT data available for this item.', 'warning');
      return;
    }
    const cleanName = (item.fileName || 'subtitles').replace(/\.[^/.]+$/, '');
    triggerDownload(item.srtText, `${cleanName}.srt`, 'text/plain;charset=utf-8');
    showToast(`Downloaded ${cleanName}.srt`, 'success');
  }

  async function exportAllSrts() {
    const completedItems = state.queue.filter(q => q.status === 'completed' && q.srtText);
    if (completedItems.length === 0) {
      showToast('No completed subtitle files to export.', 'info');
      return;
    }

    const backendBase = getBackendBase();
    const payload = {
      items: completedItems.map(item => ({
        fileName: (item.fileName || '').replace(/\.[^/.]+$/, ''),
        content: item.srtText,
        sourceFilePath: item.filePath
      })),
      customFolder: state.outputFolder
    };

    try {
      const res = await fetch(`${backendBase}/api/batch-save-srts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (data.success) {
        showToast(`Saved ${data.savedCount} SRT file(s) to transcribe output folder!`, 'success');
      } else {
        // Fallback: download one by one
        completedItems.forEach(item => exportItemSrt(item.id));
      }
    } catch (e) {
      completedItems.forEach(item => exportItemSrt(item.id));
    }
  }

  // "transcribe_<episode>_part01.mp3" -> "<episode>_part01": the name the user knows the episode by.
  const episodeName = (fileName) => String(fileName || 'video').replace(/\.[^/.]+$/, '').replace(/^transcribe_(\d+_)?/i, '');

  // Opens a finished item as a new Dubber tab with its subtitles. Returns the new tab's number, or 0.
  async function openItemAsTab(item) {
    const bridge = window.dubberBridge;
    const file = item.filePath
      ? { name: item.fileName, path: item.filePath, url: `${getBackendBase()}/api/audio?path=${encodeURIComponent(item.filePath)}` }
      : item.rawFile;
    if (!file) throw new Error('No source file for this item.');
    const idx = await bridge.openTabs([file]);
    if (idx < 0) return 0; // tab limit reached - openTabs already told the user
    if (episodeName(item.fileName) !== item.fileName.replace(/\.[^/.]+$/, '')) bridge.renameActiveTab(episodeName(item.fileName));
    bridge.applySrt(item.srtText, idx);
    return idx + 1;
  }

  // Suggested destination per item: the tab with the same file, else the best name/episode match
  // (each tab used once). 'new' when nothing matches well.
  function suggestTabs(items, tabs) {
    const bridge = window.dubberBridge;
    const pairs = [];
    items.forEach((item, ii) => tabs.forEach((tab, ti) => {
      const score = item.targetTab === tab.ref ? 2000
        : item.filePath && tab.path === item.filePath ? 1000
        : bridge.matchScore(item.fileName, tab.name);
      if (score >= 40) pairs.push({ ii, ti, score });
    }));
    pairs.sort((a, b) => b.score - a.score);
    const choice = items.map(() => 'new');
    const usedTabs = new Set();
    for (const { ii, ti } of pairs) {
      if (choice[ii] !== 'new' || usedTabs.has(ti)) continue;
      choice[ii] = ti;
      usedTabs.add(ti);
    }
    return choice;
  }

  // "Load into which tab?" - one row per item. Resolves to [tab index | 'new'] per item, or null on cancel.
  function chooseTargetTabs(items, tabs) {
    return new Promise((resolve) => {
      const suggested = suggestTabs(items, tabs);
      const overlay = document.createElement('div');
      overlay.className = 'fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 backdrop-blur-sm';
      const tabOption = (tab, ti, selected) => `<option value="${ti}" ${selected ? 'selected' : ''}>Tab ${tab.number}: ${escapeHtml(tab.name)}${tab.lines ? ` (${tab.lines} lines - replaced)` : ''}</option>`;
      overlay.innerHTML = `
        <div class="bg-[var(--bg-panel)] border border-indigo-500/40 rounded-2xl w-[680px] max-w-[94vw] max-h-[80vh] flex flex-col shadow-2xl text-[var(--text-primary)]">
          <div class="p-4 border-b border-[var(--border-color)]">
            <h3 class="text-sm font-bold text-white">Load into which Dubber tab?</h3>
            <p class="text-[11px] text-[var(--text-secondary)] mt-1">Matching tabs are picked for you. A tab that already has subtitles gets them replaced (Ctrl+Z undoes it).</p>
          </div>
          <div class="p-4 flex flex-col gap-2 overflow-y-auto custom-scrollbar">
            ${items.map((item, ii) => `
              <div class="flex items-center gap-3 text-xs">
                <span class="flex-1 min-w-0 truncate font-khmer" title="${escapeHtml(item.fileName)}">${escapeHtml(episodeName(item.fileName))}</span>
                <span class="text-[var(--text-muted)]">➔</span>
                <select data-target-row="${ii}" class="w-[300px] shrink-0 bg-[var(--bg-base)] border border-[var(--border-light)] rounded-lg px-2 py-1.5 outline-none focus:border-indigo-400 font-khmer">
                  <option value="new" ${suggested[ii] === 'new' ? 'selected' : ''}>➕ New tab</option>
                  ${tabs.map((tab, ti) => tabOption(tab, ti, suggested[ii] === ti)).join('')}
                </select>
              </div>`).join('')}
          </div>
          <div class="p-4 border-t border-[var(--border-color)] flex justify-end gap-2">
            <button data-act="cancel" class="px-4 py-2 rounded-lg text-xs font-semibold border border-[var(--border-light)] hover:bg-[var(--bg-hover)]">Cancel</button>
            <button data-act="ok" class="px-5 py-2 rounded-lg text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-500">Load</button>
          </div>
        </div>`;
      const finish = (value) => { overlay.remove(); resolve(value); };
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay || e.target.closest('[data-act="cancel"]')) return finish(null);
        if (!e.target.closest('[data-act="ok"]')) return;
        const picks = [...overlay.querySelectorAll('[data-target-row]')].map((sel) => (sel.value === 'new' ? 'new' : Number(sel.value)));
        const taken = picks.filter((p) => p !== 'new');
        if (new Set(taken).size !== taken.length) {
          showToast('Two files are going to the same tab - the second would replace the first. Pick another tab or "New tab".', 'warning');
          return;
        }
        finish(picks);
      });
      document.body.appendChild(overlay);
    });
  }

  // Sends finished items to Dubber tabs, asking which tab each goes to when tabs are open.
  async function loadItemsIntoDubber(items) {
    const bridge = window.dubberBridge;
    if (!bridge) {
      showToast('DR Dubber Pro projects engine not loaded.', 'error');
      return;
    }
    const tabs = bridge.tabList();
    const choice = tabs.length ? await chooseTargetTabs(items, tabs) : items.map(() => 'new');
    if (!choice) return;
    const done = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      try {
        if (choice[i] === 'new') {
          const number = await openItemAsTab(item);
          if (!number) break; // tab limit
          done.push(`${episodeName(item.fileName)} → Tab ${number} (new)`);
        } else {
          const tab = tabs[choice[i]];
          if (!bridge.applySrtToTab(tab.ref, item.srtText)) {
            showToast(`Tab "${tab.name}" was closed - "${episodeName(item.fileName)}" was not loaded.`, 'warning');
            continue;
          }
          done.push(`${episodeName(item.fileName)} → Tab ${tab.number}`);
        }
      } catch (e) {
        console.error('[DAI Studio] Send to Dubber error:', e);
        showToast(`Could not load "${item.fileName}": ${e.message}`, 'error');
        break;
      }
    }
    if (!done.length) return;
    closeDaiTranscribeModal();
    const list = done.length > 4 ? `${done.slice(0, 4).join(', ')} +${done.length - 4} more` : done.join(', ');
    showToast(`⚡ Loaded: ${list}`, done.length === items.length ? 'success' : 'warning');
  }

  function sendItemToDubber(itemId) {
    const item = state.queue.find(q => q.id === itemId);
    if (!item || !item.srtText) {
      showToast('No subtitles ready to send to Dubber.', 'warning');
      return;
    }
    return loadItemsIntoDubber([item]);
  }

  function sendAllToDubber() {
    const completedItems = state.queue.filter(q => q.status === 'completed' && q.srtText);
    if (completedItems.length === 0) {
      showToast('No completed items to load into Dubber.', 'info');
      return;
    }
    return loadItemsIntoDubber(completedItems);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // TAB 2: SRT / VTT SUBTITLE AI TRANSLATOR (LARGE FILE ENGINE)
  // ──────────────────────────────────────────────────────────────────────────

  // Single-file drop zone. Without a drop handler, Electron navigates the window to the file.
  function acceptFileDrop(zone, onFile) {
    zone.addEventListener('dragover', (e) => e.preventDefault());
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      const file = e.dataTransfer.files?.[0];
      if (file) onFile(file);
    });
  }

  function setupTranslatorEvents() {
    const dropzone = $('dai-trans-dropzone');
    const fileInput = $('dai-trans-file-input');

    if (dropzone && fileInput) {
      dropzone.onclick = () => fileInput.click();
      fileInput.onchange = async (e) => {
        const file = e.target.files?.[0];
        if (file) handleTranslatorFile(file);
      };
      acceptFileDrop(dropzone, handleTranslatorFile);
    }

    ['upload', 'raw', 'tabs'].forEach((mode) => {
      $(`dai-trans-mode-${mode}`)?.addEventListener('click', () => setTranslatorMode(mode));
    });
    $('dai-trans-tabs-reload')?.addEventListener('click', () => { if (!state.translator.isRunning) loadTabsIntoTranslator(); });

    $('dai-trans-btn-start')?.addEventListener('click', startSubtitleTranslation);
    $('dai-trans-btn-stop')?.addEventListener('click', stopSubtitleTranslation);
    $('dai-trans-btn-clear')?.addEventListener('click', clearSubtitleTranslator);
  }

  async function handleTranslatorFile(file) {
    state.translator.file = file;
    state.translator.fileName = file.name;
    const text = await file.text();
    state.translator.rawText = text;

    const label = $('dai-trans-file-label');
    if (label) label.textContent = `${file.name} (${formatBytes(file.size)})`;

    // Parse blocks
    const lines = text.split(/\r?\n/).filter(l => l.trim()).length;
    showToast(`Loaded ${file.name} (~${Math.round(lines / 3)} subtitle cues)`, 'info');
  }

  function setTranslatorMode(mode) {
    if (state.translator.isRunning) return;
    state.translator.mode = mode;
    const active = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-indigo-500/20 text-indigo-300 border border-indigo-500/40';
    const idle = 'px-3 py-1.5 rounded-lg text-xs font-semibold text-[var(--text-secondary)] hover:text-white border border-transparent';
    [['upload', 'dai-trans-upload-area'], ['raw', 'dai-trans-raw-area'], ['tabs', 'dai-trans-tabs-area']].forEach(([m, areaId]) => {
      const btn = $(`dai-trans-mode-${m}`);
      if (btn) btn.className = m === mode ? active : idle;
      const area = $(areaId);
      if (area) {
        area.classList.toggle('hidden', m !== mode);
        if (m === mode) area.classList.add('flex');
      }
    });
    const startLabel = $('dai-trans-btn-start')?.querySelector('span');
    if (startLabel) startLabel.textContent = mode === 'tabs' ? 'Translate All Tabs' : 'Translate Subtitle';
    if (mode === 'tabs') loadTabsIntoTranslator();
  }

  const buildGlossaryDict = () => {
    loadGlossaryFromStorage(); // pick up names saved elsewhere (All Tabs > Make names consistent)
    return state.glossary.length > 0
      ? state.glossary.reduce((acc, cur) => {
          if (cur.original && cur.khmer) acc[cur.original.trim()] = cur.khmer.trim();
          return acc;
        }, {})
      : null;
  };

  // ── All Project Tabs: re-translate every tab's original-language transcript ──
  const TAB_JOB_STATUS = {
    pending: ['Pending', 'text-[var(--text-muted)]'],
    running: ['Translating…', 'text-sky-400'],
    done: ['Done', 'text-emerald-400'],
    failed: ['Failed', 'text-rose-400'],
    skipped: ['Skipped', 'text-[var(--text-muted)]'],
  };

  // " · 84k tokens · 6 long lines fitted" for the done message (the server's token count and the
  // lines it re-worded to fit their time). Empty when there's nothing to say.
  function translateStatsNote(tokens, fitted) {
    const parts = [];
    if (tokens > 0) parts.push(`${tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : tokens} tokens`);
    if (fitted > 0) parts.push(`${fitted} long line(s) fitted to their time`);
    return parts.length ? ` · ${parts.join(' · ')}` : '';
  }

  function loadTabsIntoTranslator() {
    const bridge = window.dubberBridge;
    state.translator.tabJobs = (bridge ? bridge.tabTranscripts() : []).map((t) => ({
      ...t,
      status: t.lines.length ? 'pending' : 'skipped',
      note: t.lines.length ? `${t.lines.length} lines` : t.total ? 'no original-language text - Transcribe it first' : 'no subtitles yet',
    }));
    renderTabJobs();
  }

  function renderTabJobs() {
    const jobs = state.translator.tabJobs;
    const summary = $('dai-trans-tabs-summary');
    if (summary) {
      const ready = jobs.filter((j) => j.lines.length).length;
      summary.textContent = jobs.length ? `${ready} of ${jobs.length} tab(s) can be translated` : 'No project tabs open';
    }
    const list = $('dai-trans-tabs-list');
    if (!list) return;
    list.innerHTML = jobs.map((j, i) => {
      const [label, color] = TAB_JOB_STATUS[j.status];
      return `
        <div class="flex items-center gap-2 px-2.5 py-2 rounded-lg bg-[var(--bg-base)] border border-[var(--border-color)] text-[11px]">
          <span class="font-mono text-[var(--text-muted)] w-5 shrink-0">${i + 1}</span>
          <span class="flex-1 min-w-0 truncate font-semibold text-[var(--text-primary)] font-khmer" title="${escapeHtml(j.name)}">${escapeHtml(j.name)}</span>
          <span class="shrink min-w-0 truncate text-[var(--text-secondary)]" title="${escapeHtml(j.note)}">${escapeHtml(j.note)}</span>
          <span class="shrink-0 font-semibold ${color}">${label}</span>
        </div>`;
    }).join('');
  }

  async function translateAllTabs() {
    const bridge = window.dubberBridge;
    if (!bridge) {
      showToast('DR Dubber Pro projects engine not loaded.', 'error');
      return;
    }
    loadTabsIntoTranslator(); // pick up edits and tabs opened since the list was shown
    const jobs = state.translator.tabJobs.filter((j) => j.status === 'pending');
    if (jobs.length === 0) {
      showToast('No tab has an original-language transcript to translate. Transcribe the tabs first.', 'warning');
      return;
    }
    // No Gemini key but CodeCraft set up (Settings → API): the server translates with CodeCraft.
    const apiKeys = getActiveApiKeys('translate').length ? getActiveApiKeys('translate') : (window.textAi?.ready() ? [''] : []);
    if (apiKeys.length === 0) {
      showToast('Please add your Gemini API Key in Settings ➔ API Keys.', 'error');
      document.getElementById('btn-open-settings')?.click();
      return;
    }
    const genre = getDramaGenre();
    const model = $('dai-trans-model-select')?.value || getActiveModel();
    const glossaryDict = buildGlossaryDict();
    const stripHtml = $('dai-trans-chk-strip-html')?.checked;
    // One SRT block per line: no blank lines inside the text, and never empty, or the server's
    // positional results would shift.
    const cleanSource = (text) => {
      let t = stripHtml ? text.replace(/<[^>]+>/g, '') : text;
      t = t.replace(/\n\s*\n/g, '\n').trim();
      return t || text.trim() || '...';
    };

    state.translator.isRunning = true;
    state.translator.abortController = new AbortController();
    updateTranslatorButtons();
    const progressBox = $('dai-trans-progress-box');
    const progressBar = $('dai-trans-progress-bar');
    const progressLabel = $('dai-trans-progress-label');
    progressBox?.classList.remove('hidden');

    let doneTabs = 0, changedLines = 0, stoppedFor = null, usageTotal = 0, fittedLines = 0;
    const transConcurrency = Math.max(1, Math.min(3, jobs.length));
    let nextJobIdx = 0;
    const retryJobs = []; // tabs that failed for a passing reason: taken before new ones
    // Stop cancels every tab still translating on the server (see stopSubtitleTranslation).
    state.translator.batchRequestIds = new Set();
    const updateTransProgress = () => {
      if (progressLabel) progressLabel.textContent = `Translating: ${doneTabs}/${jobs.length} tabs completed…`;
      if (progressBar) progressBar.style.width = `${Math.round((doneTabs / jobs.length) * 100)}%`;
    };
    updateTransProgress();

    const transWorker = async (w) => {
      const ownKey = apiKeys[w % apiKeys.length];
      const workerKeys = [ownKey, ...apiKeys.filter((k) => k !== ownKey)];
      while (retryJobs.length || nextJobIdx < jobs.length) {
        if (!state.translator.isRunning || stoppedFor) break;
        const n = retryJobs.length ? retryJobs.shift() : nextJobIdx++;
        const job = jobs[n];
        if (bridge.isTabBusy(job.ref)) {
          job.status = 'skipped';
          job.note = 'busy (transcribing or voicing)';
          renderTabJobs();
          continue;
        }
        job.status = 'running';
        renderTabJobs();
        const requestId = `daitr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        state.translator.batchRequestIds.add(requestId);
        try {
          const srtText = job.lines
            // A known voice goes along as a [Male]/[Female] tag: the server keeps that gender.
            .map((l, i) => `${i + 1}\n${formatSrtTimestamp(l.textStart)} --> ${formatSrtTimestamp(l.textEnd)}\n${l.gender ? `[${l.gender}] ` : ''}${cleanSource(l.source)}`)
            .join('\n\n');
          const res = await fetch(`${getBackendBase()}/api/translate-srt`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ srtText, genre, dramaRegister: genre, glossary: glossaryDict, apiKey: workerKeys[0], apiKeys: workerKeys, model, requestId, sourceFilePath: job.sourceFilePath || null, review: localStorage.getItem('aiDubberReviewPass') !== 'false' }),
            signal: state.translator.abortController.signal
          });
          const data = await res.json();
          window.reportNameClashes?.(data);
          if (data.error === 'CANCELLED') throw Object.assign(new Error('stopped'), { name: 'AbortError' });
          if (!data.success || !Array.isArray(data.data)) {
            throw Object.assign(new Error(data.message || data.error || 'Translation failed'), { code: data.error, status: data.status });
          }
          if (data.notice) job.notice = data.notice;
          if (data.usage) usageTotal += (data.usage.input || 0) + (data.usage.output || 0) + (data.usage.thinking || 0);
          fittedLines += data.fitted || 0;
          const results = job.lines
            .map((l, i) => data.data[i] && { id: l.id, text: data.data[i].text, gender: data.data[i].gender, emotion: data.data[i].emotion })
            .filter(Boolean);
          const changed = bridge.applyTabTranslation(job.ref, results);
          if (changed < 0) {
            job.status = 'skipped';
            job.note = 'tab was closed';
          } else {
            job.status = 'done';
            job.note = `${results.length}/${job.lines.length} translated`;
            doneTabs++;
            changedLines += changed;
          }
          renderTranslatorResultsTable(job.lines.map((l, i) => ({ textStart: l.textStart, textEnd: l.textEnd, text: data.data[i]?.text || l.source })));
        } catch (err) {
          job.status = 'failed';
          if (err.name === 'AbortError' || !state.translator.isRunning) {
            job.note = 'stopped';
            renderTabJobs();
            break;
          }
          job.note = err.message;
          // Out of quota or bad keys: every remaining tab would fail the same way.
          if (/RATE_LIMIT|QUOTA|INVALID_API_KEY/i.test(`${err.code || ''} ${err.message}`)) {
            stoppedFor = err.message;
            renderTabJobs();
            break;
          }
          if (isRetryableTabError(err) && (job.retries || 0) < TAB_RETRIES) {
            job.retries = (job.retries || 0) + 1;
            job.status = 'pending';
            job.note = `trying again (${job.retries}/${TAB_RETRIES}): ${err.message}`;
            retryJobs.unshift(n);
            renderTabJobs();
            continue;
          }
        } finally {
          state.translator.batchRequestIds.delete(requestId);
        }
        updateTransProgress();
        renderTabJobs();
      }
    };
    await Promise.all(Array.from({ length: transConcurrency }, (_, w) => transWorker(w)));

    const stopped = !state.translator.isRunning;
    state.translator.isRunning = false;
    state.translator.requestId = null;
    updateTranslatorButtons();
    if (progressBar) progressBar.style.width = '100%';
    if (progressLabel) progressLabel.textContent = `${doneTabs}/${jobs.length} tab(s) translated`;
    if (stoppedFor) showToast(`Stopped: ${stoppedFor}. Finished tabs are kept - run again later for the rest.`, 'error');
    else if (stopped) showToast(`Translation stopped. ${doneTabs} tab(s) were translated.`, 'warning');
    else showToast(`✓ Translated ${doneTabs}/${jobs.length} tab(s), ${changedLines} line(s) changed${translateStatsNote(usageTotal, fittedLines)}. Generate the voices again for those tabs.`, doneTabs === jobs.length ? 'success' : 'warning');
    const notice = jobs.map((j) => j.notice).find(Boolean);
    if (notice) showToast(notice, 'warning'); // CodeCraft failed; the Gemini keys finished those tabs
  }

  // Toolbar "DAI Translate All": open the translator on the All Project Tabs queue.
  function openTabsTranslate() {
    openDaiTranscribeModal('translator');
    setTranslatorMode('tabs');
  }

  async function startSubtitleTranslation() {
    if (state.translator.mode === 'tabs') return translateAllTabs();
    let content = state.translator.rawText;
    const rawInput = $('dai-trans-raw-input');
    // In "Raw Subtitle Text" mode the textarea wins, so edits after a first run are used.
    const rawMode = !$('dai-trans-raw-area')?.classList.contains('hidden');
    if ((rawMode || !content) && rawInput && rawInput.value.trim()) {
      content = rawInput.value.trim();
      state.translator.rawText = content;
      state.translator.fileName = 'translated_subtitles.srt';
    }

    if (!content || !content.trim()) {
      showToast('Please upload an SRT/VTT file or paste subtitle text first.', 'warning');
      return;
    }

    const apiKeys = getActiveApiKeys().length ? getActiveApiKeys() : (window.textAi?.ready() ? [''] : []);
    if (apiKeys.length === 0) {
      showToast('Please add your Gemini API Key in Settings ➔ API Keys.', 'error');
      document.getElementById('btn-open-settings')?.click();
      return;
    }

    // Strip HTML Tags if checkbox checked
    const stripHtml = $('dai-trans-chk-strip-html')?.checked;
    if (stripHtml) {
      content = content.replace(/<[^>]+>/g, '');
    }

    const genre = getDramaGenre();
    const model = $('dai-trans-model-select')?.value || getActiveModel();
    const glossaryDict = buildGlossaryDict();

    state.translator.isRunning = true;
    state.translator.abortController = new AbortController();
    updateTranslatorButtons();

    const progressBox = $('dai-trans-progress-box');
    const progressBar = $('dai-trans-progress-bar');
    const progressLabel = $('dai-trans-progress-label');
    if (progressBox) progressBox.classList.remove('hidden');

    try {
      showToast(`Translating subtitle with ${window.textAi?.ready() ? window.textAi.label() : 'Gemini Large File Engine'}...`, 'info');
      const backendBase = getBackendBase();
      const res = await fetch(`${backendBase}/api/translate-srt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          srtText: content,
          genre,
          dramaRegister: genre,
          glossary: glossaryDict,
          apiKey: apiKeys[0],
          apiKeys,
          model,
          requestId: (state.translator.requestId = `daitr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`),
          review: localStorage.getItem('aiDubberReviewPass') !== 'false',
        }),
        signal: state.translator.abortController.signal
      });

      const data = await res.json();
      if (!data.success) {
        throw new Error(data.message || data.error || 'Subtitle translation failed');
      }
      if (data.notice) showToast(data.notice, 'warning'); // CodeCraft failed; the Gemini keys finished it

      // Format translated results
      if (window.dubberBridge) {
        const parsed = window.dubberBridge.parseSrt(content);
        if (Array.isArray(data.data)) {
          data.data.forEach((tr, idx) => {
            if (parsed[idx] && tr && tr.text) {
              parsed[idx].text = tr.text;
              if (tr.gender) parsed[idx].gender = tr.gender;
            }
          });
        }
        state.translator.translatedCues = parsed;
        renderTranslatorResultsTable(parsed);
      }

      const usageTokens = data.usage ? (data.usage.input || 0) + (data.usage.output || 0) + (data.usage.thinking || 0) : 0;
      showToast(`Subtitle translation completed${translateStatsNote(usageTokens, data.fitted || 0)}!`, 'success');
      if (progressLabel) progressLabel.textContent = 'Translation Complete';
    } catch (err) {
      if (progressLabel) progressLabel.textContent = err.name === 'AbortError' ? 'Translation stopped' : 'Translation failed';
      if (err.name === 'AbortError') {
        showToast('Translation stopped.', 'warning');
      } else {
        showToast(`Translation error: ${err.message}`, 'error');
      }
    } finally {
      state.translator.isRunning = false;
      updateTranslatorButtons();
      if (progressBar) progressBar.style.width = '100%';
    }
  }

  function stopSubtitleTranslation() {
    if (state.translator.abortController) {
      state.translator.abortController.abort();
    }
    // Aborting the fetch doesn't stop the server's Gemini calls.
    const requestIds = [state.translator.requestId, ...(state.translator.batchRequestIds || [])].filter(Boolean);
    for (const requestId of requestIds) {
      fetch(`${getBackendBase()}/api/cancel-transcribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId })
      }).catch(() => {});
    }
    state.translator.requestId = null;
    state.translator.batchRequestIds?.clear();
    state.translator.isRunning = false;
    updateTranslatorButtons();
  }

  function clearSubtitleTranslator() {
    state.translator.file = null;
    state.translator.rawText = '';
    state.translator.translatedCues = [];
    const label = $('dai-trans-file-label');
    if (label) label.textContent = 'Upload .srt or .vtt subtitle file (Recommended UTF-8)';
    const rawInput = $('dai-trans-raw-input');
    if (rawInput) rawInput.value = '';
    const resultsContainer = $('dai-trans-results-container');
    if (resultsContainer) resultsContainer.classList.add('hidden');
    const progressBox = $('dai-trans-progress-box');
    if (progressBox) progressBox.classList.add('hidden');
  }

  // "Clear All Data" (header) and Dub Whole Series' "Clear all old work": the work of the last
  // series is gone from this window too - the batch list, the translator (file and All Project
  // Tabs list) and the character names, which every transcription and translation is told to use,
  // so an old series' names no longer leak into the next one. Running jobs are stopped first.
  function clearAllWork() {
    if (state.isBatchRunning) stopBatch();
    if (state.translator.isRunning) stopSubtitleTranslation();
    state.queue = [];
    state.selectedPreviewItem = null;
    renderQueueTable();
    clearSubtitleTranslator();
    Object.assign(state.translator, { fileName: '', sourceCues: [], tabJobs: [], progress: { done: 0, total: 0 } });
    renderTabJobs();
    state.glossary = [];
    try {
      localStorage.removeItem('aiDubberGlossary');
      localStorage.removeItem('aiDubberDramaGlossary');
    } catch (e) { }
    renderGlossaryTable();
  }

  function updateTranslatorButtons() {
    const btnStart = $('dai-trans-btn-start');
    const btnStop = $('dai-trans-btn-stop');
    if (btnStart && btnStop) {
      if (state.translator.isRunning) {
        btnStart.classList.add('hidden');
        btnStop.classList.remove('hidden');
      } else {
        btnStart.classList.remove('hidden');
        btnStop.classList.add('hidden');
      }
    }
  }

  function renderTranslatorResultsTable(cues) {
    const container = $('dai-trans-results-container');
    const tableBody = $('dai-trans-results-body');
    const countBadge = $('dai-trans-results-count');

    if (!container || !tableBody) return;
    container.classList.remove('hidden');
    if (countBadge) countBadge.textContent = `${cues.length} line${cues.length === 1 ? '' : 's'}`;

    tableBody.innerHTML = cues.map((cue, idx) => {
      const startStr = formatSrtTimestamp(cue.textStart || cue.start || 0);
      const endStr = formatSrtTimestamp(cue.textEnd || cue.end || 0);
      return `
        <tr class="border-b border-[var(--border-color)] hover:bg-[var(--bg-hover)]/30 text-xs">
          <td class="px-2 py-2 font-mono text-[var(--text-muted)] text-center">${idx + 1}</td>
          <td class="px-2 py-2 font-mono text-[var(--text-secondary)] whitespace-nowrap text-[11px]">
            ${startStr} ➔ ${endStr}
          </td>
          <td class="px-2 py-2 font-khmer text-[var(--text-primary)]">
            ${escapeHtml(cue.text || '')}
          </td>
        </tr>
      `;
    }).join('');
  }

  // ──────────────────────────────────────────────────────────────────────────
  // GLOSSARY DICTIONARY MODAL
  // ──────────────────────────────────────────────────────────────────────────

  function openGlossaryModal() {
    loadGlossaryFromStorage();
    const modal = $('dai-glossary-modal');
    if (modal) {
      modal.classList.remove('hidden');
      modal.classList.add('flex');
      renderGlossaryTable();
    }
  }

  function closeGlossaryModal() {
    const modal = $('dai-glossary-modal');
    if (modal) {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }
  }

  function renderGlossaryTable() {
    const body = $('dai-glossary-table-body');
    if (!body) return;

    if (state.glossary.length === 0) {
      body.innerHTML = `<tr><td colspan="4" class="p-4 text-center text-xs text-[var(--text-muted)]">No glossary terms added yet. Add characters below!</td></tr>`;
      return;
    }

    body.innerHTML = state.glossary.map((item, idx) => `
      <tr class="border-b border-[var(--border-color)] text-xs">
        <td class="px-3 py-2 text-center text-[var(--text-muted)] font-mono">${idx + 1}</td>
        <td class="px-3 py-2 font-semibold text-[var(--text-primary)]">${escapeHtml(item.original)}</td>
        <td class="px-3 py-2 font-khmer text-indigo-300 font-bold">${escapeHtml(item.khmer)}</td>
        <td class="px-3 py-2 text-right">
          <button data-glossary-idx="${idx}" class="p-1 rounded text-rose-400 hover:bg-rose-500/10 transition-colors">
            <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
          </button>
        </td>
      </tr>
    `).join('');

    body.querySelectorAll('button[data-glossary-idx]').forEach((btn) => {
      const idx = Number(btn.getAttribute('data-glossary-idx'));
      btn.addEventListener('click', () => window.daiStudio.removeGlossaryItem(idx));
    });

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function addGlossaryItem() {
    const origInput = $('dai-glossary-orig-input');
    const khmerInput = $('dai-glossary-khmer-input');
    if (!origInput || !khmerInput) return;

    const original = origInput.value.trim();
    const khmer = khmerInput.value.trim();
    if (!original || !khmer) {
      showToast('Please enter both Original Name and Khmer Translation.', 'warning');
      return;
    }

    loadGlossaryFromStorage(); // don't overwrite names saved elsewhere since the modal opened
    // A name already in the glossary gets the new spelling: adding it again left the old entry
    // in place, and "Make names consistent" reads the first one, so the fix never stuck.
    const same = state.glossary.filter((g) => String(g?.original ?? g?.from ?? '').trim() === original);
    if (same.length) {
      same[0].original = original;
      same[0].khmer = khmer;
      delete same[0].from;
      delete same[0].to;
      state.glossary = state.glossary.filter((g) => !same.slice(1).includes(g));
      showToast(`Updated: ${original} = ${khmer}`, 'success');
    } else {
      state.glossary.push({ original, khmer });
    }
    saveGlossaryToStorage();
    renderGlossaryTable();

    origInput.value = '';
    khmerInput.value = '';
    origInput.focus();
  }

  function removeGlossaryItem(idx) {
    state.glossary.splice(idx, 1);
    saveGlossaryToStorage();
    renderGlossaryTable();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // API KEYS live in Settings → API (one key list for the whole app, with each key's
  // quota state - refreshKeyStatuses fills those rows). The key badge opens it.
  // ──────────────────────────────────────────────────────────────────────────

  function openApiKeySettings() {
    const settings = document.getElementById('modal-settings');
    // Opened over this studio (z 990): lift Settings above it until it closes. Its own pop-ups
    // (z 996+) stay above Settings.
    if (settings && !$('modal-dai-transcribe')?.classList.contains('hidden')) {
      settings.style.zIndex = '994';
      const obs = new MutationObserver(() => {
        if (!settings.classList.contains('hidden')) return;
        settings.style.zIndex = '';
        obs.disconnect();
        updateApiStatusDisplay();
      });
      obs.observe(settings, { attributes: true, attributeFilter: ['class'] });
    }
    document.getElementById('btn-open-settings')?.click();
    setTimeout(() => {
      document.querySelector('.settings-tab-btn[data-target="settings-api"]')?.click();
      refreshKeyStatuses();
    }, 150);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // EVENT LISTENERS & SETUP
  // ──────────────────────────────────────────────────────────────────────────

  function setupEventListeners() {
    // Top Tabs
    $('dai-tab-btn-batch')?.addEventListener('click', () => switchTab('batch'));
    $('dai-tab-btn-translator')?.addEventListener('click', () => switchTab('translator'));
    // Title suggestions live in one place: the Khmer Movie Title drawer (top bar), which also
    // reads the open project's story. This tab button just opens it.
    $('dai-tab-btn-titles')?.addEventListener('click', () => {
      closeDaiTranscribeModal();
      document.getElementById('btn-open-title-ai')?.click();
    });

    // Model Select Synchronization
    const onModelChange = (e) => {
      const val = e.target.value;
      if (!val) return;
      localStorage.setItem('aiDubberModel', val);
      ['dai-model-select', 'dai-trans-model-select'].forEach(id => {
        const el = $(id);
        if (el && el !== e.target) el.value = val;
      });
      const settingSelect = $('setting-ai-model');
      if (settingSelect) settingSelect.value = val;
      const settingLabel = $('gemini-model-label');
      if (settingLabel) {
        const opt = e.target.selectedOptions?.[0];
        if (opt) settingLabel.textContent = opt.textContent;
      }
    };
    $('dai-model-select')?.addEventListener('change', onModelChange);
    $('dai-trans-model-select')?.addEventListener('change', onModelChange);

    // Genre: both dropdowns change the app's one saved genre and follow it when it changes
    // anywhere else (studio genre button, Dub Whole Series).
    GENRE_SELECT_IDS.forEach(id => $(id)?.addEventListener('change', (e) => setSharedDramaGenre(e.target.value)));
    window.addEventListener('dr-drama-genre-change', syncGenreSelects);
    syncGenreSelects();

    // Modal Close
    $('dai-btn-close-modal')?.addEventListener('click', closeDaiTranscribeModal);

    // Queue Inputs
    $('dai-btn-add-tabs')?.addEventListener('click', addDubberTabsToQueue);
    $('dai-btn-add-files')?.addEventListener('click', async () => {
      try {
        if (window.electronAPI && typeof window.electronAPI.openMultiFile === 'function') {
          const res = await window.electronAPI.openMultiFile({
            title: 'Select Audio / Video Files for Batch Transcribe',
            filters: [
              { name: 'Supported Media & Subtitles', extensions: ['mp4', 'mkv', 'mov', 'avi', 'webm', 'ts', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'srt', 'vtt'] },
              { name: 'All Files', extensions: ['*'] }
            ]
          });
          if (res && !res.canceled && Array.isArray(res.files)) {
            addFilesToQueue(res.files);
          }
        } else {
          $('dai-hidden-file-input')?.click();
        }
      } catch (e) {
        $('dai-hidden-file-input')?.click();
      }
    });

    $('dai-hidden-file-input')?.addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      if (files.length > 0) addFilesToQueue(files);
      e.target.value = '';
    });

    // Add Entire Folder
    $('dai-btn-add-folder')?.addEventListener('click', async () => {
      try {
        if (window.electronAPI && typeof window.electronAPI.selectFolder === 'function') {
          const res = await window.electronAPI.selectFolder({ title: 'Select Folder with Episodes / Media' });
          if (res && !res.canceled && res.path) {
            showToast(`Scanning folder: ${res.path}...`, 'info');
            const scanRes = await fetch(`${getBackendBase()}/api/episodes/scan`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ folder: res.path })
            });
            const scanData = await scanRes.json();
            if (scanData.success && Array.isArray(scanData.files) && scanData.files.length > 0) {
              const usable = scanData.files.filter(f => !f.error).map(f => ({
                filePath: f.path,
                fileName: f.name,
                fileUrl: `${getBackendBase()}/api/audio?path=${encodeURIComponent(f.path)}`
              }));
              addFilesToQueue(usable);
            } else {
              showToast('No video/audio files found in this folder.', 'warning');
            }
          }
        }
      } catch (err) {
        showToast(`Could not scan folder: ${err.message}`, 'error');
      }
    });

    // Drag and Drop
    const dropzone = $('dai-queue-dropzone');
    if (dropzone) {
      dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('border-indigo-400', 'bg-indigo-500/10');
      });
      dropzone.addEventListener('dragleave', () => {
        dropzone.classList.remove('border-indigo-400', 'bg-indigo-500/10');
      });
      dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('border-indigo-400', 'bg-indigo-500/10');
        const files = Array.from(e.dataTransfer.files || []);
        if (files.length > 0) addFilesToQueue(files);
      });
    }

    // A drop that misses a drop zone would navigate the app away to the dropped file.
    const studioModal = $('modal-dai-transcribe');
    ['dragover', 'drop'].forEach(type => document.addEventListener(type, (e) => {
      if (studioModal && !studioModal.classList.contains('hidden')) e.preventDefault();
    }));

    // Output Folder Change
    $('dai-btn-change-output')?.addEventListener('click', async () => {
      try {
        if (window.electronAPI && typeof window.electronAPI.selectFolder === 'function') {
          const res = await window.electronAPI.selectFolder({
            title: 'Select Destination Folder for Transcribed SRTs & Audio',
            defaultPath: state.outputFolder || ''
          });
          if (res && !res.canceled && res.path) {
            state.outputFolder = res.path;
            localStorage.setItem('aiDubberAutoSaveSrtCustomPath', res.path);
            updateOutputFolderDisplay();
            showToast(`Output folder set to: ${res.path}`, 'success');
          }
        }
      } catch (e) {}
    });

    // Batch Action Buttons
    $('dai-btn-start-batch')?.addEventListener('click', startBatch);
    $('dai-btn-stop-batch')?.addEventListener('click', stopBatch);
    $('dai-btn-clear-queue')?.addEventListener('click', clearQueue);
    $('dai-btn-export-all')?.addEventListener('click', exportAllSrts);
    $('dai-btn-send-all-dubber')?.addEventListener('click', sendAllToDubber);

    // Glossary Modal Buttons
    $('dai-btn-open-glossary')?.addEventListener('click', openGlossaryModal);
    $('dai-btn-close-glossary')?.addEventListener('click', closeGlossaryModal);
    $('dai-btn-add-glossary-item')?.addEventListener('click', addGlossaryItem);


    // Preview Modal Buttons
    $('dai-btn-close-preview')?.addEventListener('click', closePreviewModal);
    $('dai-btn-save-preview-changes')?.addEventListener('click', savePreviewChanges);
    $('dai-preview-search-input')?.addEventListener('input', (e) => {
      renderPreviewCuesTable(e.target.value);
    });

    // Setup Tab 2 & Tab 3
    setupTranslatorEvents();
  }

  // Expose global controller
  window.daiStudio = {
    open: openDaiTranscribeModal,
    close: closeDaiTranscribeModal,
    switchTab,
    previewItem,
    closePreviewModal,
    removeItem: removeQueueItem,
    translateAllTabs: openTabsTranslate,
    transcribeAllTabs,
    transcribeFilesEarly,
    // The lines kept for a file (transcribed early, or by an earlier run), or null.
    savedTranscript: async (filePath) => (await loadSavedBatchResult(getBackendBase(), filePath))?.data || null,
    stopBatch,
    isBatchRunning: () => state.isBatchRunning,
    retryItem: (id) => {
      const item = state.queue.find(q => q.id === id);
      if (item) {
        item.status = 'pending';
        item.error = null;
        renderQueueTable();
      }
    },
    exportItemSrt,
    sendItemToDubber,
    updateCueText,
    openGlossaryModal,
    closeGlossaryModal,
    // Called after another part of the app saved names to the shared glossary.
    reloadGlossary: () => {
      loadGlossaryFromStorage();
      if (!$('dai-glossary-modal')?.classList.contains('hidden')) renderGlossaryTable();
    },
    removeGlossaryItem,
    clearAllWork,
    // The key badge (index.html calls it by this name) - opens Settings → API.
    openApiKeyModal: openApiKeySettings,
    // Settings → API's key list asks for each key's quota state.
    refreshKeyStatuses,
    checkKeyLimits,
    updateApiStatusDisplay
  };

  // Auto-init once DOM ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDaiTranscribeStudio);
  } else {
    initDaiTranscribeStudio();
  }
})();
