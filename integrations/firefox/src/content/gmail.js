/* Collegiapp for Firefox: Gmail. Three things, each a setting:
   - the bar (gmailBar): under an open email's subject, Set it up (your AI in Collegiapp reads the email and drafts the
     tasks, events and note it needs, for you to apply), Ask AI (opens it with the email attached and lets you pick),
     Add task (a quick-add line made from the subject and the class it names, linked back to the email) and Save note.
   - the look (gmailLook): your Pocket theme on all of Gmail (recolor.js rewrites Gmail's colours, gmail.css under
     html[data-cf-on] adds the Pocket parts); emails keep their own colours, on a paper card in dark themes.
   - the focus veil (focusVeil): while Collegiapp runs a focus session the inbox list is covered, with a way past it.
   Gmail re-renders all the time, so everything here is idempotent and re-checked on DOM changes (throttled).
   Gmail's class names (hP, adn, gD, g3, a3s) are its own and stable for years; if one goes, the bar just doesn't show. */
(function () {
  const CF = globalThis.CF, api = CF.api, u = CF.u, root = document.documentElement;
  let S = CF.DEFAULTS, classes = [], focus = null;

  // ── the look, painted at document_start from the last visit's copy so there's no flash ──
  const KEYS = CF.themes.KEYS;
  function paint(t) {
    if (!t || !t.tokens) return;
    for (const k of KEYS) if (t.tokens[k]) root.style.setProperty("--pc-" + k, t.tokens[k]);
    root.dataset.cfLook = t.look; root.dataset.cfScheme = t.scheme;
  }
  let early = null;
  try { early = JSON.parse(localStorage.getItem("cf.look") || "null"); } catch (e) { /* storage off */ }
  if (early) { paint(early); if (early.on) root.dataset.cfOn = ""; }

  // Gmail's own colours, rewritten into the theme's (recolor.js); its stylesheets keep arriving, so scan() runs it too
  const rc = CF.recolor.make(document);
  let scheme = early ? early.scheme : "light";
  function look() {
    const t = CF.themes.pick(S, CF.themes.BUILTIN);
    paint(t); scheme = t.scheme;
    if (S.gmailLook) root.dataset.cfOn = ""; else delete root.dataset.cfOn;
    rc.run(!!S.gmailLook, scheme);
    try { localStorage.setItem("cf.look", JSON.stringify({ tokens: t.tokens, look: t.look, scheme: t.scheme, on: !!S.gmailLook })); } catch (e) { /* storage off */ }
  }
  function fonts() {
    if (document.getElementById("cf-fonts")) return;
    const f = (name, file, weight) => `@font-face{font-family:"${name}";src:url("${api.runtime.getURL("fonts/" + file)}") format("woff2");font-weight:${weight};font-display:swap}`;
    const st = document.createElement("style"); st.id = "cf-fonts";
    st.textContent = f("CF Space Grotesk", "space-grotesk.woff2", "300 700") + f("CF Space Mono", "space-mono-400.woff2", 400) + f("CF Space Mono", "space-mono-700.woff2", 700);
    (document.head || root).appendChild(st);
  }

  async function load() {
    S = await CF.store.settings();
    focus = await CF.store.local("focus", null);
    classes = (await CF.store.local("classes", { list: [] })).list || [];
    look(); scan();
  }
  api.storage.onChanged.addListener((ch) => { if (ch.settings || ch.focus || ch.classes) load(); });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", look);
  setInterval(() => { if (S.night === "schedule") look(); veil(); }, 60e3);
  load();

  // ── reading the open email ──
  const vis = (el) => !!(el && el.offsetParent !== null);
  const first = (sel) => [...document.querySelectorAll(sel)].find(vis) || null;
  const SKIP = ".gmail_quote, .gmail_extra, blockquote, .yj6qo, .im, style, script, head, title, img";
  const BLOCK = /^(P|DIV|TR|LI|H[1-6]|TABLE|UL|OL|SECTION|ARTICLE|HEADER|FOOTER|PRE|BLOCKQUOTE|HR)$/;
  /** An email body as plain text: quoted replies, hidden preheaders and images left out, links kept as "text (url)". */
  function textOf(el) {
    const out = [];
    (function walk(n) {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) { out.push(c.data.replace(/\s+/g, " ")); continue; }
        if (c.nodeType !== 1 || c.matches(SKIP)) continue;
        const st = c.getAttribute("style") || "";
        if (/display\s*:\s*none|max-height\s*:\s*0|font-size\s*:\s*0/i.test(st)) continue;
        if (c.tagName === "BR") { out.push("\n"); continue; }
        const block = BLOCK.test(c.tagName);
        if (block) out.push("\n");
        if (c.tagName === "TD") out.push(" ");
        walk(c);
        if (c.tagName === "A" && /^https?:/.test(c.href) && c.textContent.trim() && !c.textContent.includes(c.href.replace(/^https?:\/\//, "").slice(0, 20))) out.push(` (${c.href})`);
        if (block) out.push("\n");
      }
    })(el);
    return out.join("").split("\n").map((l) => l.replace(/[  ]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  function threadUrl(h) {
    const id = h && h.getAttribute("data-legacy-thread-id");
    return id ? location.origin + location.pathname + "#all/" + id : location.href;
  }
  /** The open email (every expanded message in the thread, oldest first), as Collegiapp's /v1/ask takes a source. */
  function email() {
    const h = first("h2.hP"); if (!h) return null;
    const msgs = [...document.querySelectorAll("div.adn")].filter(vis).map((m) => {
      const f = m.querySelector(".gD"), d = m.querySelector(".g3"), b = m.querySelector(".a3s");
      const name = f ? f.getAttribute("name") || f.textContent.trim() : "", addr = f ? f.getAttribute("email") : "";
      return { from: name && addr && name !== addr ? `${name} (${addr})` : name || addr || "", date: d ? d.getAttribute("title") || d.textContent.trim() : "", text: b ? textOf(b) : "" };
    }).filter((m) => m.text);
    if (!msgs.length) return null;
    const last = msgs[msgs.length - 1];
    const text = msgs.length > 1 ? msgs.map((m) => `--- ${m.from}${m.date ? " · " + m.date : ""}\n${m.text}`).join("\n\n") : last.text;
    return { kind: "email", title: h.textContent.trim(), from: last.from, date: last.date, url: threadUrl(h), text: text.slice(-24000) };
  }
  api.runtime.onMessage.addListener((m) => (m.type === "grab" ? Promise.resolve(email()) : undefined));

  // ── the bar ──
  const ICON = {
    spark: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l1.6 4.2 4.4.3-3.4 2.8 1.1 4.3L8 10.7l-3.7 2.4 1.1-4.3L2 6l4.4-.3z" fill="currentColor"/></svg>',
    chat: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3h11v7.5H7l-3 2.5v-2.5H2.5z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
    check: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5 8.2l2 2 4-4.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    note: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 2h6l3 3v9h-9z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M6 8h4.5M6 10.8h4.5" stroke="currentColor" stroke-width="1.4"/></svg>',
  };
  function bar(h) {
    const el = document.createElement("div");
    el.className = "cf-bar"; el.setAttribute("role", "toolbar"); el.setAttribute("aria-label", "Collegiapp");
    el.innerHTML = `<span class="cf-mark" aria-hidden="true">C</span><span class="cf-name">Collegiapp</span>
      <button type="button" class="cf-key cf-primary" data-cf="setup" title="Your AI reads this email and drafts its deadlines, events and a note in Collegiapp, for you to apply (Alt+Shift+S)">${ICON.spark}Set it up</button>
      <button type="button" class="cf-key" data-cf="ask" title="Open Ask AI in Collegiapp with this email attached">${ICON.chat}Ask AI</button>
      <button type="button" class="cf-key" data-cf="task" title="Add a task linked to this email">${ICON.check}Add task</button>
      <button type="button" class="cf-key" data-cf="note" title="Save this email as a note">${ICON.note}Save note</button>
      <span class="cf-msg" role="status" aria-live="polite"></span>
      <form class="cf-task" hidden><input class="cf-in" aria-label="The task, in Collegiapp's quick add" spellcheck="false" autocomplete="off"><button type="submit" class="cf-key cf-primary">Add</button><button type="button" class="cf-key cf-ghost" data-cf="cancel">Cancel</button>
        <span class="cf-hint">Quick add: <code>fri 5pm</code> · <code>~2h</code> · <code>!!</code> · a class like <code>130a</code></span></form>`;
    el.dataset.thread = h.getAttribute("data-legacy-thread-id") || location.hash;
    el.addEventListener("click", onBar);
    el.querySelector("form").addEventListener("submit", (e) => { e.preventDefault(); send(el, "task", el.querySelector(".cf-in").value.trim()); });
    el.querySelector(".cf-in").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); taskForm(el, false); } e.stopPropagation(); });
    // Gmail's own shortcuts (e, r, j, k…) mustn't fire while typing in the bar
    el.addEventListener("keypress", (e) => e.stopPropagation()); el.addEventListener("keyup", (e) => e.stopPropagation());
    return el;
  }
  function say(el, text, kind) {
    const m = el.querySelector(".cf-msg"); m.textContent = text; m.dataset.kind = kind || "";
    clearTimeout(el._t); if (kind === "ok") el._t = setTimeout(() => { m.textContent = ""; }, 6000);
  }
  function taskForm(el, on) {
    const f = el.querySelector(".cf-task"), inp = el.querySelector(".cf-in");
    f.hidden = !on;
    if (!on) return;
    const e = email(), c = e && u.findClass(e.title + " " + e.text.slice(0, 400), classes);
    inp.value = u.taskLine(e ? e.title : "", c) + " ";
    inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length);
  }
  function onBar(ev) {
    const b = ev.target.closest("[data-cf]"); if (!b) return;
    const el = ev.currentTarget, what = b.dataset.cf;
    if (what === "cancel") return taskForm(el, false);
    if (what === "task") return taskForm(el, el.querySelector(".cf-task").hidden);
    send(el, what);
  }
  async function send(el, what, text) {
    const src = email();
    if (!src) return say(el, "Open the email's messages first, then try again.", "bad");
    el.classList.add("cf-busy"); say(el, what === "setup" ? "Sending to your AI…" : "Sending…");
    let r;
    try { r = await CF.ask("act", { act: what, source: src, text }); } catch (e) { r = { ok: false, error: "The extension restarted. Reload Gmail." }; }
    el.classList.remove("cf-busy");
    if (!r || !r.ok) return say(el, (r && r.error) || "That didn't go through.", "bad");
    if (what === "task") taskForm(el, false);
    say(el, r.done[0] + (what === "task" || what === "note" ? " · " + r.done[1] : ""), "ok");
  }

  // ── the focus veil over the inbox list ──
  function veil() {
    const on = S.focusVeil && focus && (!focus.until || focus.until > Date.now()) && !(Number(sessionStorage.getItem("cf.peek")) > Date.now()) && !first("h2.hP");
    let v = document.getElementById("cf-veil");
    if (!on) { if (v) v.remove(); delete root.dataset.cfFocus; return; }
    root.dataset.cfFocus = "";
    if (v) return place(v);
    v = document.createElement("div"); v.id = "cf-veil"; v.setAttribute("role", "dialog"); v.setAttribute("aria-label", "Focus session");
    const until = focus.until ? new Date(focus.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
    v.innerHTML = `<div class="cf-veil-card"><span class="cf-lcd">Focus${until ? " · " + u.esc(until) : ""}</span><p>Your inbox waits until the session ends. Search still works.</p>
      <button type="button" class="cf-key" data-peek>Show it for 5 minutes</button></div>`;
    v.querySelector("[data-peek]").addEventListener("click", () => { sessionStorage.setItem("cf.peek", String(Date.now() + 5 * 60e3)); veil(); setTimeout(veil, 5 * 60e3 + 500); });
    document.body.appendChild(v); place(v);
  }
  // over the list's panel rather than the whole window, so the folders stay usable
  function place(v) {
    const m = first('div[role="main"]'), b = m && m.getBoundingClientRect();
    if (!b || b.width < 200) { v.style.cssText = ""; return; }
    v.style.cssText = `inset:auto;left:${b.left}px;top:${b.top}px;width:${b.width}px;height:${Math.max(b.height, 240)}px`;
  }

  // ── keep up with Gmail ──
  function scan() {
    if (!document.body) return;
    fonts();
    rc.run(!!S.gmailLook, scheme);
    veil();
    const h = first("h2.hP");
    const id = h && (h.getAttribute("data-legacy-thread-id") || location.hash);
    // one bar, for the open thread: any other (an old thread's, or one Gmail moved away from the subject) goes
    let have = null;
    document.querySelectorAll(".cf-bar").forEach((b) => { if (!have && S.gmailBar && b.dataset.thread === id && b.previousElementSibling === (h.closest(".ha") || h.parentElement)) have = b; else b.remove(); });
    if (!h || !S.gmailBar || have) return;
    (h.closest(".ha") || h.parentElement).insertAdjacentElement("afterend", bar(h));
  }
  let pend = 0;
  const soon = () => { if (!pend) pend = setTimeout(() => { pend = 0; scan(); }, 250); };
  new MutationObserver(soon).observe(root, { childList: true, subtree: true });
  addEventListener("hashchange", soon); addEventListener("resize", soon);
})();
