// Style (Settings › Theme › Style): Glass unless Solid was picked. Loaded in <head>
// so the class is on <html> before the first paint and the page never flashes the
// other look. An external file because the page's CSP blocks inline scripts.
(function () {
  let look = null;
  try {
    look = localStorage.getItem("aiDubberLook");
  } catch (_) {}
  if (look !== "solid") document.documentElement.classList.add("glass-ui");
})();
