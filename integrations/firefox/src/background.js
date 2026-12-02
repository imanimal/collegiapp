/* Collegiapp for Firefox: the background (an event page). It is the only part that talks to Collegiapp, since the
   bridge answers extension origins and nothing else. It carries:
   - Gmail's bar and the popup (messages below): Set it up, Ask AI, Add task, Save note.
   - the right-click menu on any page: a selection, the page or a link, sent the same four ways.
   - keyboard: Alt+Shift+S sets up whatever is in front of you (the open email, else the selection, else the page).
   - pairing: Collegiapp shows a code and you click Allow; the token lands in storage.local "cap".
   - once a minute: whether Collegiapp is up, its focus session (Gmail dims the inbox during one) and, every 30
     minutes, its classes (to spot a class in a subject line). */
const CF = globalThis.CF, api = CF.api;
const menus = api.menus || api.contextMenus;
const MENU = [
  ["setup", "Set it up in Collegiapp", ["selection", "page"]],
  ["ask", "Ask Collegiapp's AI about this…", ["selection", "page"]],
  ["task", "Add to Collegiapp as a task", ["selection", "page", "link"]],
  ["note", "Save to Collegiapp notes", ["selection", "page"]],
];

api.runtime.onInstalled.addListener(() => {
  menus.removeAll(() => MENU.forEach(([id, title, contexts]) => menus.create({ id: "cf-" + id, title, contexts })));
  start();
});
api.runtime.onStartup.addListener(start);
function start() { api.alarms.create("tick", { periodInMinutes: 1, delayInMinutes: 0.05 }); }
// re-enabling the add-on fires neither event above, so the minute comes back whenever the page wakes without it
api.alarms.get("tick").then((a) => { if (!a) start(); });
api.alarms.onAlarm.addListener((a) => { if (a.name === "tick") tick(); });

// ── the minute: is Collegiapp there, is a focus session running, which classes does it know ──
async function tick() {
  const token = await CF.store.local("cap", null);
  let st = { up: false, paired: false, at: Date.now() };
  try { const p = await CF.cap.ping(token); st = { up: true, paired: !!p.paired, version: p.version, at: Date.now() }; } catch (e) { /* not running */ }
  await CF.store.setLocal("capState", st);
  if (!st.paired) { if ((await CF.store.local("focus", null))) await CF.store.setLocal("focus", null); return st; }
  try { const f = await CF.cap.focus(token); await CF.store.setLocal("focus", f && f.active ? { until: f.until ? Date.parse(f.until) : null } : null); } catch (e) { /* next minute */ }
  const cls = await CF.store.local("classes", null);
  if (!cls || Date.now() - cls.at > 30 * 60e3) {
    try { const r = await CF.cap.classes(token); await CF.store.setLocal("classes", { at: Date.now(), list: r.classes || [] }); } catch (e) { /* next minute */ }
  }
  return st;
}

async function token() {
  const t = await CF.store.local("cap", null);
  if (!t) { const e = new Error("Connect Collegiapp first: click the Collegiapp button in the toolbar."); e.unpaired = true; throw e; }
  return t;
}
async function guarded(fn) {
  try { return { ok: true, value: await fn(await token()) }; }
  catch (e) { if (e.unpaired && (await CF.store.local("cap", null))) await CF.store.setLocal("cap", null); return { ok: false, error: e.message, offline: !!e.offline, unpaired: !!e.unpaired }; }
}

// ── pairing ──
// The poll lives in this page, which Firefox may unload mid-wait; a pending pairing carries its deadline so a lost poll
// reads as expired (pairingNow) instead of holding the popup on an old code.
let pairing = null;
async function pair() {
  let p;
  try { p = await CF.cap.pair(); } catch (e) { pairing = { status: "error", error: e.message }; await CF.store.setLocal("pairing", pairing); return pairing; }
  const until = Date.now() + 125e3;
  pairing = { id: p.id, code: p.code, status: "pending", until };
  await CF.store.setLocal("pairing", pairing);
  (async () => {
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 1500));
      let s; try { s = await CF.cap.pairStatus(p.id); } catch (e) { continue; }
      if (s.status === "pending") continue;
      if (s.status === "allowed" && s.token) await CF.store.setLocal("cap", s.token);
      pairing = { id: p.id, code: p.code, status: s.status };
      await CF.store.setLocal("pairing", pairing);
      if (s.status === "allowed") tick();
      return;
    }
    await CF.store.setLocal("pairing", { id: p.id, code: p.code, status: "expired" });
  })();
  return pairing;
}
async function pairingNow() {
  const p = await CF.store.local("pairing", null);
  return p && p.status === "pending" && !(p.until > Date.now()) ? { id: p.id, code: p.code, status: "expired" } : p;
}

