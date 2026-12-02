/* The bridge's assistant routes (src-tauri/src/bridge.rs: /v1/notes, /v1/items, /v1/classes, /v1/capture) answered
   from Firestore, so the local MCP server's tools (integrations/claude-desktop/server.js `makeTools`) run here
   unchanged. The rules are the core's (crates/collegiapp-core/src/notes.rs and items.rs), ported; searching and
   quick add go through ui/js/engine.js, the JS mirror of the core's filter and quick-add grammar. Times are read in
   the time zone the user signed in from (process.env.TZ, set per request in app.js). */
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm"), crypto = require("crypto");
const { DEVICE } = require("./data");
const { Fail } = require("./ui/server.js");

// engine.js and store.js run as they do in the web app, on a window.CA of their own
const CA = (() => {
  const ctx = vm.createContext({ window: {}, crypto: crypto.webcrypto, console });
  for (const f of ["engine.js", "store.js"]) vm.runInContext(fs.readFileSync(path.join(__dirname, "ui", f), "utf8"), ctx, { filename: f });
  return ctx.window.CA;
})();
const E = CA.E, { itemIn, courseIn } = CA.store.convert;

const MAX_BYTES = 900000, PREVIEW_NOTE = 160, PREVIEW_ROW = 200;
const KINDS = ["task", "assignment", "exam", "quiz", "lab", "reading", "project", "class", "office_hours", "event", "ticket", "errand", "application", "note", "info"];
const STATUSES = ["inbox", "todo", "doing", "done", "dropped"];

const clip = (s, n) => Array.from(String(s)).slice(0, n).join("");
const tag = (t) => String(t).trim().replace(/^#+/, "").trim().replace(/\s/g, "-");
function addTags(tags, more) {
  for (const t of (more || []).map(tag).filter(Boolean)) if (!tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(t);
}
const isPinned = (it) => (it.tags || []).some((t) => t.toLowerCase() === "pinned");
const trimNl = (s) => String(s).replace(/^\n+|\n+$/g, "");
const iso = (t) => (t == null ? null : new Date(t).toISOString());

/* ── notes.rs: drawings as stand-ins, previews, checklists ── */

function pack(md) {
  const media = [];
  const text = String(md).replace(/\]\((data:image\/[A-Za-z+]+;base64,[A-Za-z0-9+/=]+)\)/g, (all, src) => {
    let n = media.indexOf(src) + 1;
    if (!n) n = media.push(src);
    return `](drawing:${n})`;
  });
  return { text, media };
}
const unpack = (md, media) => (media.length ? String(md).replace(/\]\(drawing:(\d+)\)/g, (all, n) => (media[+n - 1] ? `](${media[+n - 1]})` : all)) : String(md));
function checklist(md) {
  let done = 0, total = 0;
  for (const l of String(md).split("\n").map((x) => x.trimStart())) {
    const m = l.match(/^[-*] \[( |x|X)\]/);
    if (m) { total++; if (m[1] !== " ") done++; }
  }
  return total ? [done, total] : null;
}
function stripLine(l) {
  l = l.trim().replace(/^#+/, "").trimStart();
  for (const p of ["- [ ] ", "- [x] ", "- [X] ", "- ", "* ", "> "]) if (l.startsWith(p)) { l = l.slice(p.length); break; }
  return l.replace(/^\d+\. /, "").trim();
}
const unmark = (s) => s.replace(/[*`]/g, "").replace(/==/g, "").replace(/~~/g, "");
function preview(md) {
  const t = unmark(String(md).split("\n").map(stripLine).filter((l) => l && !l.startsWith("```") && l !== "---").join(" ").split(/\s+/).filter(Boolean).join(" "));
  if (Array.from(t).length <= PREVIEW_NOTE) return t;
  const cut = clip(t, PREVIEW_NOTE), sp = cut.lastIndexOf(" ");
  return (sp > 0 ? cut.slice(0, sp) : cut) + "…";
}
function titleOf(md) {
  const l = String(md).split("\n").map(stripLine).find((x) => x && !x.startsWith("```") && x !== "---" && !x.startsWith("![")) || "";
  return clip(unmark(l).trim(), 120);
}

/* ── items.rs: times and kinds ── */

// RFC 3339, or YYYY-MM-DD[T ]HH:MM[:SS] / a bare date (23:59 that day) in the user's time zone
function parseTime(s) {
  s = String(s).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([zZ]|[+-]\d{2}:\d{2})$/.test(s)) return Date.parse(s.replace(" ", "T"));
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  const bad = () => new Fail(`can't read the time "${s}"; write it like 2026-11-04T14:00 or 2026-11-04T14:00:00-08:00`);
  if (!m) throw bad();
  const [y, mo, d] = [+m[1], +m[2], +m[3]], h = m[4] == null ? 23 : +m[4], mi = m[4] == null ? 59 : +m[5], sec = +(m[6] || 0);
  const t = new Date(y, mo - 1, d, h, mi, sec);
  if (isNaN(t) || t.getMonth() !== mo - 1 || t.getDate() !== d) throw bad();
  return t.getTime();
}
function kindOf(name) {
  const k = String(name).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!KINDS.includes(k)) throw new Fail(`no kind called "${name}" (${KINDS.join(", ")})`);
  return k;
}

