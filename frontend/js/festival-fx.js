// Festival motion (Settings › Theme › Khmer festivals). While <html data-festival="…"> is
// set (studio-main.js, syncFestival) a layer behind the panels carries the festival's
// particles: New Year petals and confetti, Water Festival lanterns and fireworks, Pchum Ben
// embers, Visak Bochea fireflies, Independence Day fireworks. Picking a festival card
// throws a burst of confetti from it (FestivalFx.celebrate).
// Every particle is moved with the Web Animations API on transform and opacity only, so the
// compositor runs them without layout or paint; both layers have pointer-events: none
// (css/festival.css), so taps and the fixed-position menus are untouched.
(function () {
  "use strict";
  const root = document.documentElement;
  const rnd = (a, b) => a + Math.random() * (b - a);
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  const sign = () => (Math.random() < 0.5 ? -1 : 1);

  // What drifts behind the panels for each festival.
  const SCENES = {
    newyear: { colors: ["#fbbf24", "#fde68a", "#fffbeb", "#fb923c", "#f472b6"], fall: 20, lantern: 10, ember: 14 },
    water: { colors: ["#fde68a", "#fbbf24", "#fb923c"], lantern: 14, fireworks: { n: 3, colors: ["#fbbf24", "#f472b6", "#38bdf8", "#fef3c7"] } },
    pchumben: { colors: ["#f59e0b", "#fb923c", "#fde68a", "#fdba74"], lantern: 7, ember: 24 },
    visak: { colors: ["#fde68a", "#fef3c7", "#f9a8d4", "#e9d5ff"], lantern: 6, firefly: 24 },
    independence: { colors: ["#ffffff", "#bfdbfe", "#fecaca", "#fde68a"], ember: 14, fireworks: { n: 4, colors: ["#e00025", "#ffffff", "#3b6cf6", "#fbbf24"] } },
  };

  let layer = null;
  let current = null;
  let gen = 0;

  // Fewer particles in a small window, a few more on a big screen.
  const density = () => Math.min(1.25, Math.max(0.5, (innerWidth * innerHeight) / (1600 * 900)));

  function particle(box, cls, color, w, h, opacity) {
    const el = document.createElement("i");
    el.className = "fx " + cls;
    el.style.cssText = `--c:${color};width:${w}px;height:${h}px;opacity:${opacity}`;
    box.appendChild(el);
    return el;
  }

  const loop = (duration) => ({ duration, iterations: Infinity, delay: -rnd(0, duration), easing: "linear" });

  // Petals and confetti falling with a sway and a spin.
  function addFall(box, scene, n) {
    for (let i = 0; i < n; i++) {
      const shape = pick(["petal", "petal", "confetti", "dot"]);
      const s = shape === "dot" ? rnd(4, 6) : rnd(6, 11);
      const el = particle(box, "fx-" + shape, pick(scene.colors), s, shape === "confetti" ? s * 1.6 : s * 0.75, rnd(0.45, 0.85));
      el.style.left = rnd(0, 100) + "vw";
      const sway = rnd(20, 70) * sign();
      const rot = rnd(240, 720) * sign();
      el.animate(
        [
          { transform: "translate3d(0,-8vh,0) rotate(0deg)" },
          { transform: `translate3d(${sway}px,22vh,0) rotate(${rot * 0.25}deg)` },
          { transform: `translate3d(${-sway * 0.6}px,50vh,0) rotate(${rot * 0.5}deg)` },
          { transform: `translate3d(${sway}px,78vh,0) rotate(${rot * 0.75}deg)` },
          { transform: `translate3d(0,108vh,0) rotate(${rot}deg)` },
        ],
        loop(rnd(14000, 26000)),
      );
    }
  }

  // Something rising from the bottom and fading out at the top (lanterns, embers).
  function rise(el, duration, opacity, flicker) {
    const sway = rnd(15, 60) * sign();
    const steps = 6;
    const frames = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = Math.sin(t * Math.PI * 2) * sway;
      const y = 106 - t * 118;
      let o = i === 0 || i === steps ? 0 : opacity;
      if (flicker && o) o *= i % 2 ? 0.45 : 1;
      frames.push({ transform: `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}vh,0)`, opacity: o });
    }
    el.animate(frames, loop(duration));
  }

  function addLanterns(box, scene, n) {
    for (let i = 0; i < n; i++) {
      const s = rnd(8, 13);
      const el = particle(box, "fx-lantern", pick(scene.colors), s, s * 1.3, 1);
      el.style.left = rnd(2, 98) + "vw";
      rise(el, rnd(24000, 40000), rnd(0.55, 0.9), false);
    }
  }

  function addEmbers(box, scene, n) {
    for (let i = 0; i < n; i++) {
      const s = rnd(2.5, 4.5);
      const el = particle(box, "fx-glow", pick(scene.colors), s, s, 1);
      el.style.left = rnd(0, 100) + "vw";
      rise(el, rnd(10000, 18000), rnd(0.5, 0.95), true);
    }
  }

  // Fireflies wandering and twinkling in place.
  function addFireflies(box, scene, n) {
    for (let i = 0; i < n; i++) {
      const s = rnd(3, 5);
      const el = particle(box, "fx-glow", pick(scene.colors), s, s, 1);
      el.style.left = rnd(0, 100) + "vw";
      el.style.top = rnd(20, 95) + "vh";
      const frames = [];
      let x = 0, y = 0;
      for (let k = 0; k < 6; k++) {
        frames.push({ transform: `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`, opacity: k % 2 ? rnd(0.15, 0.3) : rnd(0.6, 1) });
        x += rnd(-70, 70);
        y += rnd(-60, 40);
      }
      el.animate(frames, { duration: rnd(9000, 16000), iterations: Infinity, direction: "alternate", delay: -rnd(0, 9000), easing: "ease-in-out" });
    }
  }

  // A firework: streaks of two colours radiating from its centre, drawn as conic
  // gradients cut to a ring (css/festival.css, .fx-fw), so one element is one burst.
  function shapeFirework(el, colors, radius) {
    const a = rnd(0, 30).toFixed(1);
    el.style.width = el.style.height = radius * 2 + "px";
    el.style.marginLeft = el.style.marginTop = -radius + "px";
    el.style.background =
      `repeating-conic-gradient(from ${a}deg, ${colors[0]} 0 1.8deg, transparent 1.8deg 12deg),` +
      `repeating-conic-gradient(from ${(+a + 6).toFixed(1)}deg, ${colors[1]} 0 1.2deg, transparent 1.2deg 12deg)`;
  }

  // Behind the panels a burst stays at half strength, so text over it stays readable.
  const bgBurstFrames = [
    { transform: "scale(0.12)", opacity: 0 },
    { transform: "scale(0.6)", opacity: 0.55, offset: 0.1 },
    { transform: "scale(1)", opacity: 0.45, offset: 0.6 },
    { transform: "translate3d(0,18px,0) scale(1.06)", opacity: 0 },
  ];

  const burstFrames = [
    { transform: "scale(0.12)", opacity: 0 },
    { transform: "scale(0.6)", opacity: 1, offset: 0.1 },
    { transform: "scale(1)", opacity: 0.85, offset: 0.6 },
    { transform: "translate3d(0,18px,0) scale(1.06)", opacity: 0 },
  ];

  // Fireworks: each bursts somewhere in the top half, waits, and bursts again elsewhere.
  function addFireworks(box, fw, myGen) {
    for (let i = 0; i < fw.n; i++) {
      const el = document.createElement("i");
      el.className = "fx fx-fw";
      box.appendChild(el);
      const fire = () => {
        if (myGen !== gen) return;
        if (document.hidden) return void setTimeout(fire, 2000);
        el.style.left = rnd(6, 94) + "vw";
        el.style.top = rnd(6, 46) + "vh";
        shapeFirework(el, [pick(fw.colors), pick(fw.colors)], rnd(50, 85));
        el.animate(bgBurstFrames, { duration: rnd(1600, 2300), easing: "cubic-bezier(.2,.7,.3,1)" }).finished.then(
          () => setTimeout(fire, rnd(1500, 5500)),
          () => {},
        );
      };
      setTimeout(fire, rnd(300, 4000));
    }
  }

  function build() {
    const id = root.dataset.festival || null;
    if (id === current && (layer || !id)) return;
    gen++;
    current = id;
    if (layer) layer.remove();
    layer = null;
    const scene = SCENES[id];
    if (!scene || !document.body) return;

    layer = document.createElement("div");
    layer.id = "fest-fx";
    layer.setAttribute("aria-hidden", "true");
    const k = density();
    const n = (count) => Math.round(count * k);
    if (scene.fall) addFall(layer, scene, n(scene.fall));
    if (scene.lantern) addLanterns(layer, scene, n(scene.lantern));
    if (scene.ember) addEmbers(layer, scene, n(scene.ember));
    if (scene.firefly) addFireflies(layer, scene, n(scene.firefly));
    if (scene.fireworks) addFireworks(layer, scene.fireworks, gen);
    document.body.appendChild(layer);
  }

  // A burst of confetti from the card just picked, with fireworks across the top.
  function celebrate(fromEl, id) {
    const scene = SCENES[id];
    if (!scene || !document.body) return;
    const r = fromEl && fromEl.getBoundingClientRect ? fromEl.getBoundingClientRect() : null;
    // From the card's centre, kept inside the window if the card is partly scrolled away
    const x0 = Math.min(innerWidth - 20, Math.max(20, r ? r.left + r.width / 2 : innerWidth / 2));
    const y0 = Math.min(innerHeight - 20, Math.max(20, r ? r.top + r.height / 2 : innerHeight / 2));
    const colors = scene.colors.concat(scene.fireworks ? scene.fireworks.colors : []);

    const box = document.createElement("div");
    box.className = "fest-burst";
    box.setAttribute("aria-hidden", "true");
    document.body.appendChild(box);

    for (let i = 0; i < 70; i++) {
      const shape = pick(["petal", "confetti", "confetti", "dot"]);
      const s = shape === "dot" ? rnd(5, 7) : rnd(7, 12);
      const w = s, h = shape === "confetti" ? s * 1.5 : s * 0.75;
      const el = particle(box, "fx-" + shape, pick(colors), w, h, 1);
      el.style.left = x0 - w / 2 + "px";
      el.style.top = y0 - h / 2 + "px";
      const a = rnd(-Math.PI * 0.95, -Math.PI * 0.05);
      const v = rnd(140, 460);
      const dx = Math.cos(a) * v;
      const dy = Math.sin(a) * v;
      const rot = rnd(180, 720) * sign();
      el.animate(
        [
          { transform: "translate3d(0,0,0) rotate(0deg) scale(0.6)", opacity: 1 },
          { transform: `translate3d(${dx}px,${dy}px,0) rotate(${rot * 0.4}deg) scale(1)`, opacity: 1, offset: 0.38 },
          { transform: `translate3d(${dx * 1.25}px,${dy + rnd(200, 420)}px,0) rotate(${rot}deg) scale(0.9)`, opacity: 0 },
        ],
        { duration: rnd(1300, 2100), easing: "cubic-bezier(.12,.7,.35,1)", fill: "forwards" },
      );
    }
    for (let i = 0; i < 3; i++) {
      const el = document.createElement("i");
      el.className = "fx fx-fw";
      el.style.left = rnd(15, 85) + "vw";
      el.style.top = rnd(10, 35) + "vh";
      shapeFirework(el, [pick(colors), pick(colors)], rnd(70, 120));
      el.style.opacity = "0";
      box.appendChild(el);
      el.animate(burstFrames, { duration: 1800, delay: 150 + i * 260, easing: "cubic-bezier(.2,.7,.3,1)" });
    }
    setTimeout(() => box.remove(), 2600);
  }

  new MutationObserver(build).observe(root, { attributes: true, attributeFilter: ["data-festival"] });
  build();
  window.FestivalFx = { celebrate, refresh: build };
})();
