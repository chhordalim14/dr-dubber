// Festival scenes (Settings › Theme › Khmer festivals). While <html data-festival="…"> names
// a festival (studio-main.js, syncFestival), an illustrated Cambodian festival world comes alive:
//   • #fest-sky       full-width panoramic Cambodian sunset/night sky behind the header with swaying bunting;
//   • .fs-corner-tl   swaying Frangipani floral bouquet framing the top-left header corner;
//   • .fs-corner-br   swaying Frangipani floral bouquet framing the bottom-right corner;
//   • .fs-hero        bottom-left sanctuary beneath #app-rail: warm dusk glow, animated Khmer hostess
//                     holding her golden flower offering bowl, and rising golden sparkles;
//   • .fest-stage     in #preview-stage around the video frame (never inside the exported video):
//                     illustrated temple/river landscape, rising sky lanterns, shimmering water,
//                     fireflies, fireworks/candles, and swaying corner flower bouquets;
//   • .fs-medallion & .fest-greet  inside the empty video dropzone (hidden automatically once a video loads):
//                     brand crest medallion and an ornate Khmer golden parchment scroll banner.
// Everything has pointer-events: none and animates on transform and opacity only.
(function () {
  "use strict";
  const root = document.documentElement;
  const ART = "assets/festival/";
  const f = (n) => Math.round(n * 10) / 10;
  let gen = 0;

  // ── Silhouettes (path data, in a 200 × 100 box standing on y = 100) ────
  const tower = (cx, b, w, h) =>
    `M${f(cx - w)} ${b}V${f(b - h * 0.3)}C${f(cx - w)} ${f(b - h * 0.66)} ${f(cx - w * 0.4)} ${f(b - h * 0.9)} ${cx} ${f(b - h)}` +
    `C${f(cx + w * 0.4)} ${f(b - h * 0.9)} ${f(cx + w)} ${f(b - h * 0.66)} ${f(cx + w)} ${f(b - h * 0.3)}V${b}Z`;

  const tiers = (cx, b, w, h) => {
    let d = "";
    for (const t of [0.22, 0.42, 0.6, 0.76]) {
      const y = b - h * t;
      const half = w * (t < 0.3 ? 1 : 1 - (t - 0.3) * 0.9) - 1.2;
      d += `M${f(cx - half)} ${f(y)}h${f(half * 2)}v1.1h${f(-half * 2)}Z`;
    }
    return d;
  };

  const tip = (x, y, dir) => `M${x} ${y}l${dir * 7} -10l${dir * -2.5} 0Z`;
  const openings = (x0, y0, y1, n, gap, w) => {
    let d = "";
    for (let i = 0; i < n; i++) d += `M${x0 + i * gap} ${y1}V${y0}h${w}V${y1}Z`;
    return d;
  };

  const stupa = (cx, b, s) => {
    const p = (x, y) => `${f(cx + x * s)} ${f(b - y * s)}`;
    return (
      `M${p(-24, 0)}L${p(-24, 6)}L${p(24, 6)}L${p(24, 0)}Z` +
      `M${p(-18, 6)}L${p(-18, 12)}L${p(18, 12)}L${p(18, 6)}Z` +
      `M${p(-16, 12)}C${p(-16, 30)} ${p(-8, 38)} ${p(0, 40)}C${p(8, 38)} ${p(16, 30)} ${p(16, 12)}Z` +
      `M${p(-5, 40)}L${p(-5, 46)}L${p(5, 46)}L${p(5, 40)}Z` +
      `M${p(-4, 46)}L${p(0, 82)}L${p(4, 46)}Z`
    );
  };

  const LANDMARK = {
    angkor:
      "M0 100V88H6V84H194V88H200V100Z" + "M18 84V76H182V84Z" + "M44 76V67H156V76Z" +
      tower(100, 67, 13, 60) + tower(73, 76, 9.5, 40) + tower(127, 76, 9.5, 40) +
      tower(47, 84, 8, 28) + tower(153, 84, 8, 28) + tower(10, 88, 4, 12) + tower(190, 88, 4, 12) +
      "M99.3 8V1h1.4v7Z" + tiers(100, 67, 13, 60) + tiers(73, 76, 9.5, 40) + tiers(127, 76, 9.5, 40),
    pavilion:
      "M30 100V94H170V100Z" + "M42 94V72H158V94Z" + openings(50, 77, 94, 5, 22, 12) +
      "M28 72L54 58H146L172 72Z" + "M52 58L70 47H130L148 58Z" + "M68 47L84 38H116L132 47Z" + "M95 38L100 2L105 38Z" +
      tip(28, 72, -1) + tip(172, 72, 1) + tip(52, 58, -1) + tip(148, 58, 1) + tip(68, 47, -1) + tip(132, 47, 1),
    pagoda:
      "M6 100V95H150V100Z" + "M20 95V70H136V95Z" + openings(30, 76, 95, 5, 21, 11) +
      "M6 70L40 48H116L150 70Z" + "M38 48L58 34H98L118 48Z" + "M75 34L78 18L81 34Z" +
      tip(6, 70, -1) + tip(150, 70, 1) + tip(38, 48, -1) + tip(118, 48, 1) + stupa(178, 100, 0.95),
    stupas: stupa(100, 100, 1.18) + stupa(42, 100, 0.62) + stupa(158, 100, 0.62),
    monument:
      "M100 4C103 10 104 14 104 18H96C96 14 97 10 100 4Z" + "M93 20H107L109 28H91Z" + "M88 30H112L114 40H86Z" +
      "M82 42H118L120 54H80Z" + "M76 56H124L126 70H74Z" + "M86 72H114V84H86Z" + "M74 72H80V84H74ZM120 72H126V84H120Z" +
      "M68 86H132V92H68Z" + "M58 94H142V100H58Z",
  };

  const LIGHTS = {
    pavilion:
      `<path d="${openings(50, 77, 94, 5, 22, 12)}" class="fs-window"/>` +
      `<path d="M28 72L54 58H146L172 72M52 58L70 47H130L148 58M68 47L84 38H116L132 47M42 94H158" class="fs-bulbs"/>`,
    pagoda: `<path d="${openings(30, 76, 95, 5, 21, 11)}" class="fs-window"/>`,
  };

  function palm(x, b, h, r) {
    const lean = h * 0.05;
    const top = b - h;
    const tx = x + lean;
    let d = `M${f(x - 1.8)} ${b}Q${f(x + lean * 0.3)} ${f(b - h * 0.5)} ${f(tx - 0.9)} ${f(top)}L${f(tx + 0.9)} ${f(top)}Q${f(x + lean * 0.3 + 2)} ${f(b - h * 0.5)} ${f(x + 1.8)} ${b}Z`;
    const n = 26;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 - Math.PI / 2;
      const ro = r * (i % 2 ? 0.86 : 1) * (Math.sin(a) > 0.35 ? 0.78 : 1);
      const a2 = a + Math.PI / n;
      d += `${i ? "L" : "M"}${f(tx + Math.cos(a) * ro)} ${f(top + Math.sin(a) * ro)}L${f(tx + Math.cos(a2) * r * 0.62)} ${f(top + Math.sin(a2) * r * 0.62)}`;
    }
    return d + "Z";
  }

  function treeline(w, b, h, seed) {
    let d = `M0 ${b}L0 ${f(b - h * 0.5)}`;
    let x = 0;
    let i = 0;
    while (x < w) {
      const s = 10 + 8 * Math.abs(Math.sin((i + seed) * 1.7));
      const top = b - h * (0.55 + 0.45 * Math.abs(Math.sin((i + seed) * 2.3)));
      d += `Q${f(x + s / 2)} ${f(top - h * 0.25)} ${f(x + s)} ${f(b - h * (0.45 + 0.2 * Math.abs(Math.cos((i + seed) * 1.3))))}`;
      x += s;
      i++;
    }
    return d + `L${f(x)} ${b}Z`;
  }

  function hills(w, b, h, seed) {
    let d = `M0 ${b}L0 ${f(b - h * 0.6)}`;
    const n = 7;
    for (let i = 0; i < n; i++) {
      const x0 = (w / n) * i;
      const x1 = (w / n) * (i + 1);
      const peak = b - h * (0.55 + 0.45 * Math.abs(Math.sin((i + seed) * 1.9)));
      d += `Q${f((x0 + x1) / 2)} ${f(peak - h * 0.3)} ${f(x1)} ${f(b - h * (0.4 + 0.3 * Math.abs(Math.cos((i + seed) * 2.7))))}`;
    }
    return d + `L${w} ${b}Z`;
  }

  function tufts(points) {
    return points.map(([x, y, s]) => `M${x} ${y}q${f(1.5 * s)} ${f(-7 * s)} ${f(2.5 * s)} 0q${f(1.6 * s)} ${f(-10 * s)} ${f(3 * s)} 0q${f(1.4 * s)} ${f(-6 * s)} ${f(2.6 * s)} 0Z`).join("");
  }

  const CLOUD = "M8 40C2 40 0 34 4 30C2 22 12 18 18 22C20 12 34 8 42 16C48 6 66 8 68 20C76 16 88 22 86 32C94 32 96 40 88 40Z";

  // ── Shared paints ───────────────────────────────────────────────────────
  const stop = (o, c, a) => `<stop offset="${o}" style="stop-color:${c}${a == null ? "" : `;stop-opacity:${a}`}"/>`;
  const DEFS =
    `<svg class="fs-defs" width="0" height="0" aria-hidden="true" focusable="false"><defs>` +
    `<linearGradient id="fsd-land" x1="0" y1="0" x2="0" y2="1">${stop(0, "var(--fs-ink-lit)")}${stop(0.7, "var(--fs-ink)")}${stop(1, "var(--fs-ink)")}</linearGradient>` +
    `<linearGradient id="fsd-far" x1="0" y1="0" x2="0" y2="1">${stop(0, "var(--fs-haze)")}${stop(1, "var(--fs-ink-far)")}</linearGradient>` +
    `<linearGradient id="fsd-near" x1="0" y1="0" x2="0" y2="1">${stop(0, "var(--fs-ink)")}${stop(0.35, "var(--fs-ink-near)")}${stop(1, "var(--fs-ink-near)")}</linearGradient>` +
    `<linearGradient id="fsd-palm" x1="0" y1="0" x2="1" y2="1">${stop(0, "var(--fs-ink-lit)")}${stop(0.6, "var(--fs-ink)")}</linearGradient>` +
    `<linearGradient id="fsd-cloud" x1="0" y1="0" x2="0" y2="1">${stop(0, "var(--fs-cloud)", 0.95)}${stop(1, "var(--fs-cloud)", 0.25)}</linearGradient>` +
    `<radialGradient id="fsd-frang" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="20">${stop(0, "#fbbf24")}${stop(0.42, "#fff3cf")}${stop(1, "#fffdf8")}</radialGradient>` +
    `<linearGradient id="fsd-lotus" x1="0" y1="1" x2="0" y2="0">${stop(0, "#be185d")}${stop(0.55, "#f472b6")}${stop(1, "#fde2ef")}</linearGradient>` +
    `<linearGradient id="fsd-leaf" x1="0" y1="0" x2="1" y2="1">${stop(0, "#4c9a5a")}${stop(1, "#1b4a2b")}</linearGradient>` +
    `<linearGradient id="fsd-gold" x1="0" y1="0" x2="0" y2="1">${stop(0, "#fff1a8")}${stop(0.5, "#f5b82e")}${stop(1, "#b7680a")}</linearGradient>` +
    `<linearGradient id="fsd-silver" x1="0" y1="0" x2="1" y2="0">${stop(0, "#8b93a1")}${stop(0.5, "#f5f6f8")}${stop(1, "#8b93a1")}</linearGradient>` +
    `<pattern id="fsd-krama" width="6" height="6" patternUnits="userSpaceOnUse"><rect width="6" height="6" fill="#dc2626"/><rect width="3" height="3" fill="#fff"/><rect x="3" y="3" width="3" height="3" fill="#fff"/></pattern>` +
    `<pattern id="fsd-silk" width="7" height="7" patternUnits="userSpaceOnUse"><path d="M3.5 0.6L6.4 3.5L3.5 6.4L0.6 3.5Z" fill="none" stroke="#fcd34d" stroke-width=".7" opacity=".7"/></pattern>` +
    `</defs></svg>`;

  // ── Flowers ─────────────────────────────────────────────────────────────
  const PETAL = "M0 0C7 -3 18 -11 12.4 -19.6C6 -22 -2.4 -12.4 0 0Z";
  const frangipani = (cx, cy, r, rot) =>
    `<g transform="translate(${cx} ${cy}) rotate(${rot}) scale(${f(r / 20)})">` +
    [0, 72, 144, 216, 288].map((a) => `<path d="${PETAL}" transform="rotate(${a})" fill="url(#fsd-frang)" stroke="#e9d7a6" stroke-width=".6"/>`).join("") +
    `<circle r="2.6" fill="#f59e0b"/></g>`;

  const lotus = (cx, cy, s) =>
    `<g transform="translate(${cx} ${cy}) scale(${s})">` +
    `<ellipse cx="0" cy="4" rx="27" ry="5.5" fill="url(#fsd-leaf)"/>` +
    `<path d="M0 2C-14 0-24-8-26-18C-14-16-4-8 0 2ZM0 2C14 0 24-8 26-18C14-16 4-8 0 2Z" fill="url(#fsd-lotus)" opacity=".9"/>` +
    `<path d="M0 2C-10-4-13-14-11-26C-4-20 0-10 0 2ZM0 2C10-4 13-14 11-26C4-20 0-10 0 2Z" fill="url(#fsd-lotus)" stroke="#fbcfe8" stroke-width=".5"/>` +
    `<path d="M0-30C7-21 7-6 0 2C-7-6-7-21 0-30Z" fill="url(#fsd-lotus)" stroke="#fde2ef" stroke-width=".6"/></g>`;

  const rumdul = (cx, cy, s) =>
    `<g transform="translate(${cx} ${cy}) scale(${s})">` +
    [0, 60, 120, 180, 240, 300]
      .map((a) => `<path d="M0 0C5 -4 6 -12 0 -20C-6 -12 -5 -4 0 0Z" transform="rotate(${a})" fill="#fff3c4" stroke="#e1bd62" stroke-width=".8"/>`)
      .join("") +
    `<circle r="3" fill="#c2780c"/></g>`;

  const leaf = (x, y, rot, s) =>
    `<g transform="translate(${x} ${y}) rotate(${rot}) scale(${s})"><path d="M0 0C10 -7 30 -7 46 0C30 7 10 7 0 0Z" fill="url(#fsd-leaf)"/><path d="M2 0H42" stroke="#9fd3a8" stroke-width=".6" opacity=".6"/></g>`;

  function cluster(kind) {
    let art = leaf(10, 96, -40, 1.5) + leaf(30, 104, -15, 1.4) + leaf(4, 70, -70, 1.2) + leaf(60, 106, 5, 1.1) + leaf(84, 108, -8, 0.9);
    if (kind === "frangipani") art += frangipani(30, 78, 22, 10) + frangipani(68, 92, 17, -20) + frangipani(16, 46, 14, 40) + frangipani(98, 100, 11, 5);
    else if (kind === "lotus") art += lotus(40, 92, 1.3) + lotus(96, 102, 0.8) + `<path d="M120 104C112 92 112 80 118 72C124 80 124 92 120 104Z" fill="url(#fsd-lotus)"/>`;
    else if (kind === "rumdul") art += rumdul(28, 76, 1.5) + rumdul(62, 92, 1.15) + rumdul(14, 46, 1) + rumdul(92, 102, 0.85);
    return `<svg viewBox="0 0 160 110" preserveAspectRatio="xMinYMax meet">${art}</svg>`;
  }

  // ── Decorations ─────────────────────────────────────────────────────────
  function bunting(colors, sag = 34) {
    const n = 22;
    let flags = "";
    for (let i = 1; i < n; i++) {
      const t = i / n;
      const x = 600 * t;
      const y = (1 - t) * (1 - t) * 4 + 2 * (1 - t) * t * sag + t * t * 2;
      flags += `<path d="M${f(x - 9)} ${f(y)}L${f(x + 9)} ${f(y)}L${f(x)} ${f(y + 19)}Z" fill="${colors[i % colors.length]}"/><path d="M${f(x - 9)} ${f(y)}L${f(x)} ${f(y + 19)}L${f(x - 2)} ${f(y)}Z" fill="#fff" opacity=".2"/>`;
    }
    return `<svg viewBox="0 0 600 52" preserveAspectRatio="none"><path d="M0 4Q300 ${f(sag * 1.9)} 600 2" fill="none" stroke="#fde68a" stroke-opacity=".75" stroke-width="1.5"/>${flags}</svg>`;
  }

  const khFlag = () =>
    `<rect width="60" height="10" fill="#032ea1"/><rect y="10" width="60" height="20" fill="#e00025"/><rect y="30" width="60" height="10" fill="#032ea1"/>` +
    `<path d="${LANDMARK.angkor}" transform="translate(20 15.5) scale(.1)" fill="#fff" fill-rule="evenodd"/>`;

  const flagPole = () =>
    `<svg viewBox="0 0 70 120" preserveAspectRatio="xMidYMax meet"><rect x="3" y="2" width="2.6" height="118" rx="1.3" fill="url(#fsd-gold)"/><circle cx="4.3" cy="2.5" r="3" fill="#f5d76e"/><g transform="translate(6 6)"><g class="fs-wave">${khFlag()}</g></g></svg>`;

  function tung(id, colors) {
    const stops = colors.map((c, i) => `<stop offset="${f(i / colors.length)}" stop-color="${c}"/><stop offset="${f((i + 1) / colors.length)}" stop-color="${c}"/>`).join("");
    return (
      `<svg viewBox="0 0 34 130" preserveAspectRatio="xMidYMax meet"><defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">${stops}</linearGradient></defs>` +
      `<rect x="2" y="0" width="2.4" height="130" rx="1.2" fill="url(#fsd-gold)"/>` +
      `<path d="M4.4 6H26C30 28 22 48 28 70C32 90 24 100 21 112L16 102L10 110C8 92 12 72 6 52C4 36 6 20 4.4 6Z" fill="url(#${id})" stroke="#fff" stroke-opacity=".35" stroke-width=".6"/></svg>`
    );
  }

  // ── Characters (fallback SVG when <id>-character.webp is absent) ────────
  function chibi(o) {
    const skin = "#e9b68e";
    const shade = "#cf966b";
    const hair = "#1f120c";
    const ink = "#3a1f14";
    const h = o.hands;
    const cloth = (id, c) =>
      `<linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1">${stop(0, `color-mix(in srgb, ${c} 72%, #fff)`)}${stop(0.55, c)}${stop(1, `color-mix(in srgb, ${c} 72%, #000)`)}</linearGradient>`;
    const line = `stroke="${ink}" stroke-width="1.3" stroke-linejoin="round"`;
    let s =
      `<svg viewBox="0 0 120 196" preserveAspectRatio="xMidYMax meet"><defs>` +
      cloth("fsc-top", o.top) + cloth("fsc-skirt", o.skirt) + cloth("fsc-sash", o.sash || o.top) +
      `<radialGradient id="fsc-skin" cx=".4" cy=".35" r=".75">${stop(0, "#f6cfaa")}${stop(1, skin)}</radialGradient>` +
      `</defs>`;
    s += `<ellipse cx="60" cy="186" rx="34" ry="6" fill="#000" opacity=".28"/>`;
    if (o.prop === "oar") s += `<path d="M24 74L98 154" stroke="#6b3f1c" stroke-width="5.5" stroke-linecap="round"/><path d="M24 74L98 154" stroke="#a7713a" stroke-width="3" stroke-linecap="round"/><ellipse cx="101" cy="160" rx="6" ry="16" transform="rotate(-42 101 160)" fill="#a7713a" ${line}/>`;
    s += `<circle cx="60" cy="48" r="34" fill="${hair}" ${line}/>`;
    if (o.girl) s += `<circle cx="60" cy="14" r="13" fill="${hair}" ${line}/><path d="M28 50C24 70 30 84 38 88L42 60Z M92 50C96 70 90 84 82 88L78 60Z" fill="${hair}"/>`;
    if (o.girl) {
      s += `<ellipse cx="50" cy="181" rx="8" ry="4" fill="${shade}" ${line}/><ellipse cx="70" cy="181" rx="8" ry="4" fill="${shade}" ${line}/>`;
      s += `<path d="M34 122H86L94 176Q60 184 26 176Z" fill="url(#fsc-skirt)" ${line}/>`;
      if (o.silk) s += `<path d="M34 122H86L94 176Q60 184 26 176Z" fill="url(#fsd-silk)"/><path d="M27 170Q60 178 93 170" stroke="#fcd34d" stroke-width="2.4" fill="none"/>`;
      s += `<path d="M60 124L60 178M49 124L44 177M71 124L76 177" stroke="${o.trim}" stroke-width="1.3" opacity=".55"/>`;
    } else {
      s += `<rect x="43" y="148" width="10" height="26" rx="4" fill="url(#fsc-skin)" ${line}/><rect x="67" y="148" width="10" height="26" rx="4" fill="url(#fsc-skin)" ${line}/>`;
      s += `<ellipse cx="47" cy="178" rx="8.5" ry="4.2" fill="#3b2a22" ${line}/><ellipse cx="73" cy="178" rx="8.5" ry="4.2" fill="#3b2a22" ${line}/>`;
      s += `<path d="M36 122H84L86 152H64L60 134L56 152H34Z" fill="url(#fsc-skirt)" ${line}/>`;
    }
    s += `<rect x="33" y="117" width="54" height="7" rx="2" fill="${o.belt === "gold" ? "url(#fsd-gold)" : o.belt}" ${line}/>`;
    s += `<path d="M38 88Q60 80 82 88L86 122H34Z" fill="url(#fsc-top)" ${line}/>`;
    if (o.sash) s += `<path d="M40 87L51 84L86 118L84 125Z" fill="url(#fsc-sash)" ${line}/>`;
    if (o.necklace) s += `<path d="M50 86Q60 96 70 86" stroke="url(#fsd-gold)" stroke-width="2.6" fill="none"/><circle cx="60" cy="93" r="2.4" fill="url(#fsd-gold)"/>`;
    s += `<rect x="55" y="77" width="10" height="9" rx="3" fill="${shade}"/>`;
    if (o.krama) s += `<path d="M42 84Q60 96 78 84L80 91Q60 103 40 91Z" fill="url(#fsd-krama)" ${line}/><path d="M68 92L76 116L66 116L62 96Z" fill="url(#fsd-krama)" ${line}/>`;
    s += `<circle cx="60" cy="52" r="29" fill="url(#fsc-skin)" ${line}/>`;
    s += o.girl
      ? `<path d="M31 50C29 26 46 16 60 16C76 16 92 26 89 50C84 38 74 30 62 31C52 31 40 38 31 50Z" fill="${hair}" ${line}/>`
      : `<path d="M30 50C28 24 46 14 60 14C78 14 93 26 90 50L84 40L80 46L74 36L66 42L60 33L52 41L46 35L40 44L36 39Z" fill="${hair}" ${line}/>`;
    s += `<path d="M40 30Q52 20 68 22" stroke="#fff" stroke-width="2.4" fill="none" stroke-linecap="round" opacity=".22"/>`;
    if (o.girl) s += `<path d="M52 8Q60 3 68 8" stroke="#fff" stroke-width="2" fill="none" stroke-linecap="round" opacity=".2"/>`;
    if (o.hairFlower) s += frangipani(84, 28, 10, 20) + frangipani(54, 8, 6, -10) + frangipani(68, 6, 5.5, 30);
    if (o.earrings) s += `<circle cx="31.5" cy="62" r="2.2" fill="url(#fsd-gold)"/><circle cx="88.5" cy="62" r="2.2" fill="url(#fsd-gold)"/>`;
    s += `<g class="fs-eyes"><ellipse cx="48" cy="57" rx="4.8" ry="6.2" fill="#2a160c"/><ellipse cx="72" cy="57" rx="4.8" ry="6.2" fill="#2a160c"/>` +
      `<ellipse cx="48" cy="59" rx="3" ry="3.4" fill="#5b3420"/><ellipse cx="72" cy="59" rx="3" ry="3.4" fill="#5b3420"/>` +
      `<circle cx="49.8" cy="54.4" r="2" fill="#fff"/><circle cx="73.8" cy="54.4" r="2" fill="#fff"/><circle cx="46.6" cy="60" r=".9" fill="#fff"/><circle cx="70.6" cy="60" r=".9" fill="#fff"/></g>`;
    if (o.girl) s += `<path d="M42.6 52.4L41 50.6M53.4 52.4L55 50.6M66.6 52.4L65 50.6M77.4 52.4L79 50.6" stroke="#2a160c" stroke-width="1.2" stroke-linecap="round"/>`;
    s += `<path d="M43 46.5Q48 43.5 53 46.5M67 46.5Q72 43.5 77 46.5" stroke="${hair}" stroke-width="1.6" fill="none" stroke-linecap="round"/>`;
    s += `<ellipse cx="41" cy="66" rx="5" ry="3" fill="#f87171" opacity=".38"/><ellipse cx="79" cy="66" rx="5" ry="3" fill="#f87171" opacity=".38"/>`;
    s += `<path d="M59 63.5Q60 64.6 61 63.5" stroke="${shade}" stroke-width="1.2" fill="none" stroke-linecap="round"/>`;
    s += `<path d="M55 68.5Q60 73.5 65 68.5Q60 70.6 55 68.5Z" fill="#c2413b" stroke="#7a2e1a" stroke-width="1" stroke-linejoin="round"/>`;
    const arms = `M41 92Q31 106 ${h[0]} ${h[1]}M79 92Q89 106 ${h[2]} ${h[3]}`;
    s += `<path d="${arms}" stroke="${ink}" stroke-width="10.6" fill="none" stroke-linecap="round"/><path d="${arms}" stroke="${skin}" stroke-width="8" fill="none" stroke-linecap="round"/>`;
    s += `<path d="M41 90Q37 96 36.5 100M79 90Q83 96 83.5 100" stroke="${ink}" stroke-width="13.4" fill="none" stroke-linecap="round"/><path d="M41 90Q37 96 36.5 100M79 90Q83 96 83.5 100" stroke="url(#fsc-top)" stroke-width="11" fill="none" stroke-linecap="round"/>`;
    if (o.prop === "bowl") {
      s += `<path d="M54 120H66L64 112H56Z" fill="url(#fsd-gold)" ${line}/><path d="M42 101H78Q76 114 60 114Q44 114 42 101Z" fill="url(#fsd-gold)" ${line}/><ellipse cx="60" cy="101" rx="18" ry="3.5" fill="#fcd34d" ${line}/>`;
      s += `<circle cx="44" cy="97" r="3.2" fill="#f43f5e"/><circle cx="76" cy="97" r="3.2" fill="#22c55e"/><circle cx="53" cy="94" r="2.6" fill="#fb923c"/>`;
      s += frangipani(50, 96, 6.5, 0) + frangipani(70, 96, 6.5, 30) + frangipani(60, 90, 7.5, 15);
    } else if (o.prop === "tiffin") {
      s += `<path d="M50 100Q60 82 70 100" stroke="#6b7280" stroke-width="2.8" fill="none"/>`;
      s += `<rect x="47" y="100" width="26" height="10" rx="2" fill="url(#fsd-silver)" ${line}/><rect x="47" y="111" width="26" height="10" rx="2" fill="url(#fsd-silver)" ${line}/><rect x="47" y="122" width="26" height="10" rx="2" fill="url(#fsd-silver)" ${line}/>`;
    } else if (o.prop === "lotus") {
      s += `<rect x="64" y="70" width="3" height="34" rx="1.2" fill="#fff7e0" stroke="${ink}" stroke-width=".8"/><circle cx="65.5" cy="64" r="7" fill="#fde68a" opacity=".35"/><g class="fs-flame"><ellipse cx="65.5" cy="65" rx="2.6" ry="5" fill="#fbbf24"/><ellipse cx="65.5" cy="66.5" rx="1.2" ry="2.4" fill="#fff"/></g>`;
      s += `<path d="M56 76C63 84 63 96 56 102C49 96 49 84 56 76Z" fill="url(#fsd-lotus)" ${line}/><path d="M56 102C49 100 45 94 45 86C51 90 55 95 56 102ZM56 102C63 100 67 94 67 86C61 90 57 95 56 102Z" fill="#ec4899" ${line}/>`;
    } else if (o.prop === "flag") {
      s += `<path d="M70 110L98 40" stroke="url(#fsd-gold)" stroke-width="2.8" stroke-linecap="round"/>`;
      s += `<g transform="translate(97 39) rotate(-6) scale(.55)"><g class="fs-wave">${khFlag()}</g></g>`;
    }
    s += `<circle cx="${h[0]}" cy="${h[1]}" r="5" fill="${skin}" ${line}/><circle cx="${h[2]}" cy="${h[3]}" r="5" fill="${skin}" ${line}/>`;
    return s + `</svg>`;
  }

  // ── The 5 Cambodian festivals ──────────────────────────────────────────
  const SCENES = {
    newyear: {
      landmark: "angkor",
      greet: "សូមចូលរួមទស្សនា",
      sub: "ជាមួយ DR Dubber · សួស្តីឆ្នាំថ្មី",
      flowers: "frangipani",
      sun: true,
      rays: true,
      water: true,
      clouds: 3,
      bunting: ["#e11d48", "#f59e0b", "#16a34a", "#3b82f6", "#ec4899", "#fde047"],
      lanterns: 14,
      bokeh: 8,
      fireflies: 10,
      stars: 20,
      char: { girl: true, hairFlower: true, earrings: true, necklace: true, silk: true, top: "#fde68a", sash: "#db2777", skirt: "#be185d", trim: "#fcd34d", belt: "gold", prop: "bowl", hands: [45, 106, 75, 106] },
    },
    water: {
      landmark: "pavilion",
      greet: "រីករាយពិធីបុណ្យអុំទូក",
      sub: "ជាមួយ DR Dubber · អកអំបុក សំពះព្រះខែ",
      flowers: "lotus",
      water: true,
      boats: true,
      bokeh: 9,
      clouds: 2,
      lanterns: 10,
      fireworks: ["#fbbf24", "#f472b6", "#38bdf8"],
      stars: 22,
      char: { girl: false, krama: true, top: "#f8fafc", skirt: "#1e3a8a", trim: "#93c5fd", belt: "#7c2d12", prop: "oar", hands: [48, 104, 74, 124] },
    },
    pchumben: {
      landmark: "pagoda",
      greet: "បុណ្យភ្ជុំបិណ្ឌ",
      sub: "ជាមួយ DR Dubber · ឧទ្ទិសកុសលដល់ដូនតា",
      flowers: "lotus",
      sun: true,
      rays: true,
      water: true,
      clouds: 3,
      lanterns: 8,
      tung: [["#dc2626", "#facc15", "#2563eb", "#f8fafc", "#16a34a"], ["#f59e0b", "#dc2626", "#f8fafc", "#2563eb"]],
      candles: 6,
      fireflies: 8,
      smoke: true,
      char: { girl: true, top: "#fbf8f2", sash: "#e7e2d6", skirt: "#262019", trim: "#6b5e4a", belt: "gold", prop: "tiffin", hands: [51, 98, 69, 98] },
    },
    visak: {
      landmark: "stupas",
      greet: "បុណ្យវិសាខបូជា",
      sub: "ជាមួយ DR Dubber · បូជាព្រះរតនត្រ័យ",
      flowers: "lotus",
      moon: true,
      water: true,
      bokeh: 8,
      clouds: 2,
      lanterns: 8,
      candles: 6,
      stars: 26,
      fireflies: 12,
      char: { girl: true, top: "#fbf8f2", sash: "#f1ede4", skirt: "#f5efe2", trim: "#c8b991", belt: "gold", prop: "lotus", hands: [56, 104, 64, 104] },
    },
    independence: {
      landmark: "monument",
      greet: "ទិវាឯករាជ្យជាតិ",
      sub: "ជាមួយ DR Dubber · ៩ វិច្ឆិកា",
      flowers: "rumdul",
      water: true,
      flags: 3,
      bunting: ["#032ea1", "#e00025", "#f59e0b", "#032ea1", "#ffffff", "#e00025"],
      clouds: 2,
      bokeh: 7,
      fireworks: ["#e00025", "#ffffff", "#3b6cf6", "#fbbf24"],
      stars: 20,
      char: { girl: false, top: "#f8fafc", skirt: "#1e3a8a", trim: "#93c5fd", belt: "#1e293b", prop: "flag", hands: [46, 112, 70, 110] },
    },
  };

  const el = (cls, html, style) => {
    const e = document.createElement("div");
    e.className = cls;
    if (html) e.innerHTML = html;
    if (style) e.style.cssText = style;
    e.setAttribute("aria-hidden", "true");
    return e;
  };
  const svg = (inner, viewBox, aspect) => `<svg viewBox="${viewBox}" preserveAspectRatio="${aspect || "xMidYMax meet"}">${inner}</svg>`;
  const rnd = (i, k) => Math.abs(Math.sin(i * 12.9898 + k * 78.233)) % 1;

  const landmark = (name, far) =>
    svg(
      `<path d="${LANDMARK[name]}" fill-rule="evenodd" fill="url(#${far ? "fsd-far" : "fsd-land"})"${far ? "" : ` class="fs-rim"`}/>` + (far ? "" : LIGHTS[name] || ""),
      "0 0 200 100",
    );
  const palmSvg = (h, r, vbh) => svg(`<path d="${palm(20, vbh, h, r)}" fill="url(#fsd-palm)"/>`, `0 0 40 ${vbh}`);
  const cloud = () => svg(`<path d="${CLOUD}" fill="url(#fsd-cloud)"/>`, "0 0 96 44", "xMidYMid meet");

  function stars(box, n, ux, uy, w, h) {
    for (let k = 0; k < 2; k++) {
      const dots = [];
      for (let i = k; i < n; i += 2) dots.push(`${f(rnd(i, 4) * w)}${ux} ${f(2 + rnd(i, 5) * h)}${uy} 0 ${rnd(i, 6) > 0.7 ? 1 : 0.5}px #fff`);
      box.appendChild(el(`fs-stars fs-stars--${k + 1}`, "", `box-shadow:${dots.join(",")}`));
    }
  }

  function fireworkBg(colors, i) {
    const a = colors[i % colors.length];
    const b = colors[(i + 1) % colors.length];
    return `background:repeating-conic-gradient(from ${i * 7}deg, ${a} 0 2deg, transparent 2deg 12deg),repeating-conic-gradient(from ${i * 7 + 6}deg, ${b} 0 1.4deg, transparent 1.4deg 12deg)`;
  }

  // ── Full-width panoramic header sky + swaying festive bunting ──────────
  function buildSky(sc) {
    const sky = el("fest-sky");
    sky.id = "fest-sky";
    if (sc.stars) stars(sky, Math.round(sc.stars * 0.8), "vw", "px", 100, 38);
    sky.appendChild(el("fs-sun", "", "left:55%"));
    if (sc.sun) sky.appendChild(el("fs-sundisk", "", "left:55%;bottom:14px;width:28px;height:28px;margin-left:-14px"));
    if (sc.moon) sky.appendChild(el("fs-moon", "", "left:62%;top:11px;width:22px;height:22px"));
    sky.appendChild(el("fs-far", svg(`<path d="${hills(1600, 30, 22, 3)}" fill="url(#fsd-far)"/>`, "0 0 1600 30", "none")));
    sky.appendChild(el("fs-landmark", landmark(sc.landmark), "left:55%"));
    [["left:38%", 46, 12], ["left:41.5%", 34, 9], ["left:67%", 44, 11], ["left:71%", 36, 9]].forEach(([pos, h, r]) => {
      sky.appendChild(el("fs-palm fs-palm--hdr", palmSvg(h, r, 60), `${pos};bottom:0;width:30px;height:52px`));
    });
    if (sc.bunting) {
      sky.appendChild(el("fs-bunting fs-bunting--hdr", bunting(sc.bunting, 26)));
    }
    for (let i = 0; i < 6; i++) {
      sky.appendChild(el("fs-hdr-ember", "", `left:${f(32 + i * 9 + rnd(i, 2) * 5)}%;animation-delay:-${f(i * 1.4)}s`));
    }
    return sky;
  }

  // ── Corner floral bouquets & bottom-left Khmer festival hostess ─────────
  function buildCornersAndHero(sc) {
    const frag = document.createDocumentFragment();
    frag.appendChild(el("fs-corner-tl", cluster(sc.flowers)));

    const hero = el("fs-hero");
    hero.appendChild(el("fs-hero-glow"));
    hero.appendChild(el("fs-hero-bloom", cluster(sc.flowers)));
    hero.appendChild(el("fs-hero-char", chibi(sc.char)));
    for (let i = 0; i < 7; i++) {
      hero.appendChild(
        el(
          "fs-hero-spark",
          "",
          `left:${f(38 + rnd(i, 21) * 44)}%;bottom:${f(34 + rnd(i, 22) * 20)}%;animation-duration:${f(3.6 + rnd(i, 23) * 2.6)}s;animation-delay:-${f(rnd(i, 24) * 5)}s`,
        ),
      );
    }
    frag.appendChild(hero);
    return frag;
  }

  // ── Around the video frame (positions in cqh: the stage's height) ──────
  function buildStage(sc) {
    const st = el("fest-stage" + (sc.water ? " fest-stage--water" : ""));
    if (sc.stars) stars(st, sc.stars, "cqw", "cqh", 100, 46);
    st.appendChild(el("fs-sun fs-sun--stage", "", "right:12cqh"));
    if (sc.rays) st.appendChild(el("fs-rays", "", "right:-20cqh;bottom:-28cqh;width:144cqh;height:144cqh"));
    if (sc.sun) st.appendChild(el("fs-sundisk", "", "right:44cqh;bottom:36cqh;width:16cqh;height:16cqh"));
    if (sc.moon) st.appendChild(el("fs-moon", "", "right:16cqh;top:9cqh;width:22cqh;height:22cqh"));
    for (let i = 0; i < (sc.clouds || 0); i++) st.appendChild(el("fs-cloud", cloud(), `${i % 2 ? "right" : "left"}:${[6, 22, 52][i]}cqh;top:${[8, 14, 24][i]}cqh;width:${[34, 44, 26][i]}cqh;aspect-ratio:96/44;animation-delay:-${i * 11}s`));
    if (sc.bunting) {
      st.appendChild(el("fs-bunting fs-bunting--stage", bunting(sc.bunting), "left:-2cqh"));
      st.appendChild(el("fs-bunting fs-bunting--stage fs-bunting--2", bunting(sc.bunting.slice().reverse()), "right:-2cqh"));
    }
    if (sc.fireworks) for (let i = 0; i < 4; i++) st.appendChild(el("fs-fw", "", `${i % 2 ? "right" : "left"}:${[10, 24, 30, 8][i]}cqh;top:${[8, 14, 22, 30][i]}cqh;--fw-r:${[11, 8, 9, 7][i]}cqh;${fireworkBg(sc.fireworks, i)};animation-delay:-${f(i * 1.25)}s`));
    st.appendChild(el("fs-far fs-far--stage", svg(`<path d="${hills(1200, 40, 30, 5)}" fill="url(#fsd-far)" opacity=".75"/><path d="${treeline(1200, 40, 18, 7)}" fill="url(#fsd-far)"/>`, "0 0 1200 40", "none")));
    st.appendChild(el("fs-landmark fs-landmark--left", landmark(sc.landmark, true)));
    st.appendChild(el("fs-landmark fs-landmark--right", landmark(sc.landmark)));
    [["left:3cqh", 58, 14], ["left:64cqh", 44, 11], ["right:4cqh", 62, 15], ["right:86cqh", 40, 10]].forEach(([pos, h, r]) => {
      st.appendChild(el("fs-palm fs-palm--stage", palmSvg(h, r, 80), `${pos};height:${f(h * 0.85)}cqh`));
    });
    if (sc.water) {
      st.appendChild(el("fs-water"));
      st.appendChild(el("fs-reflect", landmark(sc.landmark)));
      st.appendChild(el("fs-water fs-water--shine"));
    }
    if (sc.boats) for (let i = 0; i < 2; i++) st.appendChild(el("fs-boat", `<svg viewBox="0 0 120 30" preserveAspectRatio="xMidYMax meet"><path d="M2 18Q60 32 118 18L112 14Q60 24 8 14Z" fill="url(#fsd-near)"/>${[14, 26, 38, 50, 62, 74, 86, 98, 108].map((x) => `<circle cx="${x}" cy="${f(14 + Math.sin(x / 20) * 2)}" r="2.2" fill="#fde68a"/>`).join("")}<path d="M60 14V2L72 8Z" fill="#f59e0b"/></svg>`, `${i ? "right:56cqh" : "left:66cqh"};animation-delay:-${i * 3}s`));
    // Multi-depth glowing sky lanterns rising on both left and right sides
    if (sc.lanterns) {
      for (let i = 0; i < sc.lanterns; i++) {
        const size = f(2.1 + rnd(i, 31) * 2.4);
        const side = i % 2 ? "right" : "left";
        const offset = f(3 + rnd(i, 7) * 34);
        st.appendChild(
          el(
            "fs-lantern fs-lantern--rise",
            "",
            `${side}:${offset}%;width:${size}cqh;height:${f(size * 1.32)}cqh;animation-duration:${f(19 + rnd(i, 8) * 16)}s;animation-delay:-${f(rnd(i, 9) * 32)}s`,
          ),
        );
      }
    }
    if (sc.bokeh) for (let i = 0; i < sc.bokeh; i++) st.appendChild(el("fs-bokeh", "", `${i % 2 ? "right" : "left"}:${f(4 + rnd(i, 13) * 34)}%;top:${f(16 + rnd(i, 14) * 56)}%;width:${f(2.5 + rnd(i, 15) * 4.5)}cqh;animation-delay:-${f(rnd(i, 16) * 14)}s`));
    if (sc.fireflies) for (let i = 0; i < sc.fireflies; i++) st.appendChild(el("fs-firefly", "", `${i % 2 ? "right" : "left"}:${f(3 + rnd(i, 10) * 36)}%;top:${f(28 + rnd(i, 11) * 54)}%;animation-delay:-${f(rnd(i, 12) * 9)}s`));
    const grassL = tufts([[18, 17, 1], [70, 13.5, 0.9], [128, 23, 1.1], [166, 32.5, 0.8]]);
    const grassR = sc.water ? tufts([[40, 24.5, 1], [120, 18, 0.9], [168, 21, 0.8]]) : tufts([[30, 28, 1], [92, 15, 1.1], [150, 18, 0.9]]);
    st.appendChild(el("fs-ground fs-ground--left", svg(`<path d="M0 60V22Q40 4 110 18T200 44V60Z${grassL}" fill="url(#fsd-near)" class="fs-rim fs-rim--soft"/>`, "0 0 200 60", "none")));
    st.appendChild(el("fs-ground fs-ground--right", svg(`<path d="${sc.water ? "M0 60V36Q60 12 140 18T200 22V60Z" : "M0 60V40Q70 6 140 16T200 20V60Z"}${grassR}" fill="url(#fsd-near)" class="fs-rim fs-rim--soft"/>`, "0 0 200 60", "none")));
    if (sc.candles) for (let i = 0; i < sc.candles; i++) st.appendChild(el("fs-candle", "", `${i % 2 ? "right" : "left"}:${f(5 + i * 5)}%;bottom:${f(8 + (i % 3) * 2)}cqh;animation-delay:-${f(i * 0.37)}s`));
    if (sc.smoke) for (let i = 0; i < 4; i++) st.appendChild(el("fs-smoke", "", `right:${12 + i * 3}cqh;animation-delay:-${f(i * 1.6)}s`));
    if (sc.tung) st.appendChild(el("fs-tung fs-tung--stage", tung("fsd-tung-s", sc.tung[0]), "left:68cqh"));
    if (sc.flags) st.appendChild(el("fs-flagpole fs-flagpole--stage", flagPole(), "left:66cqh"));
    st.appendChild(el("fs-flowers fs-flowers--left", cluster(sc.flowers)));
    st.appendChild(el("fs-flowers fs-flowers--right", cluster(sc.flowers)));
    st.appendChild(el("fs-char", chibi(sc.char)));
    return st;
  }

  // ── Inside the empty video frame: brand medallion + Khmer golden parchment scroll ──
  function buildMedallion() {
    return el("fs-medallion", `<span class="fs-medallion-ring"></span><img src="logo.png" alt="" draggable="false">`);
  }

  function buildGreet(sc, id) {
    const flower =
      sc.flowers === "rumdul"
        ? `<svg viewBox="-24 -24 48 48">${rumdul(0, 0, 1)}</svg>`
        : `<svg viewBox="-24 -24 48 48">${frangipani(0, 0, 20, 0)}</svg>`;
    return el(
      "fest-greet",
      `<span class="fest-greet__ribbon fs-scroll" data-fest="${id}">` +
        `<span class="fs-scroll-rod fs-scroll-rod--l"></span>` +
        `<span class="fs-scroll-fl fs-scroll-fl--l">${flower}</span>` +
        `<span class="fs-scroll-body">` +
          `<span class="fs-scroll-sheen"></span>` +
          `<span class="fest-greet__text font-khmer" data-i18n-skip><b>${sc.greet}</b><small>${sc.sub}</small></span>` +
        `</span>` +
        `<span class="fs-scroll-fl fs-scroll-fl--r">${flower}</span>` +
        `<span class="fs-scroll-rod fs-scroll-rod--r"></span>` +
      `</span>`,
    );
  }

  // ── Upgrade scenes, corners, and hostess with high-res WebP artwork ────
  const probe = (src) =>
    new Promise((resolve) => {
      const im = new Image();
      im.onload = () => resolve(src);
      im.onerror = () => resolve(null);
      im.src = src;
    });

  async function usePictures(id, myGen, sky, stage) {
    const [hdrArt, sceneArt, charArt, fallbackChar, floralArt] = await Promise.all([
      probe(`${ART}${id}-header.webp`),
      probe(`${ART}${id}-scene.webp`),
      probe(`${ART}${id}-character.webp`),
      probe(`${ART}newyear-character.webp`),
      probe(`${ART}frangipani-corner.webp`),
    ]);
    if (myGen !== gen) return;

    const skyImg = hdrArt || sceneArt;
    if (skyImg && sky) {
      sky.style.setProperty("--fs-art", `url("${new URL(skyImg, document.baseURI).href}")`);
      sky.classList.add("fs-has-art");
    }
    if (sceneArt && stage) {
      stage.style.setProperty("--fs-art", `url("${new URL(sceneArt, document.baseURI).href}")`);
      stage.classList.add("fs-has-art");
    }

    const person = charArt || fallbackChar;
    if (person) {
      document.querySelectorAll(".fs-char, .fs-hero-char").forEach((who) => {
        who.classList.add("fs-char--art");
        who.innerHTML = `<img src="${person}" alt="" draggable="false">`;
      });
    }

    if (floralArt) {
      const flUrl = new URL(floralArt, document.baseURI).href;
      document.querySelectorAll(".fs-flowers--left, .fs-flowers--right, .fs-corner-tl, .fs-corner-br, .fs-subs-flowers, .fs-hero-bloom").forEach((box) => {
        box.classList.add("fs-flowers--art");
        box.innerHTML = `<img src="${flUrl}" alt="" draggable="false">`;
      });
    }
  }

  // ── Draw, and redraw when the festival changes ─────────────────────────
  let current = null;
  function build() {
    const id = root.dataset.festival || null;
    if (id === current && (id ? document.getElementById("fest-sky") : true)) return;
    current = id;
    const myGen = ++gen;
    document
      .querySelectorAll("#fest-sky, #fest-defs, .fest-stage, .fest-greet, .fs-medallion, .fs-corner-tl, .fs-corner-br, .fs-subs-flowers, .fs-hero")
      .forEach((n) => n.remove());
    const sc = SCENES[id];
    if (!sc || !document.body) return;
    const defs = el("fest-defs", DEFS);
    defs.id = "fest-defs";
    document.body.appendChild(defs);
    const sky = buildSky(sc);
    document.body.appendChild(sky);
    document.body.appendChild(buildCornersAndHero(sc));
    const subsCard = document.getElementById("subtitle-card");
    if (subsCard) subsCard.appendChild(el("fs-subs-flowers", cluster(sc.flowers)));
    const stage = document.getElementById("preview-stage");
    if (stage) stage.insertBefore(buildStage(sc), stage.firstChild);
    const scene = stage && stage.querySelector(":scope > .fest-stage");
    const ph = document.getElementById("video-placeholder");
    if (ph) {
      ph.after(buildGreet(sc, id));
      ph.after(buildMedallion());
    }
    usePictures(id, myGen, sky, scene);
  }

  new MutationObserver(build).observe(root, { attributes: true, attributeFilter: ["data-festival"] });
  build();
  window.FestivalScenes = { refresh: build, SCENES };
})();