function newItem(title, kind) {
  const t = new Date().toISOString();
  return { id: crypto.randomUUID(), title, kind, status: "todo", course_id: null, due: null, end: null, est_minutes: null, priority: 0, weight_pct: null,
    tags: [], links: [], location: null, notes: "", interrupt: "none", source: { adapter: "manual", external_id: null, url: null }, snoozed_until: null,
    created_at: t, updated_at: t, updated_by: DEVICE, deleted: false };
}
const touch = (it) => Object.assign(it, { updated_at: new Date().toISOString(), updated_by: DEVICE });

/* ── the routes ── */

// api(method, path, body) for one signed-in user: { uid, rt } and the Firestore helpers from data.js
function routes(db, uid, rt) {
  async function state() {
    const { docs, settings } = await db.load(uid, rt);
    const courses = [], keyed = new Set();
    for (const [k, s] of Object.entries(settings)) {
      if (!k.startsWith("course.")) continue;
      keyed.add(k.slice(7));
      if (s && s.v && s.v.id) courses.push(s.v);
    }
    for (const d of docs) if (d.course && d.course.id && !keyed.has(d.course.id) && !courses.some((c) => c.id === d.course.id)) courses.push(d.course);
    const items = docs.map((d) => d.item).filter((it) => it && it.id && !it.deleted);
    return { items, courses, ui: courses.map(courseIn) };
  }
  const code = (it, courses) => { const c = it.course_id && courses.find((x) => x.id === it.course_id); return c ? c.code : null; };
  const courseOf = (it, courses) => (it.course_id && courses.find((x) => x.id === it.course_id)) || null;
  const save = (st, ...items) => db.write(uid, rt, items.map((item) => ({ item, course: courseOf(item, st.courses) })));

  function classId(name, courses) {
    const n = String(name).trim(), ui = courses.map(courseIn), lo = n.toLowerCase();
    const c = courses.find((x) => x.id.toLowerCase() === lo || x.code.toLowerCase() === lo)
      || E.findCourse(n.replace(/\s/g, "").toLowerCase(), ui, true)
      || n.toLowerCase().split(/\s+/).map((w) => E.findCourse(w, ui, true)).find(Boolean);
    if (!c) throw new Fail(`no class called "${n}" (list_classes shows them)`);
    return c.id;
  }
  function query(st, q, sortBy) {
    const terms = E.parseFilter(q), ctx = { now: Date.now(), courses: st.ui };
    return st.items.filter((it) => E.matchItem(itemIn(it), terms, ctx)).sort(sortBy);
  }

  const summary = (it, st) => ({
    id: it.id, title: it.title, class: it.course_id ? code(it, st.courses) || it.course_id : null, tags: it.tags || [], pinned: isPinned(it),
    archived: it.status === "done" || it.status === "dropped", updated: it.updated_at, checklist: checklist(it.notes || ""), preview: preview(pack(it.notes || "").text),
  });
  const row = (it, st) => ({
    id: it.id, title: it.title, kind: it.kind, status: it.status, class: code(it, st.courses), due: it.due || null, end: it.end || null, location: it.location || null,
    tags: it.tags || [], priority: it.priority || 0, est_minutes: it.est_minutes == null ? null : it.est_minutes, source: (it.source && it.source.adapter) || "manual",
    notes: it.notes || "", links: (it.links || []).map((l) => l.url),
  });
  const find = (st, id, note) => {
    const it = st.items.find((x) => x.id === decodeURIComponent(id) && (x.kind === "note") === note);
    if (!it) throw new Fail(note ? "no such note (search_notes shows their ids)" : "no such item (search_items shows their ids)");
    return it;
  };
  const limit = (q, d) => Math.min(100, Math.max(1, parseInt(q.get("limit"), 10) || d));
  const yes = (v) => v === "1" || v === "true";

  const notes = {
    async list(q) {
      const st = await state();
      const rows = query(st, `kind:note${yes(q.get("archived")) ? "" : " is:open"} ${q.get("q") || ""}`, (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
      rows.sort((a, b) => isPinned(b) - isPinned(a));
      return { notes: rows.slice(0, limit(q, 20)).map((it) => summary(it, st)) };
    },
    async read(id) {
      const st = await state(), it = find(st, id, true);
      return { note: Object.assign(summary(it, st), { text: pack(it.notes || "").text }) };
    },
    async create(b) {
      const st = await state(), text = trimNl(b.text || "");
      const title = clip(String(b.title || "").trim(), 200) || titleOf(text);
      if (!title) throw new Fail("a note needs a title or some text");
      if (Buffer.byteLength(text) > MAX_BYTES) throw new Fail(`that would make the note bigger than ${MAX_BYTES / 1000} KB, too big to sync; start a new note`);
      const it = newItem(title, "note");
      it.notes = text;
      if (b.class && String(b.class).trim()) it.course_id = classId(b.class, st.courses);
      addTags(it.tags, b.tags);
      if (b.pinned) addTags(it.tags, ["pinned"]);
      await save(st, it);
      return { note: summary(it, st), changed: true };
    },
    async edit(id, e) {
      const st = await state(), it = find(st, id, true);
      if (typeof e.text === "string" && typeof e.append === "string") throw new Fail("send either text (to replace the note) or append, not both");
      const { media } = pack(it.notes || "");
      let text = it.notes || "";
      if (typeof e.text === "string") text = unpack(trimNl(e.text), media);
      const a = typeof e.append === "string" ? trimNl(e.append) : "";
      if (a.trim()) { const head = text.trimEnd(), add = unpack(a, media); text = head ? `${head}\n\n${add}` : add; }
      if (Buffer.byteLength(text) > MAX_BYTES && text.length > (it.notes || "").length) throw new Fail(`that would make the note bigger than ${MAX_BYTES / 1000} KB, too big to sync; start a new note`);
      const next = JSON.parse(JSON.stringify(it));
      next.notes = text;
      if (typeof e.title === "string" && e.title.trim()) next.title = clip(e.title.trim(), 200);
      if (typeof e.class === "string") next.course_id = e.class.trim() ? classId(e.class, st.courses) : null;
      const remove = (e.remove_tags || []).map(tag), add = [...(e.add_tags || [])];
      if (e.pinned === true) add.push("pinned"); else if (e.pinned === false) remove.push("pinned");
      next.tags = (next.tags || []).filter((t) => !remove.some((r) => r.toLowerCase() === t.toLowerCase()));
      addTags(next.tags, add);
      if (e.archived === true) next.status = "done";
      else if (e.archived === false && (it.status === "done" || it.status === "dropped")) next.status = "todo";
      const changed = ["notes", "title", "course_id", "status"].some((k) => next[k] !== it[k]) || JSON.stringify(next.tags) !== JSON.stringify(it.tags);
      if (changed) await save(st, touch(next));
      return { note: summary(changed ? next : it, st), changed };
    },
  };

  const items = {
    async list(q) {
      const st = await state();
      const due = (it) => (it.due ? Date.parse(it.due) : Infinity);
      const rows = query(st, `-kind:note${yes(q.get("all")) ? "" : " is:open"} ${q.get("q") || ""}`, (a, b) => due(a) - due(b));
      return { items: rows.slice(0, limit(q, 30)).map((it) => Object.assign(row(it, st), { notes: clip(it.notes || "", PREVIEW_ROW) })) };
    },
    async read(id) {
      const st = await state();
      return { item: row(find(st, id, false), st) };
    },
    async create(n) {
      const st = await state(), title = String(n.title || "").trim();
      if (!title) throw new Fail("it needs a title");
      const due = n.due != null ? parseTime(n.due) : null, end = n.end != null ? parseTime(n.end) : null;
      const kind = n.kind && String(n.kind).trim() ? kindOf(n.kind) : due != null && end != null ? "event" : "task";
      if (kind === "note") throw new Fail("make notes with create_note");
      if (due != null && end != null && end < due) throw new Fail("it ends before it starts");
      const it = newItem(title, kind);
      it.due = iso(due);
      it.end = iso(end != null ? end : E.SCHEDULED(kind) && due != null ? due + 36e5 : null);
      it.location = (n.location && String(n.location).trim()) || null;
      it.notes = n.notes ? String(n.notes) : "";
      it.priority = Math.min(3, Math.max(0, n.priority | 0));
      it.est_minutes = n.est_minutes > 0 ? n.est_minutes | 0 : null;
      if (n.class && String(n.class).trim()) it.course_id = classId(n.class, st.courses);
      addTags(it.tags, n.tags);
      await save(st, it);
      return { item: row(it, st), changed: true };
    },
    async edit(id, c) {
      const st = await state(), it = find(st, id, false), next = JSON.parse(JSON.stringify(it));
      if (c.delete) {
        next.deleted = true;
        await save(st, touch(next));
        return { item: row(it, st), changed: true, deleted: true };
      }
      if (typeof c.title === "string") { if (!c.title.trim()) throw new Fail("the title can't be empty"); next.title = c.title.trim(); }
      if (typeof c.kind === "string") {
        const k = kindOf(c.kind);
        if (k === "note") throw new Fail("notes are changed with update_note");
        next.kind = k;
      }
      if (typeof c.status === "string") {
        if (!STATUSES.includes(c.status)) throw new Fail(`no status called "${c.status}" (inbox, todo, doing, done, dropped)`);
        next.status = c.status;
      }
      if (typeof c.class === "string") next.course_id = c.class.trim() ? classId(c.class, st.courses) : null;
      if (typeof c.due === "string") next.due = iso(parseTime(c.due));
      if (typeof c.end === "string") next.end = iso(parseTime(c.end));
      if (next.due && next.end && Date.parse(next.end) < Date.parse(next.due)) throw new Fail("it would end before it starts");
      if (typeof c.location === "string") next.location = c.location.trim() || null;
      if (typeof c.notes === "string") next.notes = c.notes;
      if (typeof c.append_notes === "string" && c.append_notes.trim()) next.notes = (next.notes ? next.notes + "\n\n" : "") + c.append_notes.trimEnd();
      addTags(next.tags, c.add_tags);
      for (const t of (c.remove_tags || []).map(tag)) next.tags = next.tags.filter((x) => x.toLowerCase() !== t.toLowerCase());
      if (Number.isInteger(c.priority)) next.priority = Math.min(3, Math.max(0, c.priority));
      if (Number.isInteger(c.est_minutes)) next.est_minutes = c.est_minutes > 0 ? c.est_minutes : null;
      const same = (a, b) => (a && b && /T/.test(a) && /T/.test(b) ? Date.parse(a) === Date.parse(b) : a === b);
      const changed = Object.keys(next).some((k) => (typeof next[k] === "object" && next[k] !== null ? JSON.stringify(next[k]) !== JSON.stringify(it[k]) : !same(next[k], it[k])));
      if (changed) await save(st, touch(next));
      return { item: row(changed ? next : it, st), changed };
    },
  };

  async function classes() {
    const st = await state();
    return { classes: st.courses.map((c) => ({ id: c.id, code: c.code, title: c.title || "", aliases: c.aliases || [], quarter: c.quarter || "", hidden: c.included === false })) };
  }

  // one quick-add line (quickadd.rs into_item, with whenfree placed by engine.js fitFree)
  async function capture(b) {
    const text = String(b.text || "");
    if (!text.trim()) throw new Fail("nothing to add");
    const st = await state(), now = Date.now();
    const d = E.fitFree(E.parseQuick(text, now, st.ui), st.items.map(itemIn), now);
    const links = (d.links || []).map((u) => ({ label: clip(E.linkLabel(u), 80), url: u }));
    const it = newItem(d.title.trim() || (links[0] && links[0].label) || "(untitled)", d.kind || "task");
    it.status = d.due != null || d.course || it.kind === "note" ? "todo" : "inbox";
    Object.assign(it, { course_id: d.course || null, due: iso(d.due), end: iso(d.end), est_minutes: d.est == null ? null : Math.round(d.est), priority: d.pri || 0,
      tags: d.tags || [], location: d.location || null, links });
    if (it.kind === "note") it.notes = links.map((l) => l.url).join("\n");
    await save(st, it);
    return { title: it.title };
  }

  // the bridge's routing (bridge.rs), with its answers' shapes
  return async function api(method, p, body) {
    const u = new URL(p, "http://x"), q = u.searchParams, b = body || {};
    const sub = (pre) => u.pathname.startsWith(pre) && u.pathname.length > pre.length ? u.pathname.slice(pre.length) : null;
    if (method === "GET" && u.pathname === "/v1/notes") return notes.list(q);
    if (method === "POST" && u.pathname === "/v1/notes") return notes.create(b);
    if (sub("/v1/notes/")) return method === "GET" ? notes.read(sub("/v1/notes/")) : notes.edit(sub("/v1/notes/"), b);
    if (method === "GET" && u.pathname === "/v1/items") return items.list(q);
    if (method === "POST" && u.pathname === "/v1/items") return items.create(b);
    if (sub("/v1/items/")) return method === "GET" ? items.read(sub("/v1/items/")) : items.edit(sub("/v1/items/"), b);
    if (method === "GET" && u.pathname === "/v1/classes") return classes();
    if (method === "POST" && u.pathname === "/v1/capture") return capture(b);
    throw new Fail("not found");
  };
}

module.exports = { routes, parseTime, pack, unpack, preview, titleOf };
