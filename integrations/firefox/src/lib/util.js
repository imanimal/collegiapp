/* Collegiapp for Firefox: shared helpers for every context (background, Gmail, the popup). Classic scripts on
   globalThis.CF, no bundler. Load order everywhere: util → themes → (bridge in the background) → the context's script.

   Storage: storage.sync holds `settings` (DEFAULTS below); storage.local holds `cap` (the pairing token), `capState`
   (what the last ping found), `classes` (Collegiapp's classes, for spotting a class in a subject line) and `focus`. */
(function (g) {
  const CF = (g.CF = g.CF || {});
  const api = (CF.api = g.browser || g.chrome);

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const DEFAULTS = {
    v: 1,
    // Gmail
    gmailBar: true, gmailLook: true, focusVeil: true,
    // look: the shared Pocket themes (themes.js), a day and a night slot
    theme: "pocket-cream", nightTheme: "pocket-night", night: "auto", nightFrom: "20:00", nightTo: "07:00",
  };

  async function area(name) { try { await api.storage[name].get("v"); return api.storage[name]; } catch (e) { return api.storage.local; } }
  const store = {
    async settings() { const a = await area("sync"); const r = await a.get("settings"); return Object.assign({}, DEFAULTS, r.settings || {}); },
    async setSettings(patch) { const a = await area("sync"); const next = Object.assign(await store.settings(), patch); await a.set({ settings: next }); return next; },
    async local(k, d) { const r = await api.storage.local.get(k); return r[k] === undefined ? d : r[k]; },
    async setLocal(k, v) { await api.storage.local.set({ [k]: v }); },
  };

  /** A message to the background (pages and Gmail can't reach the bridge: it only answers extension origins). */
  const ask = (type, body) => api.runtime.sendMessage(Object.assign({ type }, body || {}));

  /** "Re: Fwd: CMPSC 130A: PA3 out" → "CMPSC 130A: PA3 out". */
  const bareSubject = (s) => String(s || "").replace(/^\s*((re|fwd?|fw|aw|tr)\s*(\[\d+\])?\s*:\s*)+/i, "").trim();

  /** The first class of Collegiapp's whose code or alias appears in `text`, matched with or without the space
      ("CMPSC 130A", "cmpsc130a", "130A" when that's an alias). */
  function findClass(text, classes) {
    const t = " " + String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ") + " ", squeezed = t.replace(/ /g, "");
    for (const c of classes || []) {
      if (c.hidden) continue;
      for (const name of [c.code].concat(c.aliases || [])) {
        const n = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        if (n.length < 3) continue;
        if (t.includes(" " + n + " ") || (n.includes(" ") && squeezed.includes(n.replace(/ /g, "")))) return c;
      }
    }
    return null;
  }
  /** The short word Collegiapp's quick add reads as a class: its first alias, else the code's number ("130a"). */
  const classWord = (c) => (c ? ((c.aliases || [])[0] || (String(c.code).match(/\d+[a-z]*\s*$/i) || [c.code])[0]).replace(/\s+/g, "").toLowerCase() : "");

  const clip = (s, n) => (String(s || "").length > n ? String(s).slice(0, n - 1) + "…" : String(s || ""));

  /** A quick-add line from a subject: no Re:/Fwd:, no [list tags], the class written once as its quick-add word.
      "Re: [CMPSC 130A] PA3 released" → "PA3 released 130a". */
  function taskLine(subject, c) {
    let t = bareSubject(subject).replace(/\[[^\]]{1,40}\]\s*/g, " ");
    if (c) for (const name of [c.code].concat(c.aliases || [])) {
      const n = String(name || "").trim(); if (n.length < 3) continue;
      const re = new RegExp("(^|[^a-z0-9])" + n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*") + "(?![a-z0-9])\\s*:?", "ig");
      t = t.replace(re, "$1");
    }
    t = t.replace(/\s+/g, " ").replace(/^[\s:–—-]+|[\s:–—-]+$/g, "");
    return [clip(t, 90), classWord(c)].filter(Boolean).join(" ");
  }

  CF.u = { esc, clip, bareSubject, findClass, classWord, taskLine };
  CF.DEFAULTS = DEFAULTS;
  CF.store = store;
  CF.ask = ask;
})(globalThis);
