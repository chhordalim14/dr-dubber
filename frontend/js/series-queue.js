// Dub Whole Series' folder list: several episode folders, dubbed one after another.
//
// This module holds the list itself (pure, testable). studio-main.js runs it: the folder being
// dubbed is still the one series plan, and when it is finished the next waiting folder starts.
//
// An item: { id, folder, genre, state, note, name, info, plan, glossary }
//   state     "waiting", "done" or "failed" (put aside: the list went on without it). Which folder
//             is being dubbed isn't kept here - the plan knows its item (plan.queueId).
//   genre     the Drama Style it is dubbed with ("" until its turn: the one chosen in the window)
//   name      the name its videos were given (two folders never share one)
//   info      { episodes, duration, error } once its episodes were read
//   plan      a folder put aside: its series plan, so Continue goes on where it stopped
//   glossary  a folder put aside: its own character names
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SeriesQueue = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const STATES = ["waiting", "done", "failed"];

  // One folder however it is written: \ or /, one at the end or not, a Windows path in any case.
  function folderKey(folder) {
    const s = String(folder || "").trim();
    const windows = /^[a-z]:/i.test(s) || s.includes("\\");
    const key = s.replace(/\\/g, "/").replace(/\/+$/, "") || s;
    return windows ? key.toLowerCase() : key;
  }
  const folderName = (folder) => String(folder || "").split(/[\\/]/).filter(Boolean).pop() || String(folder || "");

  // A name no other folder of the list has. Folders are often called the same ("Drama A\Episodes",
  // "Drama B\Episodes"), and one name means one export folder: the second series would overwrite
  // the first one's videos. The folder above is added to it, then a number.
  function uniqueName(name, folder, taken) {
    const used = new Set([...taken].filter(Boolean).map((n) => n.trim().toLowerCase()));
    const free = (n) => !used.has(n.trim().toLowerCase());
    if (free(name)) return name;
    const above = String(folder || "").split(/[\\/]/).filter(Boolean).slice(-2, -1)[0] || "";
    const base = above && !/^[a-z]:$/i.test(above) ? `${above} ${name}` : name;
    if (free(base)) return base;
    for (let n = 2; ; n++) if (free(`${base} (${n})`)) return `${base} (${n})`;
  }

  // Why a series paused: true when the next folder would stop at the same thing (a setting, an
  // engine, Google's daily quota, a full disk) or when the user stopped it - the list waits then.
  // Anything else (a broken episode, a tab that won't render) is that folder's own trouble.
  function holdsList(message) {
    return /Settings|VoxCPM2|engine|not installed|not closed|not ready|was stopped|daily (free )?Gemini quota|quota used up|ENOSPC|no space|disk (is )?full/i.test(String(message || ""));
  }

  function create(saved) {
    let nextId = 1;
    const items = [];
    for (const it of Array.isArray(saved?.items) ? saved.items : []) {
      if (!it || !it.folder || !it.id) continue;
      items.push({ ...it, state: STATES.includes(it.state) ? it.state : "waiting" });
      nextId = Math.max(nextId, Number(it.id) + 1 || 1);
    }
    const find = (id) => items.find((it) => it.id === id) || null;
    const has = (folder) => items.some((it) => folderKey(it.folder) === folderKey(folder));
    return {
      items,
      find,
      has,
      // Adds the folders not in the list yet, in the order given. Returns the new items.
      add(folders) {
        const added = [];
        for (const folder of folders) {
          if (!folder || has(folder)) continue;
          const it = { id: nextId++, folder, genre: "", state: "waiting", note: "", name: "", info: null };
          items.push(it);
          added.push(it);
        }
        return added;
      },
      remove(id) {
        const i = items.findIndex((it) => it.id === id);
        if (i >= 0) items.splice(i, 1);
      },
      clear() { items.length = 0; },
      // The next folder to dub; currentId: the one being dubbed (it stays "waiting" until it ends).
      next: (currentId) => items.find((it) => it.state === "waiting" && it.id !== currentId) || null,
      nameFor: (id, name, folder) => uniqueName(name, folder, items.filter((it) => it.id !== id).map((it) => it.name)),
      toJSON: () => ({ items }),
    };
  }

  return { create, folderKey, folderName, uniqueName, holdsList };
});
