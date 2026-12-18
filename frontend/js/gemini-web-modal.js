// Gemini Web Router page: add spare Gmail accounts (signed in once in a hidden Chrome), see each
// one's state and credits, switch the router on for transcribe / translate. Backend:
// backend/routes/gemini-web.js, backend/lib/gemini-web-router.js.
//
// Drawn with the app's theme variables (--bg-panel, --text-bright, --border-light, --accent-primary…)
// in its own small stylesheet (#gw-style), so it reads in the light theme and every preset. It
// used to hard-code white and grey text on Tailwind dark colours, while shell.css gives every
// "*-modal" window the theme's panel: in the light theme the Gmails and the title were white on white.
(function () {
  'use strict';

  // The page is served by the backend itself (main.js loads APP_ORIGIN), so its own origin is the API.
  const API = (/^https?:$/.test(location.protocol) ? location.origin : 'http://localhost:3001') + '/api/gemini-web';
  let el = null;
  let timer = null;
  let data = null;
  let busy = false;
  const codeDrafts = {};
  let proxyEdit = null; // account id whose proxy is being changed
  let signOpen = null; // account id whose "Sign in again" box is open under its line
  // id -> { pass, addr }: what was typed / picked in that box. The password stays in this window's
  // memory only (for "Try again" after a failed sign-in) and is dropped once the Gmail is ready.
  const signDrafts = {};
  let menuOpen = null; // account id whose "⋯" menu is open
  let addOpen = null; // Add Gmail form shown (null: open while there is no Gmail yet)
  let settingsOpen = false;
  let renderLater = false; // a redraw skipped while a dropdown was in use

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Same look as Settings: a grey page, white cards, green for what is on.
  const STYLE = `
#gemini-web-modal{--gw-ok:#16a34a;--gw-warn:#d97706;--gw-bad:#e11d48;--gw-busy:#7c3aed;--gw-info:#0284c7;--gw-page:var(--bg-base);--gw-card:color-mix(in srgb,var(--bg-panel) 94%,#fff);--gw-line:color-mix(in srgb,var(--border-color) 80%,transparent)}
:root.light-theme #gemini-web-modal{--gw-page:color-mix(in srgb,var(--bg-base) 55%,#e6e9ef);--gw-card:#fff}
:root:not(.light-theme) #gemini-web-modal{--gw-ok:#22c55e;--gw-warn:#f59e0b;--gw-bad:#fb7185;--gw-busy:#a78bfa;--gw-info:#38bdf8}
#gemini-web-modal svg{width:16px;height:16px;flex-shrink:0}
#gemini-web-modal .gw-panel{width:min(900px,94vw);max-height:92vh;display:flex;flex-direction:column;border:1px solid var(--gw-line);border-radius:20px;background:var(--gw-page);box-shadow:var(--float-shadow);color:var(--text-primary);font-family:var(--font-sans);overflow:hidden}
#gemini-web-modal .gw-head{display:flex;align-items:center;gap:14px;padding:18px 22px;border-bottom:1px solid var(--gw-line);background:var(--gw-card)}
#gemini-web-modal .gw-logo{display:grid;place-items:center;width:42px;height:42px;border-radius:12px;color:#fff;background:linear-gradient(135deg,#38bdf8,#6366f1);box-shadow:0 4px 12px -4px rgb(56 189 248 / .6)}
#gemini-web-modal .gw-logo svg{width:22px;height:22px}
#gemini-web-modal .gw-title{font-size:17px;font-weight:700;color:var(--text-bright);line-height:1.2}
#gemini-web-modal .gw-sub{font-size:12.5px;color:var(--text-secondary);margin-top:3px}
#gemini-web-modal .gw-x{display:grid;place-items:center;width:34px;height:34px;border-radius:10px;color:var(--text-secondary)}
#gemini-web-modal .gw-x:hover{background:var(--gw-page);color:var(--text-bright)}
#gemini-web-modal .gw-body{padding:20px 22px 22px;overflow:auto}
#gemini-web-modal .gw-card{margin-bottom:16px;padding:18px 20px;border:1px solid var(--gw-line);border-radius:16px;background:var(--gw-card);box-shadow:0 1px 3px rgb(0 0 0 / .05)}
#gemini-web-modal .gw-card.flush{padding-bottom:6px}
#gemini-web-modal .gw-h{display:flex;align-items:center;gap:10px;width:100%;margin-bottom:14px;font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--text-secondary);text-align:left}
#gemini-web-modal .gw-h > svg{width:17px;height:17px;color:#6366f1}
#gemini-web-modal .gw-h .gw-sp{flex:1}
#gemini-web-modal .gw-h .gw-btn{text-transform:none;letter-spacing:0}
#gemini-web-modal .gw-count{min-width:22px;padding:1px 7px;border-radius:999px;font-size:11.5px;letter-spacing:0;text-align:center;color:var(--text-secondary);background:var(--gw-page)}
#gemini-web-modal .gw-hint{font-size:12.5px;color:var(--text-secondary);margin-top:8px;line-height:1.5}
#gemini-web-modal .gw-muted{color:var(--text-muted)}
#gemini-web-modal .gw-pill{display:inline-flex;align-items:center;gap:7px;padding:5px 12px;border-radius:999px;font-size:12.5px;font-weight:600;border:1px solid var(--gw-line);color:var(--text-secondary);background:var(--gw-page);white-space:nowrap}
#gemini-web-modal .gw-pill::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--text-muted)}
#gemini-web-modal .gw-pill.on{color:var(--gw-ok);border-color:color-mix(in srgb,var(--gw-ok) 35%,transparent);background:color-mix(in srgb,var(--gw-ok) 9%,transparent)}
#gemini-web-modal .gw-pill.on::before{background:var(--gw-ok)}
#gemini-web-modal .gw-modes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
#gemini-web-modal .gw-mode{display:flex;gap:12px;align-items:flex-start;padding:13px 14px;border:1px solid var(--gw-line);border-radius:12px;background:var(--gw-page);text-align:left;transition:border-color .15s,background-color .15s}
#gemini-web-modal .gw-mode:hover{border-color:color-mix(in srgb,var(--gw-ok) 45%,var(--gw-line))}
#gemini-web-modal .gw-mode i{flex-shrink:0;width:18px;height:18px;margin-top:1px;border-radius:50%;border:2px solid color-mix(in srgb,var(--text-muted) 60%,transparent);background:var(--gw-card)}
#gemini-web-modal .gw-mode b{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600;color:var(--text-bright)}
#gemini-web-modal .gw-mode small{display:block;margin-top:4px;font-size:12.5px;line-height:1.5;color:var(--text-secondary)}
#gemini-web-modal .gw-mode em{font-style:normal;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:600;color:var(--gw-ok);border:1px solid color-mix(in srgb,var(--gw-ok) 35%,transparent);background:color-mix(in srgb,var(--gw-ok) 9%,transparent)}
#gemini-web-modal .gw-mode.sel{border-color:var(--gw-ok);box-shadow:inset 0 0 0 1px var(--gw-ok);background:color-mix(in srgb,var(--gw-ok) 6%,var(--gw-card))}
#gemini-web-modal .gw-mode.sel i{border:5px solid var(--gw-ok)}
#gemini-web-modal .gw-tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
#gemini-web-modal .gw-tile{border-radius:12px;padding:12px 14px;background:var(--gw-page)}
#gemini-web-modal .gw-tile b{display:block;font-size:22px;font-weight:700;color:var(--text-bright);line-height:1.2}
#gemini-web-modal .gw-tile span{font-size:12px;color:var(--text-secondary)}
#gemini-web-modal .gw-alert{display:flex;align-items:center;gap:10px;margin-bottom:16px;padding:11px 14px;border-radius:12px;font-size:13px;border:1px solid;line-height:1.45}
#gemini-web-modal .gw-alert .gw-sp{flex:1}
#gemini-web-modal .gw-alert.warn{color:var(--text-primary);border-color:color-mix(in srgb,var(--gw-warn) 40%,transparent);background:color-mix(in srgb,var(--gw-warn) 9%,var(--gw-card))}
#gemini-web-modal .gw-alert.bad{color:var(--text-primary);border-color:color-mix(in srgb,var(--gw-bad) 40%,transparent);background:color-mix(in srgb,var(--gw-bad) 8%,var(--gw-card))}
#gemini-web-modal .gw-alert.info{color:var(--text-primary);border-color:color-mix(in srgb,var(--gw-info) 35%,transparent);background:color-mix(in srgb,var(--gw-info) 8%,var(--gw-card))}
#gemini-web-modal .gw-alert.ok{color:var(--text-primary);border-color:color-mix(in srgb,var(--gw-ok) 35%,transparent);background:color-mix(in srgb,var(--gw-ok) 8%,var(--gw-card))}
#gemini-web-modal .gw-list{overflow:visible}
#gemini-web-modal .gw-row{position:relative;display:grid;grid-template-columns:36px minmax(0,1fr) 170px 152px;align-items:center;gap:14px;padding:13px 0}
#gemini-web-modal .gw-row + .gw-row,#gemini-web-modal .gw-row + .gw-extra,#gemini-web-modal .gw-extra + .gw-row{border-top:1px solid var(--gw-line)}
#gemini-web-modal .gw-row.off{opacity:.5}
#gemini-web-modal .gw-ava{--c:var(--text-muted);position:relative;display:grid;place-items:center;width:36px;height:36px;border-radius:50%;font-size:14px;font-weight:700;text-transform:uppercase;color:var(--c);background:color-mix(in srgb,var(--c) 14%,transparent)}
#gemini-web-modal .gw-ava::after{content:"";position:absolute;right:-1px;bottom:-1px;width:11px;height:11px;border-radius:50%;border:2px solid var(--gw-card);background:var(--c)}
#gemini-web-modal .gw-ava.ready{--c:var(--gw-ok)}#gemini-web-modal .gw-ava.busy{--c:var(--gw-busy)}#gemini-web-modal .gw-ava.limited{--c:var(--gw-warn)}
#gemini-web-modal .gw-ava.signed_out,#gemini-web-modal .gw-ava.error{--c:var(--gw-bad)}#gemini-web-modal .gw-ava.starting{--c:var(--gw-info)}
#gemini-web-modal .gw-email{font-size:14px;font-weight:600;color:var(--text-bright);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#gemini-web-modal .gw-meta{font-size:12px;color:var(--text-muted);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#gemini-web-modal .gw-meta .st{font-weight:600}
#gemini-web-modal .gw-meta .st.ready{color:var(--gw-ok)}#gemini-web-modal .gw-meta .st.busy{color:var(--gw-busy)}#gemini-web-modal .gw-meta .st.limited{color:var(--gw-warn)}
#gemini-web-modal .gw-meta .st.signed_out,#gemini-web-modal .gw-meta .st.error{color:var(--gw-bad)}#gemini-web-modal .gw-meta .st.starting{color:var(--gw-info)}
#gemini-web-modal .gw-err{font-size:12px;color:var(--gw-bad);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#gemini-web-modal .gw-tag{display:inline-block;padding:0 7px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid var(--gw-line);color:var(--text-secondary);vertical-align:1px}
#gemini-web-modal .gw-tag.bad{color:var(--gw-bad);border-color:color-mix(in srgb,var(--gw-bad) 40%,transparent)}
#gemini-web-modal .gw-credit{font-size:12.5px;color:var(--text-primary)}
#gemini-web-modal .gw-bar{height:6px;border-radius:99px;background:var(--gw-page);margin:5px 0 3px;overflow:hidden}
#gemini-web-modal .gw-bar i{display:block;height:100%;border-radius:99px}
#gemini-web-modal .gw-credit small{font-size:11.5px;color:var(--text-muted)}
#gemini-web-modal .gw-actions{display:flex;align-items:center;gap:6px;justify-content:flex-end}
#gemini-web-modal .gw-btn{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 13px;border-radius:9px;font-size:12.5px;font-weight:600;border:1px solid var(--gw-line);color:var(--text-bright);background:var(--gw-page);white-space:nowrap;transition:border-color .15s,filter .15s}
#gemini-web-modal .gw-btn:hover{border-color:color-mix(in srgb,var(--text-muted) 55%,var(--gw-line))}
#gemini-web-modal .gw-btn.pri{box-shadow:0 1px 2px rgb(0 0 0 / .15)}
#gemini-web-modal .gw-btn:disabled{opacity:.5;cursor:default}
#gemini-web-modal .gw-btn.pri{color:var(--accent-ink,#fff);border-color:var(--accent-primary);background:var(--accent-primary)}
#gemini-web-modal .gw-btn.pri:hover{filter:brightness(1.06)}
#gemini-web-modal .gw-btn.icon{width:32px;padding:0;justify-content:center}
#gemini-web-modal .gw-menu{position:absolute;right:0;top:50px;z-index:5;min-width:200px;padding:6px;border:1px solid var(--gw-line);border-radius:12px;background:var(--gw-card);box-shadow:var(--float-shadow)}
#gemini-web-modal .gw-menu button{display:block;width:100%;text-align:left;padding:8px 10px;border-radius:8px;font-size:13px;color:var(--text-primary)}
#gemini-web-modal .gw-menu button:hover{background:var(--gw-page);color:var(--text-bright)}
#gemini-web-modal .gw-menu button.bad{color:var(--gw-bad)}
#gemini-web-modal .gw-menu hr{border:0;border-top:1px solid var(--gw-line);margin:5px 0}
#gemini-web-modal .gw-extra{padding:0 0 14px 50px}
#gemini-web-modal .gw-box{border:1px solid var(--gw-line);border-radius:12px;padding:14px 16px;background:var(--gw-page)}
#gemini-web-modal .gw-box.sign{border-color:color-mix(in srgb,var(--gw-info) 40%,transparent)}
#gemini-web-modal .gw-box.fail{border-color:color-mix(in srgb,var(--gw-bad) 40%,transparent)}
#gemini-web-modal .gw-input,#gemini-web-modal select.gw-input{height:40px;padding:0 12px;border-radius:10px;border:1px solid var(--gw-line);background:var(--gw-card);color:var(--text-bright);font-size:13.5px;min-width:0}
#gemini-web-modal .gw-input::placeholder{color:var(--text-muted)}
#gemini-web-modal .gw-form{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
#gemini-web-modal .gw-form .gw-input{flex:1 1 200px}
#gemini-web-modal .gw-form .gw-btn{height:40px}
#gemini-web-modal .gw-msg{font-size:13px}
#gemini-web-modal .gw-msg:not(:empty){margin-top:12px}
#gemini-web-modal .gw-msg.ok{color:var(--gw-ok)}#gemini-web-modal .gw-msg.warn{color:var(--gw-warn)}#gemini-web-modal .gw-msg.bad{color:var(--gw-bad)}#gemini-web-modal .gw-msg.info{color:var(--gw-info)}
#gemini-web-modal .gw-toggle{margin-bottom:0}
#gemini-web-modal .gw-toggle:hover{color:var(--text-bright)}
#gemini-web-modal .gw-toggle .gw-chev{transition:transform .2s;color:var(--text-muted)}
#gemini-web-modal .gw-toggle.open{margin-bottom:6px}
#gemini-web-modal .gw-toggle.open .gw-chev{transform:rotate(180deg)}
#gemini-web-modal .gw-toggle .gw-muted{font-weight:500;text-transform:none;letter-spacing:0}
#gemini-web-modal .gw-set{display:grid;grid-template-columns:120px minmax(0,1fr);gap:14px 16px;align-items:start;margin-top:10px}
#gemini-web-modal .gw-set > label{font-size:13px;font-weight:600;color:var(--text-bright);padding-top:10px}
#gemini-web-modal .gw-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text-primary);cursor:pointer;margin-top:10px}
#gemini-web-modal .gw-check input{width:16px;height:16px;accent-color:var(--gw-ok)}
#gemini-web-modal pre.gw-log{margin-top:10px;max-height:160px;overflow:auto;border:1px solid var(--gw-line);border-radius:10px;padding:10px;font-size:11px;color:var(--text-secondary);background:var(--gw-card);white-space:pre-wrap}
#gemini-web-modal .gw-note{display:flex;gap:12px;padding:13px 16px;border-radius:14px;font-size:12.5px;line-height:1.55;color:var(--text-secondary);border:1px solid color-mix(in srgb,var(--gw-warn) 30%,transparent);background:color-mix(in srgb,var(--gw-warn) 7%,var(--gw-card))}
#gemini-web-modal .gw-note > svg{color:var(--gw-warn);margin-top:2px}
#gemini-web-modal .gw-note b{color:var(--text-bright);font-weight:600}
#gemini-web-modal .gw-empty{display:flex;flex-direction:column;align-items:center;gap:4px;padding:18px 0 14px;text-align:center;font-size:13px;color:var(--text-secondary)}
#gemini-web-modal .gw-empty b{font-size:14px;color:var(--text-bright)}
#gemini-web-modal .gw-spin{display:inline-block;width:12px;height:12px;border-radius:50%;border:2px solid var(--gw-info);border-top-color:transparent;animation:gwspin .8s linear infinite;vertical-align:-2px;margin-right:6px}
@keyframes gwspin{to{transform:rotate(360deg)}}
#gemini-web-modal .gw-box.warn{border-color:color-mix(in srgb,var(--gw-warn) 45%,transparent);background:color-mix(in srgb,var(--gw-warn) 7%,var(--gw-page))}
#gemini-web-modal .gw-fix{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:12.5px;color:var(--text-primary)}
#gemini-web-modal .gw-fix .gw-sp{flex:1 1 200px;min-width:0}
#gemini-web-modal .gw-fix b{color:var(--gw-warn)}
#gemini-web-modal .gw-stitle{font-size:12.5px;color:var(--text-secondary);margin-bottom:8px}
#gemini-web-modal .gw-stitle b{color:var(--text-bright)}
#gemini-web-modal .gw-addr{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:10px;font-size:12.5px;color:var(--text-secondary)}
#gemini-web-modal .gw-chip{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 12px;border-radius:999px;font-size:12.5px;font-weight:600;border:1px solid var(--gw-line);color:var(--text-primary);background:var(--gw-card)}
#gemini-web-modal .gw-chip:hover{border-color:color-mix(in srgb,var(--text-muted) 55%,var(--gw-line))}
#gemini-web-modal .gw-chip.sel{color:var(--gw-ok);border-color:var(--gw-ok);box-shadow:inset 0 0 0 1px var(--gw-ok);background:color-mix(in srgb,var(--gw-ok) 8%,var(--gw-card))}
#gemini-web-modal .gw-chip small{font-weight:600;color:var(--gw-bad)}
/* The map: the Router in the middle, every Gmail around it, a line each coloured by its state. */
#gemini-web-modal .gw-card.map{padding:0;overflow:hidden}
#gemini-web-modal .gw-scene{--sky1:color-mix(in srgb,var(--gw-info) 16%,var(--gw-card));--sky2:var(--gw-card);--hill:color-mix(in srgb,var(--gw-info) 12%,var(--gw-card));--hill2:color-mix(in srgb,#6366f1 14%,var(--gw-card));position:relative;height:400px;background:radial-gradient(120% 90% at 50% 0%,var(--sky1),var(--sky2) 70%);overflow:hidden;user-select:none}
#gemini-web-modal .gw-scene > svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
#gemini-web-modal .gw-scene .ring{fill:none;stroke:color-mix(in srgb,var(--gw-info) 22%,transparent);stroke-dasharray:2 7}
#gemini-web-modal .gw-scene .hill{fill:var(--hill)}#gemini-web-modal .gw-scene .hill2{fill:var(--hill2)}
#gemini-web-modal .gw-scene .wire{fill:none;stroke-width:7;stroke-linecap:round;stroke:color-mix(in srgb,var(--c) 30%,transparent)}
#gemini-web-modal .gw-scene .core-line{fill:none;stroke-width:2.5;stroke-linecap:round;stroke:var(--c)}
#gemini-web-modal .gw-scene .flow{fill:none;stroke-width:2.5;stroke-linecap:round;stroke:#fff;stroke-opacity:.85;stroke-dasharray:1 14;animation:gwflow 2.4s linear infinite}
#gemini-web-modal .gw-scene .flow.busy{stroke-dasharray:6 10;animation-duration:.7s}
@keyframes gwflow{to{stroke-dashoffset:-30}}
#gemini-web-modal .gw-scene g.st-ready{--c:var(--gw-ok)}#gemini-web-modal .gw-scene g.st-busy{--c:var(--gw-busy)}#gemini-web-modal .gw-scene g.st-limited{--c:var(--gw-warn)}
#gemini-web-modal .gw-scene g.st-signed_out,#gemini-web-modal .gw-scene g.st-error{--c:var(--gw-bad)}#gemini-web-modal .gw-scene g.st-starting{--c:var(--gw-info)}
#gemini-web-modal .gw-scene g.st-off{--c:var(--text-muted)}
#gemini-web-modal .gw-scene g.st-signed_out .core-line,#gemini-web-modal .gw-scene g.st-error .core-line,#gemini-web-modal .gw-scene g.st-off .core-line{stroke-dasharray:5 6}
#gemini-web-modal .gw-mote{position:absolute;width:5px;height:5px;border-radius:50%;background:color-mix(in srgb,var(--gw-info) 40%,#fff);opacity:.55;animation:gwmote 9s ease-in-out infinite}
@keyframes gwmote{0%,100%{transform:translate(0,0)}50%{transform:translate(10px,-16px);opacity:.15}}
#gemini-web-modal .gw-core{position:absolute;transform:translate(-50%,-50%);display:flex;flex-direction:column;align-items:center;pointer-events:none}
#gemini-web-modal .gw-core i{position:relative;display:grid;place-items:center;width:72px;height:72px;border-radius:22px;color:#fff;background:linear-gradient(135deg,#38bdf8,#6366f1);box-shadow:0 10px 30px -8px rgb(99 102 241 / .7),inset 0 0 0 3px rgb(255 255 255 / .25);transform:rotate(45deg)}
#gemini-web-modal .gw-core i svg{width:30px;height:30px;transform:rotate(-45deg)}
#gemini-web-modal .gw-core i::after{content:"";position:absolute;inset:-8px;border-radius:28px;border:2px solid color-mix(in srgb,var(--gw-ok) 60%,transparent);opacity:0}
#gemini-web-modal .gw-core.on i::after{animation:gwpulse 2.6s ease-out infinite}
#gemini-web-modal .gw-core.off i{filter:grayscale(.85);opacity:.75}
@keyframes gwpulse{0%{opacity:.9;transform:scale(.92)}100%{opacity:0;transform:scale(1.35)}}
#gemini-web-modal .gw-core > span{display:flex;flex-direction:column;align-items:center;margin-top:14px;padding:4px 12px 5px;border-radius:10px;background:color-mix(in srgb,var(--gw-card) 88%,transparent);box-shadow:0 2px 10px -4px rgb(0 0 0 / .25)}
#gemini-web-modal .gw-core b{font-size:15px;font-weight:700;color:var(--text-bright)}
#gemini-web-modal .gw-core small{font-size:12px;font-weight:600;color:var(--c,var(--text-secondary))}
#gemini-web-modal .gw-node{--c:var(--text-muted);position:absolute;transform:translate(-50%,-50%);display:flex;align-items:center;gap:7px;height:34px;padding:0 12px 0 10px;border-radius:11px;font-size:12.5px;font-weight:600;color:var(--text-bright);background:var(--gw-card);border:1px solid var(--gw-line);box-shadow:0 6px 18px -8px rgb(0 0 0 / .35);white-space:nowrap;transition:transform .15s,box-shadow .15s}
#gemini-web-modal .gw-node:hover{transform:translate(-50%,-50%) translateY(-2px);box-shadow:0 10px 22px -8px rgb(0 0 0 / .45);border-color:color-mix(in srgb,var(--c) 55%,var(--gw-line))}
#gemini-web-modal .gw-node > i{width:9px;height:9px;border-radius:50%;background:var(--c);box-shadow:0 0 0 3px color-mix(in srgb,var(--c) 22%,transparent)}
#gemini-web-modal .gw-node.busy > i{animation:gwblink 1s ease-in-out infinite}
@keyframes gwblink{50%{box-shadow:0 0 0 6px color-mix(in srgb,var(--c) 10%,transparent)}}
#gemini-web-modal .gw-node em{font-style:normal;font-variant-numeric:tabular-nums;color:var(--text-secondary)}
#gemini-web-modal .gw-node.ready{--c:var(--gw-ok)}#gemini-web-modal .gw-node.busy{--c:var(--gw-busy)}#gemini-web-modal .gw-node.limited{--c:var(--gw-warn)}
#gemini-web-modal .gw-node.signed_out,#gemini-web-modal .gw-node.error{--c:var(--gw-bad)}#gemini-web-modal .gw-node.starting{--c:var(--gw-info)}
#gemini-web-modal .gw-node.off{opacity:.55}
#gemini-web-modal .gw-node.signed_out,#gemini-web-modal .gw-node.error{border-color:color-mix(in srgb,var(--gw-bad) 45%,var(--gw-line))}
#gemini-web-modal .gw-mapbar{display:flex;flex-wrap:wrap;align-items:center;gap:6px 18px;padding:12px 20px;border-top:1px solid var(--gw-line);font-size:12.5px;color:var(--text-secondary)}
#gemini-web-modal .gw-mapbar b{margin-right:4px;font-size:14px;font-weight:700;color:var(--text-bright);font-variant-numeric:tabular-nums}
#gemini-web-modal .gw-mapbar .live{display:inline-flex;align-items:center;gap:8px}
#gemini-web-modal .gw-mapbar .live::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--text-muted)}
#gemini-web-modal .gw-mapbar .live.on::before{background:var(--gw-ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--gw-ok) 25%,transparent)}
#gemini-web-modal .gw-mapbar .gw-sp{flex:1}
#gemini-web-modal .gw-mapbar .gw-bar{width:110px;margin:0}
#gemini-web-modal .gw-maphint{padding:0 20px 12px;margin-top:-4px}
#gemini-web-modal .gw-row.gw-flash{animation:gwflash 1.6s ease-out}
@keyframes gwflash{0%,30%{background:color-mix(in srgb,var(--gw-info) 16%,transparent)}100%{background:transparent}}
@media (prefers-reduced-motion:reduce){#gemini-web-modal .gw-scene *,#gemini-web-modal .gw-core i::after{animation:none!important}}
@media (max-width:700px){#gemini-web-modal .gw-scene{height:330px}#gemini-web-modal .gw-node span{display:none}#gemini-web-modal .gw-node{padding:0 9px}}
@media (max-width:700px){#gemini-web-modal .gw-row{grid-template-columns:36px minmax(0,1fr) auto}#gemini-web-modal .gw-credit{display:none}#gemini-web-modal .gw-modes,#gemini-web-modal .gw-tiles{grid-template-columns:1fr}}
`;

  // Icons drawn inline (the window is built outside lucide's pass).
  const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const I = {
    globe: svg('<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>'),
    route: svg('<circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle cx="18" cy="5" r="3"/>'),
    users: svg('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>'),
    sliders: svg('<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>'),
    alert: svg('<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>'),
    chev: svg('<path d="m6 9 6 6 6-6"/>'),
    plus: svg('<path d="M5 12h14"/><path d="M12 5v14"/>'),
    x: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
    more: svg('<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>'),
    download: svg('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>')
  };

  // <select> of proxies: auto, none, the Router's own list, or typed in.
  function proxySelect(id, current, isAuto = false) {
    const choices = (data && data.proxyChoices) || [];
    // A new Gmail: Auto by default - its own address (your proxies first, free ones only if allowed).
    const defaultAuto = id === 'new' && !current;
    return `<select data-proxy-select="${esc(id)}" class="gw-input" style="max-width:300px">
      <option value="auto" ${(defaultAuto || isAuto) ? 'selected' : ''}>Auto: its own address (your proxies first)</option>
      <option value="" ${(!defaultAuto && !isAuto && !current) ? 'selected' : ''}>No proxy (this PC's address)</option>
      ${choices.map((p) => `<option value="id:${esc(p.id)}" ${(!isAuto && current === p.label) ? 'selected' : ''}>${esc(p.label)}${p.status === 'offline' ? ' (offline)' : ''}</option>`).join('')}
      <option value="custom">Type a proxy…</option>
    </select>
    <input data-proxy-custom="${esc(id)}" placeholder="host:port:user:pass or http://user:pass@host:port" class="gw-input hidden" style="margin-top:6px;width:100%" />`;
  }
  function readProxy(root, id) {
    const sel = root.querySelector(`[data-proxy-select="${CSS.escape(id)}"]`);
    const v = sel ? sel.value : '';
    if (v === 'auto') return { autoProxy: true };
    if (v.startsWith('id:')) return { proxyId: v.slice(3) };
    if (v === 'custom') return { proxy: (root.querySelector(`[data-proxy-custom="${CSS.escape(id)}"]`) || {}).value || '' };
    return { noProxy: true };
  }

  async function api(path, opts = {}) {
    const res = await fetch(API + path, {
      method: opts.method || (opts.body ? 'POST' : 'GET'),
      headers: opts.body ? { 'content-type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    const j = await res.json().catch(() => ({ success: false, error: `HTTP ${res.status}` }));
    if (!j.success) throw new Error(j.error || 'Request failed');
    return j;
  }

  const STATE_LABEL = { ready: 'Ready', starting: 'Starting', signed_out: 'Signed out', limited: 'Out of credits', error: 'Error', off: 'Off' };
  const stateOf = (a) => (a.busy ? 'busy' : a.state);
  const time = (sec) => new Date(sec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  // The five ways the Router can work, from the settings it keeps.
  const MODES = [
    { key: 'split', label: 'Smart Split', best: true, set: { useForDubbing: true, routerFirst: true, gmailOnly: false, taskSplit: true }, hint: 'API keys write the subtitles with exact times; Gmails translate and rewrite, to save API quota. Each backs up the other.' },
    { key: 'first', label: 'Gmails first', set: { useForDubbing: true, routerFirst: true, gmailOnly: false, taskSplit: false }, hint: 'Gmails do the work. API keys help only when every Gmail is busy, out of credits or signed out.' },
    { key: 'shared', label: 'Share the work', set: { useForDubbing: true, routerFirst: false, gmailOnly: false, taskSplit: false }, hint: 'Gmails and API keys take turns.' },
    { key: 'only', label: 'Gmails only', set: { useForDubbing: true, routerFirst: true, gmailOnly: true, taskSplit: false }, hint: 'Only Gmails while one of them works: a job waits for a free Gmail. API keys are used only if no Gmail can sign in.' },
    { key: 'off', label: 'Off', set: { useForDubbing: false, routerFirst: false, gmailOnly: false, taskSplit: false }, hint: 'Only your API keys are used.' }
  ];
  function modeOf(s) {
    if (!s || !s.useForDubbing) return 'off';
    if (s.taskSplit === true) return 'split';
    if (s.gmailOnly === true) return 'only';
    return s.routerFirst !== false ? 'first' : 'shared';
  }

  function credits(a) {
    const q = a.quota;
    if (!q || !q.total) return '<div class="gw-credit gw-muted">–</div>';
    const pct = Math.max(0, Math.min(100, Math.round((q.remaining / q.total) * 100)));
    const color = pct < 15 ? 'var(--gw-bad)' : pct < 40 ? 'var(--gw-warn)' : 'var(--gw-ok)';
    return `<div class="gw-credit">${q.remaining} / ${q.total} credits
      <div class="gw-bar"><i style="width:${pct}%;background:${color}"></i></div>
      ${q.resetAt ? `<small>refills ${esc(time(q.resetAt))}</small>` : ''}</div>`;
  }

  function signInBlock(a) {
    const s = a.signIn;
    if (!s || s.state === 'done') return '';
    const detail = s.detail ? `<pre class="gw-log" style="max-height:110px">${esc(s.detail)}</pre>` : '';
    let action = '';
    if (s.state === 'need_code') {
      action = `<div class="gw-form" style="margin-top:8px"><input data-code="${esc(a.id)}" value="${esc(codeDrafts[a.id] || '')}" placeholder="Code from Google" class="gw-input" style="flex:0 1 180px" />
        <button data-act="code" data-id="${esc(a.id)}" class="gw-btn pri">Send code</button>
        <button data-act="show" data-id="${esc(a.id)}" class="gw-btn">Show window</button></div>`;
    } else if (s.state === 'need_window' || s.state === 'need_action') {
      action = `<div class="gw-form" style="margin-top:8px"><button data-act="show" data-id="${esc(a.id)}" class="gw-btn pri">Show window</button></div>`;
    }
    const failed = s.state === 'failed';
    if (failed) {
      // The password typed for the last try is still here: the proxy buttons sign in again at once.
      const proxyFailed = s.proxyFailed || /proxy/i.test(s.message || '');
      action = `<div class="gw-form" style="margin-top:8px">
        ${proxyFailed ? `<button data-act="retry" data-addr="pc" data-id="${esc(a.id)}" class="gw-btn pri">Sign in from this PC</button>
        ${hasOwnProxies() ? `<button data-act="retry" data-addr="auto" data-id="${esc(a.id)}" class="gw-btn">Try another proxy</button>` : ''}`
        : `<button data-act="retry" data-id="${esc(a.id)}" class="gw-btn pri">Try again</button>`}
        <button data-act="cancel" data-id="${esc(a.id)}" class="gw-btn">Close</button></div>`;
    }
    return `<div class="gw-extra"><div class="gw-box ${failed ? 'fail' : 'sign'}" style="font-size:12.5px">
      ${s.state === 'working' ? '<span class="gw-spin"></span>' : ''}<b>${failed ? 'Sign-in failed:' : 'Sign-in:'}</b> ${esc(s.message)}${s.visible ? ' <span class="gw-muted">(window shown)</span>' : ''}
      ${detail}${action}
      ${!failed ? `<div style="margin-top:6px"><button data-act="cancel" data-id="${esc(a.id)}" class="gw-btn" style="padding:3px 9px">Cancel</button></div>` : ''}
    </div></div>`;
  }

  // Signing in never puts a Gmail on a free proxy: it signs in from this PC (the sign-in Chrome
  // can't use a free one) and Google then refused it from the free proxy's country
  // (LOCATION_REJECTED, 2026-12-18). Without proxies of your own it is simply this PC.
  const hasOwnProxies = () => !!(data.proxySummary || {}).ownProxies;
  const keepsProxy = (a) => !!a.proxy && a.proxySource !== 'free';

  // Where Google should see a Gmail from when it signs in again. A dead proxy is not offered first.
  function defaultAddr(a) {
    const failedOnProxy = a.signIn && a.signIn.state === 'failed' && a.signIn.proxyFailed;
    if (!a.proxy) return 'pc';
    if (keepsProxy(a) && !a.proxyDead && !failedOnProxy) return 'keep';
    return hasOwnProxies() ? 'auto' : 'pc';
  }
  const addrOf = (a) => (signDrafts[a.id] && signDrafts[a.id].addr) || defaultAddr(a);

  // "Sign in again" opens this under the Gmail's own line: its password and where it signs in from.
  function signBox(a) {
    if (signOpen !== a.id) return '';
    const addr = addrOf(a);
    const chip = (key, label) => `<button type="button" data-act="addr" data-addr="${key}" data-id="${esc(a.id)}" class="gw-chip${addr === key ? ' sel' : ''}">${label}</button>`;
    const chips = [
      keepsProxy(a) ? chip('keep', `Its proxy${a.ip ? ` ${esc(a.ip)}` : ''}${a.proxyDead ? ' <small>not answering</small>' : ''}`) : '',
      hasOwnProxies() ? chip('auto', 'Another proxy of yours') : '',
      chip('pc', "This PC's address")
    ].join('');
    return `<div class="gw-extra"><div class="gw-box sign">
        <div class="gw-stitle">Sign in again: <b>${esc(a.email)}</b></div>
        <div class="gw-form">
          <input data-signpass="${esc(a.id)}" type="password" autocomplete="new-password" placeholder="Password" class="gw-input" />
          <button data-act="signin-go" data-id="${esc(a.id)}" class="gw-btn pri" style="padding:0 18px">Sign in</button>
          <button data-act="signin-close" data-id="${esc(a.id)}" class="gw-btn">Cancel</button>
        </div>
        <div class="gw-addr"><span>Google sees it from:</span>${chips}</div>
        <div class="gw-hint">The password is only typed into Google's page; it is not saved.</div>
      </div></div>`;
  }

  function row(a) {
    const st = stateOf(a);
    const label = st === 'busy' ? 'Working' : (STATE_LABEL[a.state] || a.state);
    const signingIn = a.signIn && a.signIn.state !== 'failed' && a.signIn.state !== 'done';
    const needsSignIn = a.state === 'signed_out' && !signingIn;
    const via = a.proxySource === 'own' ? 'your proxy' : a.proxySource === 'typed' ? 'typed proxy' : a.proxySource === 'free' ? 'free proxy' : 'this PC';
    // Another Gmail Google sees from the same address.
    const sameIp = a.ip && a.enabled ? (data.accounts || []).filter((b) => b.id !== a.id && b.enabled && b.ip === a.ip).map((b) => b.email) : [];
    const meta = [
      `<span class="st ${esc(st)}">${esc(label)}</span>`,
      a.served ? `<span>${a.served} done</span>` : '',
      a.lastMs ? `<span>last ${Math.round(a.lastMs / 1000)} s</span>` : '',
      `<span>${esc(via)}${a.ip ? ` ${esc(a.ip)}` : ''}</span>`
    ].filter(Boolean).join(' · ');
    const shared = sameIp.length ? ` <span class="gw-tag bad" title="Same address as ${esc(sameIp.join(', '))}: Google can tie them together.">shared address</span>` : '';
    // The state already says "Out of credits"; the error line is for sign-in problems and errors.
    const err = a.error && !a.proxyDead && (a.state === 'signed_out' || a.state === 'error') ? `<div class="gw-err" title="${esc(a.error)}">${esc(a.error)}</div>` : '';
    const canSignIn = (needsSignIn || a.state === 'error') && !signingIn;
    const primary = canSignIn ? `<button data-act="signin" data-id="${esc(a.id)}" class="gw-btn${needsSignIn ? ' pri' : ''}">${signOpen === a.id ? 'Close' : 'Sign in again'}</button>`
      : a.state === 'ready' ? `<button data-act="test" data-id="${esc(a.id)}" class="gw-btn">Test</button>` : '';
    // A proxy that stopped answering: change it in one tap, no menu and no Save.
    const fix = a.proxyDead && !signingIn && signOpen !== a.id ? `<div class="gw-extra"><div class="gw-box warn gw-fix">
        <span class="gw-sp" title="${esc(a.error || '')}"><b>Its proxy is not answering.</b> ${esc(a.proxy || '')}</span>
        <button data-act="use-pc" data-id="${esc(a.id)}" class="gw-btn pri">Use this PC</button>
        ${hasOwnProxies() ? `<button data-act="auto-proxy" data-id="${esc(a.id)}" class="gw-btn">Another proxy of yours</button>` : ''}
      </div></div>` : '';
    const menu = menuOpen === a.id ? `<div class="gw-menu" data-menu="${esc(a.id)}">
        <button data-act="proxy" data-id="${esc(a.id)}">Proxy…</button>
        <button data-act="auto-proxy" data-id="${esc(a.id)}" title="Another working address no other Gmail uses (your proxies first)">Change proxy</button>
        <hr>
        <button data-act="toggle" data-id="${esc(a.id)}" data-on="${a.enabled ? 1 : 0}">${a.enabled ? 'Turn off' : 'Turn on'}</button>
        <button data-act="remove" data-id="${esc(a.id)}" class="bad">Remove</button>
      </div>` : '';
    const editing = proxyEdit === a.id ? `<div class="gw-extra"><div class="gw-box">
        <div style="font-size:12.5px;color:var(--text-secondary);margin-bottom:8px">Proxy for <b style="color:var(--text-bright)">${esc(a.email)}</b></div>
        <div class="gw-form" style="align-items:flex-start"><div style="flex:1 1 260px">${proxySelect(a.id, a.proxy, !!a.autoProxy)}</div>
          <button data-act="proxy-save" data-id="${esc(a.id)}" class="gw-btn pri">Save</button>
          <button data-act="proxy-cancel" data-id="${esc(a.id)}" class="gw-btn">Cancel</button></div>
        <div class="gw-hint">Google then sees this Gmail only from the proxy's address. Signing in again uses it too.</div>
      </div></div>` : '';
    return `<div class="gw-row ${a.enabled ? '' : 'off'}" data-row="${esc(a.id)}">
      <span class="gw-ava ${esc(st)}" title="${esc(label)}">${esc((a.email || '?').charAt(0))}</span>
      <div style="min-width:0"><div class="gw-email" title="${esc(a.email)}">${esc(a.email)}</div>
        <div class="gw-meta">${meta}${shared}</div>${err}</div>
      ${credits(a)}
      <div class="gw-actions">${primary}<button data-act="menu" data-id="${esc(a.id)}" class="gw-btn icon" title="More">${I.more}</button></div>
      ${menu}
    </div>${editing}${fix}${signBox(a)}${signInBlock(a)}`;
  }

  // The map: the Router in the middle and every Gmail around it on a line coloured by its state
  // (green ready, violet working, amber out of credits, red signed out or broken, grey off).
  // A tap on a Gmail jumps to its line below (and opens "Sign in again" when it needs it).
  // Fixed coordinates in a 1000 x 400 box: the same Gmails draw the same picture, so the 2-second
  // redraw leaves it alone and the flowing lines do not restart.
  const MAP_W = 1000, MAP_H = 400, CX = 500, CY = 178;
  const MOTES = [[8, 22], [17, 68], [27, 12], [36, 82], [46, 30], [58, 74], [66, 16], [75, 58], [84, 26], [92, 70], [12, 45], [70, 88]];
  const nodeState = (a) => (!a.enabled ? 'off' : a.busy ? 'busy' : a.proxyDead ? 'error' : a.state);
  function mapNodes(accs) {
    const n = accs.length;
    const two = n > 12; // many Gmails: every other one on an inner ring
    return accs.map((a, i) => {
      const ang = -Math.PI / 2 + (2 * Math.PI * i) / n;
      const k = two && i % 2 ? 0.66 : 1;
      return { a, x: CX + Math.cos(ang) * 400 * k, y: CY + Math.sin(ang) * 140 * k };
    });
  }
  function mapView(accs, useDubbing) {
    const enabled = accs.filter((a) => a.enabled);
    const ready = enabled.filter((a) => a.state === 'ready').length;
    const busyN = enabled.filter((a) => a.busy).length;
    const served = accs.reduce((n, a) => n + (a.served || 0), 0);
    const withQuota = enabled.filter((a) => a.quota && a.quota.total);
    const left = withQuota.reduce((n, a) => n + (a.quota.remaining || 0), 0);
    const total = withQuota.reduce((n, a) => n + (a.quota.total || 0), 0);
    const pctLeft = total ? Math.round((left / total) * 100) : 0;
    const u = data.usage || {};
    const h = u.lastHour || {};
    const answers = (h.gmail || 0) + (h.api || 0);
    const pct = answers ? Math.round(((h.gmail || 0) / answers) * 100) : null;
    const pctColor = pct == null ? '' : pct >= 80 ? 'var(--gw-ok)' : pct >= 50 ? 'var(--gw-warn)' : 'var(--gw-bad)';
    const SKIPS = [['busy', 'busy'], ['credits', 'out of credits'], ['signedOut', 'signed out'], ['blocked', 'blocked'], ['timeout', 'no answer in time'], ['error', 'errors']];
    const skips = SKIPS.filter(([k]) => h[k]).map(([k, l]) => `${l} ${h[k]}`).join(' · ');
    const t = u.total || {};
    const tAnswers = (t.gmail || 0) + (t.api || 0);

    const nodes = mapNodes(accs);
    const f = (v) => Math.round(v * 10) / 10;
    const wires = nodes.map(({ a, x, y }) => {
      // An S-curve out of the Router, leaving sideways and arriving level with the Gmail.
      const d = `M${CX},${CY} C${f(CX + (x - CX) * 0.5)},${f(CY + (y - CY) * 0.1)} ${f(CX + (x - CX) * 0.45)},${f(y)} ${f(x)},${f(y)}`;
      const st = nodeState(a);
      const flow = st === 'ready' || st === 'busy' ? `<path class="flow${st === 'busy' ? ' busy' : ''}" d="${d}" vector-effect="non-scaling-stroke"/>` : '';
      return `<g class="st-${esc(st)}"><path class="wire" d="${d}" vector-effect="non-scaling-stroke"/><path class="core-line" d="${d}" vector-effect="non-scaling-stroke"/>${flow}</g>`;
    }).join('');
    const pills = nodes.map(({ a, x, y }) => {
      const st = nodeState(a);
      const name = (a.email || '?').split('@')[0];
      const short = name.length > 12 ? `${name.slice(0, 11)}…` : name;
      const label = st === 'busy' ? 'Working' : st === 'off' ? 'Off' : a.proxyDead ? 'Proxy not answering' : (STATE_LABEL[a.state] || a.state);
      const num = a.quota && a.quota.total ? `<em>${a.quota.remaining}</em>` : '';
      return `<button type="button" data-act="node" data-id="${esc(a.id)}" class="gw-node ${esc(st)}" style="left:${f(x / 10)}%;top:${f((y / MAP_H) * 100)}%" title="${esc(`${a.email} · ${label}${a.quota && a.quota.total ? ` · ${a.quota.remaining} of ${a.quota.total} credits` : ''}`)}"><i></i><span>${esc(short)}</span>${num}</button>`;
    }).join('');
    const bad = enabled.filter((a) => a.state === 'signed_out' || a.state === 'error' || a.proxyDead).length;
    const coreText = !useDubbing ? 'Off: only your API keys work'
      : !accs.length ? 'No Gmail yet: add one below'
        : !enabled.length ? 'No Gmail turned on'
        : ready === enabled.length ? 'Every Gmail is ready'
          : bad ? `${bad} need${bad === 1 ? 's' : ''} you: tap ${bad === 1 ? 'it' : 'them'}`
            : `${ready} of ${enabled.length} ready`;
    const coreColor = !useDubbing || !enabled.length ? 'var(--text-muted)' : bad ? 'var(--gw-bad)' : ready === enabled.length ? 'var(--gw-ok)' : 'var(--gw-warn)';
    return `<div class="gw-card map">
      <div class="gw-scene">
        <svg viewBox="0 0 ${MAP_W} ${MAP_H}" preserveAspectRatio="none" aria-hidden="true">
          <ellipse class="ring" cx="${CX}" cy="${CY}" rx="250" ry="88" vector-effect="non-scaling-stroke"/>
          <ellipse class="ring" cx="${CX}" cy="${CY}" rx="440" ry="160" vector-effect="non-scaling-stroke"/>
          <path class="hill2" d="M0,352 C120,318 230,330 340,344 C470,360 560,318 690,322 C810,326 900,350 1000,336 L1000,400 L0,400Z"/>
          <path class="hill" d="M0,372 C150,350 260,366 400,370 C540,374 640,350 780,356 C880,360 950,372 1000,366 L1000,400 L0,400Z"/>
          ${wires}
        </svg>
        ${MOTES.map(([x, y], i) => `<span class="gw-mote" style="left:${x}%;top:${y}%;animation-delay:-${i * 0.8}s"></span>`).join('')}
        <div class="gw-core ${useDubbing ? 'on' : 'off'}" style="left:50%;top:${f((CY / MAP_H) * 100)}%;--c:${coreColor}"><i>${I.route}</i><span><b>Router</b><small>${esc(coreText)}</small></span></div>
        ${pills}
      </div>
      <div class="gw-mapbar">
        <span class="live${useDubbing ? ' on' : ''}">${useDubbing ? 'Taking jobs' : 'Router off'}</span>
        <span class="gw-sp"></span>
        <span><b>${ready}</b>ready</span>
        <span><b>${enabled.length}</b>in the pool</span>
        <span><b>${busyN}</b>working</span>
        <span><b>${served.toLocaleString()}</b>done</span>
        <span title="Answers in the last hour from Gmails vs API keys. Low means work goes to your API keys."><b style="${pct == null ? '' : `color:${pctColor}`}">${pct == null ? '–' : `${pct}%`}</b>on Gmails, last hour</span>
        <span title="${total ? `${left.toLocaleString()} credits left of ${total.toLocaleString()}` : 'credits left'}"><b>${total ? left.toLocaleString() : '–'}</b>credits<div class="gw-bar" style="display:inline-block;vertical-align:middle;margin-left:8px"><i style="width:${pctLeft}%;background:${pctLeft < 15 ? 'var(--gw-bad)' : pctLeft < 40 ? 'var(--gw-warn)' : 'var(--gw-ok)'}"></i></div></span>
      </div>
      ${skips || tAnswers ? `<div class="gw-hint gw-maphint">${skips ? `<span>Gmails passed over: ${esc(skips)}.</span> ` : ''}${tAnswers ? `<span>Since ${esc(new Date(u.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}: ${Math.round(((t.gmail || 0) / tAnswers) * 100)}% on Gmails (${t.gmail || 0} Gmail · ${t.api || 0} API).</span>` : ''}</div>` : ''}
    </div>`;
  }

  // One line each, only when there is something to say.
  function alerts(useDubbing) {
    const out = [];
    const l = data.lib || {};
    const up = l.update || {};
    if (data.updating || up.running) out.push(['info', '<span class="gw-spin"></span>Updating the library: jobs use your API keys until it is done.', '']);
    else if (up.error) out.push(['bad', `Library update: ${esc(up.error)}`, '']);
    else if (up.result && up.result.status === 'rolled_back') out.push(['warn', esc(up.result.message), '']);
    else if (up.result && up.result.status === 'updated') out.push(['ok', esc(up.result.message), '']);
    else if (l.latest && l.installed && l.latest !== l.installed) {
      out.push(['info', `A newer library is out: gemini_webapi ${esc(l.latest)} (you have ${esc(l.installed)}). Update if the Router stops working.`, '<button id="gw-lib-update-alert" class="gw-btn">Update</button>']);
    }
    if (!data.running && data.serviceError) out.push(['bad', esc(data.serviceError), '']);
    if (useDubbing && !data.timing) out.push(['warn', 'Line times come from the website and can be seconds off: the PC timing needs the VoxCPM2 install.', '']);
    return out.map(([k, text, btn]) => `<div class="gw-alert ${k}"><span class="gw-sp">${text}</span>${btn}</div>`).join('');
  }

  function addForm() {
    return `<div class="gw-box" style="margin-bottom:12px">
      <div class="gw-form">
        <input id="gw-email" type="email" autocomplete="off" placeholder="name@gmail.com" class="gw-input" />
        <input id="gw-pass" type="password" autocomplete="new-password" placeholder="Password" class="gw-input" />
        <button id="gw-add" class="gw-btn pri" style="padding:0 18px">Add</button>
      </div>
      <div class="gw-set" style="grid-template-columns:80px minmax(0,1fr)"><label>Address</label><div>${proxySelect('new', null)}</div></div>
      <div class="gw-hint">DR Dubber signs in once in a hidden Chrome window. The password is only typed into Google's page; it is not saved.</div>
    </div>`;
  }

  // Model, thinking, how the Gmails reach Google, and the library: behind "Settings".
  function settings(accs) {
    if (!settingsOpen) return '';
    const s = data.settings || {};
    const offered = new Map();
    for (const a of accs) for (const m of a.models || []) {
      if (!m.available) continue;
      const o = offered.get(m.name) || { name: m.name, display: m.display || m.name, n: 0 };
      o.n++;
      offered.set(m.name, o);
    }
    const opts = [...offered.values()];
    if (s.model && !offered.has(s.model)) opts.push({ name: s.model, display: s.model, n: 0 });
    const p = data.proxySummary || {};
    const parts = [
      p.own ? `${p.own} on your proxies` : '', p.typed ? `${p.typed} on typed proxies` : '',
      p.free ? `${p.free} on free proxies` : '', p.pc ? `${p.pc} on this PC's address` : ''
    ].filter(Boolean).join(' · ');
    const shared = (p.shared || []).length;
    const l = data.lib || {};
    const up = l.update || {};
    return `<div class="gw-set">
        <label>Model</label>
        <div><select id="gw-model" class="gw-input">
          <option value="" ${!s.model ? 'selected' : ''}>Each Gmail's default</option>
          ${opts.map((o) => `<option value="${esc(o.name)}" ${s.model === o.name ? 'selected' : ''}>${esc(o.display)} (${o.n} of ${accs.length} Gmail${accs.length === 1 ? '' : 's'})</option>`).join('')}
        </select><div class="gw-hint">Free Gmails only have Auto; Pro and Argon need Google's paid plan.</div></div>
        <label>Thinking</label>
        <div><select id="gw-thinking" class="gw-input">
          <option value="standard" ${s.thinking !== 'extended' ? 'selected' : ''}>Standard</option>
          <option value="extended" ${s.thinking === 'extended' ? 'selected' : ''}>Extended (slower, more credits)</option>
        </select></div>
        ${accs.length ? `<label>Addresses</label>
        <div><div style="font-size:12.5px;color:var(--text-primary);padding-top:7px">${esc(parts || '–')}${shared ? ` · <span style="color:var(--gw-bad);font-weight:600">${shared} address${shared === 1 ? ' is' : 'es are'} shared</span>` : ''}</div>
          ${p.ownProxies ? `<div class="gw-hint" style="margin-top:2px">You have ${p.ownProxies} prox${p.ownProxies === 1 ? 'y' : 'ies'} of your own.</div>` : ''}
          <div style="margin-top:8px"><button id="gw-auto-proxy-all" class="gw-btn" title="Gmails that share an address, have none, or whose proxy is dead get one no other Gmail uses. Working Gmails keep theirs. One Gmail may keep this PC's address.">Give each Gmail its own address</button></div>
          <label class="gw-check" title="Free public proxies are unknown servers, mostly cloud addresses Google trusts less, and they die often. They are tested without your Gmail and kept while they work.">
            <input id="gw-free" type="checkbox" ${p.freeProxies !== false ? 'checked' : ''} /> Fill the gap with free public proxies (riskier, they drop often)</label></div>` : ''}
        ${l.installed ? `<label>Library</label>
        <div><div class="gw-form" style="padding-top:3px"><span style="font-size:12.5px">gemini_webapi ${esc(l.installed)}${l.latest ? (l.latest !== l.installed ? ` · <span style="color:var(--gw-warn)">newest is ${esc(l.latest)}</span>` : ' · <span class="gw-muted">newest</span>') : ''}</span>
          <button id="gw-lib-update" class="gw-btn" ${up.running ? 'disabled' : ''}>${up.running ? 'Updating…' : 'Update'}</button></div>
          <div class="gw-hint">Installs the newest version, tests it with one of your Gmails and puts the old one back if it fails.</div>
          ${up.running || up.error || (up.result && up.result.status === 'rolled_back') ? `<pre class="gw-log">${esc((up.lines || []).slice(-20).join('\n'))}</pre>` : ''}</div>` : ''}
      </div>`;
  }

  function render() {
    if (!el || !data) return;
    // The window redraws every 2 seconds; redrawing a dropdown that is in use closes it under
    // the mouse (Model, Thinking, a Gmail's address). Wait until it is left or an option picked.
    const using = document.activeElement;
    if (using && using.tagName === 'SELECT' && el.contains(using)) { renderLater = true; return; }
    renderLater = false;
    const body = el.querySelector('#gw-body');
    const pill = el.querySelector('#gw-pill');
    const active = document.activeElement;
    const focusKey = active && (active.dataset.code ? `code:${active.dataset.code}` : active.dataset.proxyCustom ? `pc:${active.dataset.proxyCustom}` : active.dataset.signpass ? `sp:${active.dataset.signpass}` : active.id);
    const keep = el._keep || {};
    const msg = keep.msg ? `<div id="gw-msg" class="gw-msg ${esc(keep.msg.cls)}">${esc(keep.msg.text)}</div>` : '<div id="gw-msg" class="gw-msg"></div>';
    if (!data.envReady) {
      const ins = data.install || {};
      pill.className = 'gw-pill';
      pill.textContent = 'Not installed';
      body._html = null;
      body.innerHTML =`<div class="gw-card">
          <div class="gw-h">${I.download}<span>Set up</span></div>
          <div style="font-size:14px;color:var(--text-bright);font-weight:600">Install the Router's Python part</div>
          <div class="gw-hint">It is the <code>gemini_webapi</code> library (about 20 MB) and installs into <code>DR Dubber Gemini Web</code> in your user folder. It uses Python 3.11 or newer if this PC has it, otherwise the Python that comes with DR Dubber.</div>
          <div style="margin-top:12px"><button id="gw-install" class="gw-btn pri" ${ins.running ? 'disabled' : ''}>${ins.running ? '<span class="gw-spin" style="border-color:#fff;border-top-color:transparent"></span>Installing…' : 'Install'}</button></div>
          ${ins.lines && ins.lines.length ? `<pre class="gw-log">${esc(ins.lines.slice(-30).join('\n'))}</pre>` : ''}
          ${ins.error ? `<div class="gw-msg bad">${esc(ins.error)}</div>` : ''}
        </div>${msg}`;
      return;
    }
    const accs = data.accounts || [];
    for (const a of accs) {
      if (a.state === 'ready') { delete signDrafts[a.id]; if (signOpen === a.id) signOpen = null; }
    }
    if (signOpen && !accs.some((a) => a.id === signOpen)) signOpen = null;
    const s = data.settings || {};
    const mode = modeOf(s);
    const useDubbing = mode !== 'off';
    const ready = accs.filter((a) => a.enabled && a.state === 'ready').length;
    pill.className = `gw-pill${useDubbing ? ' on' : ''}`;
    pill.textContent = useDubbing ? `On · ${ready} of ${accs.filter((a) => a.enabled).length} ready` : 'Off';
    const showAdd = addOpen == null ? !accs.length : addOpen;
    const html = `
      ${mapView(accs, useDubbing)}
      <div class="gw-card">
        <div class="gw-h">${I.route}<span>How to use the Gmails</span></div>
        <div class="gw-modes">${MODES.map((m) => `<button type="button" data-mode="${m.key}" class="gw-mode${m.key === mode ? ' sel' : ''}"><i></i><span><b>${esc(m.label)}${m.best ? ' <em>Recommended</em>' : ''}</b><small>${esc(m.hint)}</small></span></button>`).join('')}</div>
        ${msg}
      </div>
      ${alerts(useDubbing)}
      <div class="gw-card flush">
        <div class="gw-h">${I.users}<span>Gmail accounts</span>${accs.length ? `<b class="gw-count">${accs.length}</b>` : ''}<span class="gw-sp"></span>
          <button id="gw-add-toggle" class="gw-btn${accs.length ? '' : ' pri'}">${showAdd && accs.length ? `${I.x}Close` : `${I.plus}Add Gmail`}</button></div>
        ${showAdd ? addForm() : ''}
        ${accs.length ? `<div class="gw-list">${accs.map(row).join('')}</div>` : (showAdd ? '' : '<div class="gw-empty"><b>No Gmail yet</b>Add a spare Gmail to start.</div>')}
      </div>
      <div class="gw-card">
        <button id="gw-settings-toggle" class="gw-h gw-toggle${settingsOpen ? ' open' : ''}">${I.sliders}<span>More settings</span><span class="gw-muted">Model, addresses, library</span><span class="gw-sp"></span><span class="gw-chev">${I.chev}</span></button>
        ${settings(accs)}
      </div>
      <div class="gw-note">${I.alert}<div><b>Use spare Gmails only.</b> The Router uses gemini.google.com the way a person does, with free accounts (about 600 credits each; a 3-minute clip costs about 6). Google's terms do not allow this, so a Gmail can be banned.</div></div>`;
    // Nothing changed since the last 2-second redraw: leave the list alone (no jump, no flicker,
    // and a button under the mouse is not swapped out mid-click).
    if (html === body._html) return;
    body._html = html;
    // Swapping the whole list loses the browser's scroll anchor: put the scroll back where it was.
    const top = body.scrollTop;
    body.innerHTML = html;
    body.scrollTop = top;
    // keep what the user was typing
    if (keep.email && body.querySelector('#gw-email')) body.querySelector('#gw-email').value = keep.email;
    if (keep.pass && body.querySelector('#gw-pass')) body.querySelector('#gw-pass').value = keep.pass;
    restoreProxyDrafts(body);
    body.querySelectorAll('[data-signpass]').forEach((inp) => { inp.value = (signDrafts[inp.dataset.signpass] || {}).pass || ''; });
    if (focusKey) {
      const f = focusKey.startsWith('code:') ? body.querySelector(`[data-code="${CSS.escape(focusKey.slice(5))}"]`)
        : focusKey.startsWith('pc:') ? body.querySelector(`[data-proxy-custom="${CSS.escape(focusKey.slice(3))}"]`)
          : focusKey.startsWith('sp:') ? body.querySelector(`[data-signpass="${CSS.escape(focusKey.slice(3))}"]`)
            : body.querySelector(`#${CSS.escape(focusKey)}`);
      // preventScroll: focusing the last-clicked button (Add Gmail, More settings) used to scroll
      // it back into view every 2 seconds.
      if (f) { f.focus({ preventScroll: true }); try { f.setSelectionRange(f.value.length, f.value.length); } catch (e) { } }
    }
  }

  // Proxy menus keep what was picked / typed across the 2-second redraws.
  const proxyDrafts = {};
  function restoreProxyDrafts(root) {
    for (const [key, v] of Object.entries(proxyDrafts)) {
      const [kind, id] = key.split('|');
      const elx = root.querySelector(`[data-proxy-${kind}="${CSS.escape(id)}"]`);
      if (elx) elx.value = v;
    }
    root.querySelectorAll('[data-proxy-select]').forEach((sel) => {
      const custom = root.querySelector(`[data-proxy-custom="${CSS.escape(sel.dataset.proxySelect)}"]`);
      if (custom) custom.classList.toggle('hidden', sel.value !== 'custom');
    });
  }

  const CLS = { 'text-emerald-300': 'ok', 'text-amber-300': 'warn', 'text-rose-300': 'bad', 'text-sky-300': 'info', 'text-gray-400': '' };
  function message(text, cls = 'text-gray-400') {
    const k = CLS[cls] != null ? CLS[cls] : cls;
    el._keep = { ...(el._keep || {}), msg: { text, cls: k } };
    const m = el.querySelector('#gw-msg');
    if (m) { m.textContent = text; m.className = `gw-msg ${k}`; }
  }

  async function refresh(quota = false) {
    if (busy && !quota) return;
    try {
      data = await api(`/status${quota ? '?quota=1' : ''}`);
      render();
    } catch (e) { /* backend restarting */ }
  }

  async function onClick(e) {
    // Handlers below change buttons in place ("Testing…", "Checking…"): the next redraw must run.
    const gwBody = el.querySelector('#gw-body');
    if (gwBody) gwBody._html = null;
    const t = e.target.closest('button');
    // A click anywhere else closes an open "⋯" menu.
    if (menuOpen && !(t && (t.dataset.act === 'menu' || t.closest('.gw-menu')))) { menuOpen = null; render(); }
    if (!t) return;
    const id = t.dataset.id;
    try {
      if (t.id === 'gw-close') return close();
      if (t.dataset.mode) {
        const m = MODES.find((x) => x.key === t.dataset.mode);
        await api('/settings', { body: m.set });
        message({
          off: 'Router off: transcribe & translate use your API keys only.',
          split: 'Smart Split active: API keys transcribe audio; Gmails translate & refactor.',
          shared: 'Gmails and API keys now share the work.',
          first: 'Gmails first: API keys only as backup.',
          only: 'Gmails only: API keys are used only if no Gmail can sign in.'
        }[m.key], 'text-emerald-300');
        return refresh();
      }
      if (t.id === 'gw-add-toggle') { addOpen = !((addOpen == null ? !(data.accounts || []).length : addOpen)); render(); if (addOpen) el.querySelector('#gw-email')?.focus(); return; }
      if (t.id === 'gw-settings-toggle') { settingsOpen = !settingsOpen; render(); return; }
      if (t.id === 'gw-install') { await api('/install', { body: {} }); return refresh(); }
      if (t.id === 'gw-lib-update' || t.id === 'gw-lib-update-alert') {
        if (!confirm('Install the newest gemini_webapi library? It is tested with one of your Gmails and the old version is put back if it fails. Jobs use your API keys meanwhile (about a minute).')) return;
        t.disabled = true; t.textContent = 'Updating…';
        await api('/lib-update', { body: {} });
        return refresh();
      }
      if (t.id === 'gw-auto-proxy-all') {
        t.disabled = true; t.textContent = 'Finding proxies…';
        busy = true;
        try {
          const r = await api('/auto-proxy-all', { body: {} });
          const moved = [...(r.assigned || []), ...(r.upgraded || [])];
          const failed = r.failed || [];
          const SRC = { own: 'your proxy', free: 'free proxy' };
          const lines = [
            moved.length ? `${moved.length} Gmail${moved.length === 1 ? '' : 's'} got an address: ${moved.map((x) => `${x.email.split('@')[0]} → ${x.ip || x.proxy} (${SRC[x.source] || x.source})`).join(', ')}.` : '',
            r.kept ? `${r.kept} kept theirs.` : '',
            failed.length ? `${failed.length} still without one: ${failed[0].error}` : ''
          ].filter(Boolean);
          message(lines.join(' ') || 'Every Gmail already has its own address.', failed.length ? 'text-amber-300' : 'text-emerald-300');
        } finally { busy = false; }
        return refresh();
      }
      if (t.id === 'gw-add') {
        const email = el.querySelector('#gw-email').value.trim();
        const password = el.querySelector('#gw-pass').value;
        if (!email || !password) return message('Type the Gmail and its password.', 'text-amber-300');
        t.disabled = true; t.textContent = 'Starting…';
        await api('/accounts', { body: { email, password, ...readProxy(el, 'new') } });
        el._keep = { msg: { text: `Signing in ${email}…`, cls: 'info' } };
        addOpen = false;
        delete proxyDrafts['select|new'];
        delete proxyDrafts['custom|new'];
        return refresh();
      }
      if (!id) return;
      const act = t.dataset.act;
      if (act === 'node') {
        // To its line below; one that needs a sign-in gets its password box opened there.
        const acc = (data.accounts || []).find((a) => a.id === id);
        if (acc && !acc.proxyDead && (acc.state === 'signed_out' || acc.state === 'error') && !(acc.signIn && acc.signIn.state !== 'failed' && acc.signIn.state !== 'done')) signOpen = id;
        menuOpen = null;
        render();
        const rowEl = el.querySelector(`[data-row="${CSS.escape(id)}"]`);
        if (rowEl) {
          rowEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
          rowEl.classList.remove('gw-flash'); void rowEl.offsetWidth; rowEl.classList.add('gw-flash');
          setTimeout(() => rowEl.classList.remove('gw-flash'), 1700);
        }
        if (signOpen === id) el.querySelector(`[data-signpass="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
        return;
      }
      if (act === 'menu') { menuOpen = menuOpen === id ? null : id; render(); return; }
      menuOpen = null;
      if (act === 'code') {
        const code = (el.querySelector(`[data-code="${CSS.escape(id)}"]`) || {}).value || '';
        await api(`/accounts/${id}/code`, { body: { code } });
        delete codeDrafts[id];
      } else if (act === 'auto-proxy') {
        render();
        busy = true;
        message('Finding another address…', 'text-sky-300');
        try {
          const r = await api(`/accounts/${id}/auto-proxy`, { body: {} });
          message(`${r.email || 'Gmail'} now goes through ${r.source === 'own' ? 'your proxy' : 'a free proxy'} ${r.proxy}${r.ip ? ` (IP ${r.ip})` : ''}.`, 'text-emerald-300');
        } finally { busy = false; }
      } else if (act === 'use-pc') {
        render();
        busy = true;
        message("Switching to this PC's address…", 'text-sky-300');
        try { await api(`/accounts/${id}/proxy`, { body: { noProxy: true } }); } finally { busy = false; }
        message("Now on this PC's address. If Google signed it out, tap Sign in again.", 'text-emerald-300');
      } else if (act === 'proxy') { proxyEdit = proxyEdit === id ? null : id; render(); return; }
      else if (act === 'proxy-cancel') { proxyEdit = null; delete proxyDrafts[`select|${id}`]; delete proxyDrafts[`custom|${id}`]; render(); return; }
      else if (act === 'proxy-save') {
        t.disabled = true; t.textContent = 'Checking…';
        busy = true;
        try { await api(`/accounts/${id}/proxy`, { body: readProxy(el, id) }); } finally { busy = false; }
        proxyEdit = null;
        delete proxyDrafts[`select|${id}`]; delete proxyDrafts[`custom|${id}`];
        message('Proxy saved. The Gmail reconnects through it (its new IP shows on its line).', 'text-emerald-300');
      } else if (act === 'show') await api(`/accounts/${id}/show`, { body: {} });
      else if (act === 'cancel') await api(`/accounts/${id}/cancel`, { body: {} });
      else if (act === 'toggle') { render(); await api(`/accounts/${id}/enabled`, { body: { enabled: t.dataset.on !== '1' } }); }
      else if (act === 'remove') {
        render();
        const acc = (data.accounts || []).find((a) => a.id === id);
        if (!confirm(`Remove ${acc ? acc.email : 'this Gmail'} from the router?`)) return;
        await api(`/accounts/${id}`, { method: 'DELETE' });
      } else if (act === 'signin' || (act === 'retry' && !((signDrafts[id] || {}).pass))) {
        // Opens the password box right under this Gmail (it used to send you up to the Add form).
        if (act === 'retry' && t.dataset.addr) signDrafts[id] = { ...(signDrafts[id] || {}), addr: t.dataset.addr };
        signOpen = (act === 'signin' && signOpen === id) ? null : id;
        proxyEdit = null;
        render();
        const inp = el.querySelector(`[data-signpass="${CSS.escape(id)}"]`);
        if (inp) { inp.focus({ preventScroll: true }); inp.closest('.gw-extra')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
        return;
      } else if (act === 'addr') {
        signDrafts[id] = { ...(signDrafts[id] || {}), addr: t.dataset.addr };
        render();
        el.querySelector(`[data-signpass="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
        return;
      } else if (act === 'signin-close') {
        signOpen = null;
        render();
        return;
      } else if (act === 'signin-go' || act === 'retry') {
        const acc = (data.accounts || []).find((a) => a.id === id);
        const draft = signDrafts[id] = { ...(signDrafts[id] || {}), ...(t.dataset.addr ? { addr: t.dataset.addr } : {}) };
        if (act === 'signin-go') draft.pass = (el.querySelector(`[data-signpass="${CSS.escape(id)}"]`) || {}).value || draft.pass || '';
        if (!draft.pass) { message('Type the password.', 'text-amber-300'); el.querySelector(`[data-signpass="${CSS.escape(id)}"]`)?.focus(); return; }
        const addr = acc ? addrOf(acc) : 'keep';
        t.disabled = true; t.textContent = addr === 'auto' ? 'Finding a proxy…' : 'Starting…';
        busy = true;
        try { await api(`/accounts/${id}/signin`, { body: { password: draft.pass, address: addr } }); } finally { busy = false; }
        signOpen = null;
        message(`Signing in ${acc ? acc.email : ''}${addr === 'pc' ? " from this PC's address" : addr === 'auto' ? ' through another proxy' : ''}…`, 'text-sky-300');
      } else if (act === 'test') {
        t.disabled = true; t.textContent = 'Testing…';
        busy = true;
        try {
          const r = await api('/test', { body: { account: id } });
          message(`Answered in ${(r.ms / 1000).toFixed(1)} s: ${r.text}`, 'text-emerald-300');
        } finally { busy = false; }
      }
      refresh();
    } catch (err) {
      message(err.message, 'text-rose-300');
      t.disabled = false;
    }
  }

  function onInput(e) {
    const t = e.target;
    if (t.dataset && t.dataset.code) codeDrafts[t.dataset.code] = t.value;
    if (t.dataset && t.dataset.signpass) { signDrafts[t.dataset.signpass] = { ...(signDrafts[t.dataset.signpass] || {}), pass: t.value }; return; }
    if (t.dataset && (t.dataset.proxySelect || t.dataset.proxyCustom)) {
      const id = t.dataset.proxySelect || t.dataset.proxyCustom;
      proxyDrafts[`${t.dataset.proxySelect ? 'select' : 'custom'}|${id}`] = t.value;
      restoreProxyDrafts(el);
      return;
    }
    if ((t.id === 'gw-model' || t.id === 'gw-thinking') && e.type === 'change') {
      api('/settings', { body: t.id === 'gw-model' ? { model: t.value } : { thinking: t.value } })
        .then(() => { message(t.id === 'gw-model' ? 'Model saved.' : 'Thinking saved.', 'text-emerald-300'); refresh(); })
        .catch((err) => message(err.message, 'text-rose-300'));
      return;
    }
    if (t.id === 'gw-email' || t.id === 'gw-pass') el._keep = { ...(el._keep || {}), [t.id === 'gw-email' ? 'email' : 'pass']: t.value };
    if (t.id === 'gw-free' && e.type === 'change') {
      api('/settings', { body: { freeProxies: t.checked } })
        .then(() => { message(t.checked ? 'Free proxies fill in when your own run out.' : 'Only your own proxies are used now. Gmails on free proxies keep them until they stop working.', 'text-emerald-300'); refresh(); })
        .catch((err) => message(err.message, 'text-rose-300'));
    }
  }

  function build() {
    if (!document.getElementById('gw-style')) {
      const st = document.createElement('style');
      st.id = 'gw-style';
      st.textContent = STYLE;
      document.head.appendChild(st);
    }
    el = document.createElement('div');
    el.id = 'gemini-web-modal';
    el.className = 'fixed inset-0 z-[9999] flex items-center justify-center bg-black/70';
    el.innerHTML = `<div class="gw-panel">
      <div class="gw-head">
        <span class="gw-logo">${I.globe}</span>
        <div><div class="gw-title">Gemini Web Router</div>
          <div class="gw-sub">Spare Gmail accounts on gemini.google.com, used instead of or next to your API keys.</div></div>
        <span id="gw-pill" class="gw-pill" style="margin-left:auto">…</span>
        <button id="gw-close" class="gw-x" title="Close">${I.x}</button>
      </div>
      <div id="gw-body" class="gw-body"><div class="gw-card gw-muted" style="font-size:13px"><span class="gw-spin"></span>Loading the Gmails… (the first time can take a few seconds)</div></div>
    </div>`;
    el.addEventListener('click', (e) => { if (e.target === el) close(); else onClick(e); });
    el.addEventListener('input', onInput);
    el.addEventListener('change', onInput);
    // An option picked: leave the dropdown, so the redraw it held back can run.
    el.addEventListener('change', (e) => { if (e.target.tagName === 'SELECT') e.target.blur(); });
    el.addEventListener('focusout', (e) => { if (renderLater && e.target.tagName === 'SELECT') setTimeout(render, 0); });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { if (menuOpen) { menuOpen = null; render(); } else close(); }
      if (e.key === 'Enter' && e.target.dataset && e.target.dataset.code) el.querySelector(`[data-act="code"][data-id="${CSS.escape(e.target.dataset.code)}"]`)?.click();
      if (e.key === 'Enter' && (e.target.id === 'gw-pass' || e.target.id === 'gw-email')) el.querySelector('#gw-add')?.click();
      if (e.key === 'Enter' && e.target.dataset && e.target.dataset.signpass) el.querySelector(`[data-act="signin-go"][data-id="${CSS.escape(e.target.dataset.signpass)}"]`)?.click();
    });
    document.body.appendChild(el);
  }

  function open() {
    if (!el) build();
    el.style.display = '';
    refresh(true);
    clearInterval(timer);
    timer = setInterval(() => { if (!menuOpen) refresh(); }, 2000);
  }

  function close() {
    if (!el) return;
    el.style.display = 'none';
    clearInterval(timer);
    timer = null;
    menuOpen = null;
    document.dispatchEvent(new CustomEvent('gemini-web-closed')); // Settings › API Keys shows the new state
  }

  window.openGeminiWebModal = open;
  window.closeGeminiWebModal = close;
})();