// ── what's in a tab: the open email in Gmail, else the selection and the page ──
const isGmail = (url) => /^https:\/\/mail\.google\.com\//.test(url || "");
async function grab(tab, sel) {
  if (isGmail(tab.url)) {
    try { const m = await api.tabs.sendMessage(tab.id, { type: "grab" }); if (m && m.text) return m; } catch (e) { /* no email open */ }
    // the inbox list isn't something to send: only a selection is, until an email is open
    if (!sel) sel = await api.scripting.executeScript({ target: { tabId: tab.id }, func: () => String(getSelection() || "").trim() }).then(([r]) => r && r.result).catch(() => "");
    if (!sel) return { kind: "page", title: "", url: "", from: "", date: "", text: "", gmail: true };
  }
  let page = null;
  try {
    const [r] = await api.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({
      selection: String(getSelection() || "").trim(),
      text: (document.querySelector("main, article, [role=main]") || document.body || {}).innerText || "",
      desc: (document.querySelector('meta[name="description"]') || {}).content || "",
    }) });
    page = r && r.result;
  } catch (e) { /* a page we can't read (about:, the add-on store) */ }
  const selection = (sel || (page && page.selection) || "").trim();
  return {
    kind: selection ? "selection" : "page", title: tab.title || "", url: tab.url || "", from: "", date: "",
    text: (selection || (page ? [page.desc, page.text].filter(Boolean).join("\n\n") : "")).replace(/\n{3,}/g, "\n\n").slice(0, 24000),
  };
}

// the four things you can do with something, from Gmail's bar, the popup, the menu or the keyboard
const ACT = {
  setup: (tk, src) => CF.cap.ask(tk, { ask: "setup", go: true, source: src }),
  ask: (tk, src) => CF.cap.ask(tk, { ask: "", go: false, source: src }),
  async task(tk, src, text) {
    const classes = (await CF.store.local("classes", { list: [] })).list, c = CF.u.findClass(src.title + " " + src.text.slice(0, 400), classes);
    const words = text || CF.u.taskLine(src.kind === "selection" ? src.text.split("\n")[0] : src.title, c);
    const notes = [src.from && "From " + src.from + (src.date ? " · " + src.date : ""), src.kind !== "page" && src.text && CF.u.clip(src.text, 800)].filter(Boolean).join("\n\n");
    return CF.cap.capture(tk, { text: words, url: src.url, title: src.kind === "email" ? "Email" : CF.u.clip(src.title || "Link", 60), notes });
  },
  async note(tk, src) {
    const classes = (await CF.store.local("classes", { list: [] })).list, c = CF.u.findClass(src.title + " " + src.text.slice(0, 400), classes);
    const head = src.kind === "email" ? [src.from && "**From:** " + src.from, src.date && "**Sent:** " + src.date].filter(Boolean).join("\n") : "";
    const link = src.url ? `[${src.kind === "email" ? "Open in Gmail" : "Source"}](${src.url})` : "";
    const text = [head, src.text, link].filter(Boolean).join("\n\n");
    return CF.cap.note(tk, { title: CF.u.clip(CF.u.bareSubject(src.title).replace(/^(\[[^\]]{1,40}\]\s*)+/, "") || "From the web", 120), text, class: c ? c.code : null, tags: [src.kind === "email" ? "email" : "web"] });
  },
};
const DONE = {
  setup: () => ["Sent to Collegiapp", "Your AI is reading it. Check Collegiapp to apply what it finds."],
  ask: () => ["Opened in Collegiapp", "Pick what you want done with it there."],
  task: (r) => ["Added to Collegiapp", (r && r.title) || "A new task"],
  note: (r) => ["Saved to Collegiapp notes", (r && r.note && r.note.title) || "A new note"],
};
async function act(kind, src, text) {
  if (src && src.gmail) return { ok: false, error: "Open an email first, or select some text." };
  if (!src || !(src.text || src.url || src.title)) return { ok: false, error: "There's nothing here to send." };
  if ((kind === "setup" || kind === "ask") && !src.text) return { ok: false, error: "There's no text here to read. Select some first." };
  const r = await guarded((tk) => ACT[kind](tk, src, text));
  if (r.ok) r.done = DONE[kind](r.value);
  return r;
}
function notify(r) {
  const [title, message] = r.ok ? r.done : ["Collegiapp", r.error];
  api.notifications.create({ type: "basic", iconUrl: api.runtime.getURL("icons/icon-96.png"), title, message: String(message || "") }).catch(() => {});
}

menus.onClicked.addListener(async (info, tab) => {
  const kind = String(info.menuItemId).replace(/^cf-/, "");
  if (!ACT[kind]) return;
  let src;
  if (info.linkUrl && !info.selectionText && kind === "task") src = { kind: "page", title: info.linkText || info.linkUrl, url: info.linkUrl, from: "", date: "", text: "" };
  else src = await grab(tab, info.selectionText);
  notify(await act(kind, src));
});

api.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== "setup-here") return;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab) notify(await act("setup", await grab(tab)));
});

api.runtime.onMessage.addListener((m, sender) => {
  switch (m.type) {
    case "status": return tick().then(async (st) => ({ st, paired: !!(await CF.store.local("cap", null)), pairing: await pairingNow() }));
    case "pair": return pair();
    case "unpair": return CF.store.setLocal("cap", null).then(() => tick());
    // from Gmail's bar: the email it read
    case "act": return act(m.act, m.source, m.text);
    // from the popup: whatever the active tab holds
    case "tabAct": return api.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => (tab ? act(m.act, await grab(tab), m.text) : { ok: false, error: "No tab." }));
    case "tabPeek": return api.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => (tab ? grab(tab) : null));
    case "capture": return guarded((tk) => CF.cap.capture(tk, { text: m.text, url: m.url || null, title: m.title || null }));
    case "doFirst": return guarded((tk) => CF.cap.doFirst(tk));
    case "classes": return CF.store.local("classes", { list: [] }).then((c) => c.list);
  }
  return undefined;
});
