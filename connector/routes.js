/* The bridge's assistant routes (src-tauri/src/bridge.rs: /v1/notes, /v1/items, /v1/projects, /v1/classes, /v1/capture) answered
   from Firestore, so the local MCP server's tools (integrations/claude-desktop/server.js `makeTools`) run here
   unchanged. The rules are the core's (crates/collegiapp-core/src/notes.rs, items.rs and plans.rs), ported; searching and
   quick add go through ui/js/engine.js, the JS mirror of the core's filter and quick-add grammar. Times are read in
   the time zone the user signed in from (process.env.TZ, set per request in app.js). */
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm"), crypto = require("crypto");
const { DEVICE } = require("./data");
const { pictures } = require("./pictures");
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
      const { text, media } = pack(it.notes || "");
      return { note: Object.assign(summary(it, st), { text }, pictures(media)) };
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

  // attach web addresses an item doesn't have yet (items.rs add_links)
  function linkUp(links, urls) {
    for (const u of (Array.isArray(urls) ? urls : []).map((x) => String(x).trim()).filter(Boolean)) {
      if (!/^https?:\/\//.test(u)) throw new Fail(`"${u}" isn't a link; a link starts with https://`);
      if (!links.some((l) => l.url === u)) links.push({ label: clip(E.linkLabel(u), 80), url: u });
    }
  }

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
      linkUp(it.links, n.links);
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
      next.links = next.links || []; linkUp(next.links, c.add_links);
      for (const u of (Array.isArray(c.remove_links) ? c.remove_links : []).map((x) => String(x).trim())) next.links = next.links.filter((l) => l.url !== u);
      if (Number.isInteger(c.priority)) next.priority = Math.min(3, Math.max(0, c.priority));
      if (Number.isInteger(c.est_minutes)) next.est_minutes = c.est_minutes > 0 ? c.est_minutes : null;
      const same = (a, b) => (a && b && /T/.test(a) && /T/.test(b) ? Date.parse(a) === Date.parse(b) : a === b);
      const changed = Object.keys(next).some((k) => (typeof next[k] === "object" && next[k] !== null ? JSON.stringify(next[k]) !== JSON.stringify(it[k]) : !same(next[k], it[k])));
      if (changed) await save(st, touch(next));
      return { item: row(changed ? next : it, st), changed };
    },
  };

  /* plans.rs: projects. A project, its checkpoints and its steps are items tied by `plan` { id, role, checkpoint }. */
  const role = (it) => (it.plan && it.plan.role) || null;
  const isOpen = (it) => !it.deleted && it.status !== "done" && it.status !== "dropped";
  const t = (s) => (s ? Date.parse(s) : null);
  const text = (s) => (typeof s === "string" && s.trim() ? s.trim() : null);
  function parts(items, id) {
    const key = (it) => [it.due ? 0 : 1, t(it.due) || 0, t(it.created_at) || 0];
    return items.filter((it) => !it.deleted && it.status !== "dropped" && it.plan && it.plan.id === id && it.plan.role !== "project")
      .sort((a, b) => { const x = key(a), y = key(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0); });
  }
  const stepRow = (it, now) => ({ id: it.id, title: it.title, status: it.status, due: it.due || null, behind: isOpen(it) && !!it.due && t(it.due) < now,
    est_minutes: it.est_minutes == null ? null : it.est_minutes, notes: it.notes || "", links: (it.links || []).map((l) => l.url) });
  function projectSummary(root, st, now) {
    const d = new Date(now), t0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), t1 = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    const ps = parts(st.items, root.id), archived = !isOpen(root), live = ps.filter((it) => isOpen(it) && !archived), dues = ps.filter((it) => it.due).map((it) => t(it.due));
    const next = ps.find((it) => role(it) === "checkpoint" && isOpen(it));
    return { id: root.id, title: root.title, class: code(root, st.courses), archived, notes: root.notes || "", links: (root.links || []).map((l) => l.url),
      done: ps.filter((it) => it.status === "done").length, total: ps.length, behind: live.filter((it) => it.due && t(it.due) < now).length,
      today: live.filter((it) => it.due && t(it.due) >= Math.max(now, t0) && t(it.due) < t1).length,
      start: dues.length ? iso(Math.min(...dues)) : null, end: dues.length ? iso(Math.max(...dues)) : null, next_checkpoint: next ? [next.title, next.due || null] : null };
  }
  function projectDetail(root, st, now) {
    const ps = parts(st.items, root.id), cps = ps.filter((it) => role(it) === "checkpoint");
    const under = (cp) => ps.filter((it) => role(it) === "step" && ((it.plan.checkpoint && cps.some((c) => c.id === it.plan.checkpoint) ? it.plan.checkpoint : null) === cp)).map((it) => stepRow(it, now));
    return Object.assign(projectSummary(root, st, now), { checkpoints: cps.map((c) => Object.assign(stepRow(c, now), { steps: under(c.id) })), steps: under(null) });
  }
  const findProject = (st, id) => {
    const it = st.items.find((x) => x.id === decodeURIComponent(id) && role(x) === "project");
    if (!it) throw new Fail("no such project (list_projects shows their ids)");
    return it;
  };
  function addLinks(links, urls) {
    for (const u of (urls || []).map((x) => String(x).trim()).filter(Boolean)) if (!links.some((l) => l.url === u)) links.push({ label: clip(E.linkLabel(u), 80), url: u });
  }
  // makes a project's items, each a millisecond after the last so those on one day keep their order
  function maker(project, course) {
    const base = Date.now();
    let n = 0;
    const m = {
      project, course,
      make(title, r, checkpoint) {
        title = String(title || "").trim();
        if (!title) throw new Fail(r === "checkpoint" ? "a checkpoint needs a title" : r === "project" ? "a project needs a title" : "a step needs a title");
        const it = newItem(title, r === "project" ? "info" : "task");
        it.created_at = new Date(base + ++n).toISOString();
        it.updated_at = new Date(base).toISOString();
        it.course_id = m.course || null;
        it.plan = Object.assign({ id: m.project, role: r }, checkpoint ? { checkpoint } : {});
        return it;
      },
      step(s, checkpoint) {
        const it = m.make(s && s.title, "step", checkpoint);
        it.due = s.due != null ? iso(parseTime(s.due)) : null;
        it.notes = s.notes ? String(s.notes) : "";
        it.est_minutes = s.est_minutes > 0 ? s.est_minutes | 0 : null;
        addLinks(it.links, s.links);
        return it;
      },
      checkpoint(c, out) {
        const it = m.make(c && c.title, "checkpoint", null);
        it.due = c.due != null ? iso(parseTime(c.due)) : null;
        it.notes = c.notes ? String(c.notes) : "";
        const steps = (c.steps || []).map((s) => m.step(s, it.id));
        it.created_at = new Date(base + ++n).toISOString(); // after its steps, so on its own day it comes last
        out.push(...steps, it);
      },
    };
    return m;
  }
  function shiftDay(due, days) { const d = new Date(due); d.setDate(d.getDate() + days); return d.toISOString(); }

  const projects = {
    async list(q) {
      const st = await state(), now = Date.now();
      const rows = st.items.filter((it) => role(it) === "project").map((it) => projectSummary(it, st, now)).filter((p) => yes(q.get("all")) || !p.archived);
      const k = (p) => [p.archived ? 1 : 0, p.start ? 0 : 1, p.start ? Date.parse(p.start) : 0];
      rows.sort((a, b) => { const x = k(a), y = k(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || (a.title < b.title ? -1 : 1); });
      return { projects: rows };
    },
    async read(id) {
      const st = await state();
      return { project: projectDetail(findProject(st, id), st, Date.now()) };
    },
    async create(n) {
      const st = await state();
      if (!String(n.title || "").trim()) throw new Fail("a project needs a title");
      const m = maker(null, text(n.class) ? classId(n.class, st.courses) : null);
      const root = m.make(n.title, "project", null);
      root.plan.id = m.project = root.id;
      root.notes = n.notes ? String(n.notes) : "";
      addLinks(root.links, n.links);
      addTags(root.tags, n.tags);
      const out = [root];
      for (const c of n.checkpoints || []) m.checkpoint(c, out);
      for (const s of n.steps || []) out.push(m.step(s, null));
      await save(st, ...out);
      st.items.push(...out);
      return { project: projectDetail(root, st, Date.now()), changed: true, added: out.length - 1 };
    },
    async edit(id, u) {
      const st = await state(), root0 = findProject(st, id), pid = root0.id;
      const old = st.items.filter((it) => !it.deleted && it.plan && it.plan.id === pid), work = JSON.parse(JSON.stringify(old));
      const root = work.find((it) => it.id === pid), m = maker(pid, root0.course_id || null);
      let added = 0;
      if (typeof u.title === "string") { if (!u.title.trim()) throw new Fail("the title can't be empty"); root.title = u.title.trim(); }
      if (typeof u.notes === "string") root.notes = u.notes;
      if (text(u.append_notes)) root.notes = (root.notes ? root.notes + "\n\n" : "") + text(u.append_notes);
      addLinks(root.links, u.add_links);
      if (u.archived === true) { root.status = "done"; for (const it of work) if (it.id !== pid && isOpen(it)) it.status = "dropped"; }
      else if (u.archived === false) root.status = "todo";
      if (typeof u.class === "string") {
        const c = u.class.trim() ? classId(u.class, st.courses) : null;
        for (const it of work) it.course_id = c;
        m.course = c;
      }
      const part = (raw, what) => {
        if (!text(raw)) throw new Fail(`${what} needs an id (read_project shows them)`);
        const it = work.find((x) => x.id === text(raw) && x.id !== pid);
        if (!it) throw new Fail(`no step or checkpoint with the id ${text(raw)} in this project`);
        return it;
      };
      const checkpointOf = (raw) => {
        const it = work.find((x) => x.id === String(raw).trim() && role(x) === "checkpoint");
        if (!it) throw new Fail(`no checkpoint with the id ${String(raw).trim()} in this project`);
        return it.id;
      };
      for (const op of u.ops || []) {
        const name = String((op && op.op) || "").trim();
        if (name === "add_step") {
          work.push(m.step({ title: op.title, due: op.due, notes: op.notes, est_minutes: op.est_minutes, links: op.links }, text(op.checkpoint) ? checkpointOf(op.checkpoint) : null));
          added++;
        } else if (name === "add_checkpoint") {
          const before = work.length;
          m.checkpoint({ title: op.title, due: op.due, notes: op.notes, steps: op.steps }, work);
          added += work.length - before;
        } else if (name === "edit") {
          const it = part(op.id, "edit");
          const cp = typeof op.checkpoint === "string" ? (op.checkpoint.trim() ? checkpointOf(op.checkpoint) : "") : undefined;
          if (typeof op.title === "string") { if (!op.title.trim()) throw new Fail("the title can't be empty"); it.title = op.title.trim(); }
          if (typeof op.due === "string") it.due = iso(parseTime(op.due));
          if (typeof op.notes === "string") it.notes = op.notes;
          if (text(op.append_notes)) it.notes = (it.notes ? it.notes + "\n\n" : "") + text(op.append_notes);
          if (Number.isInteger(op.est_minutes)) it.est_minutes = op.est_minutes > 0 ? op.est_minutes : null;
          addLinks(it.links, op.links);
          if (typeof op.status === "string") {
            if (!["todo", "doing", "done", "dropped"].includes(op.status)) throw new Fail(`no status called "${op.status}" (todo, doing, done, dropped)`);
            it.status = op.status;
          }
          if (cp !== undefined) {
            if (role(it) !== "step") throw new Fail("only a step goes under a checkpoint");
            if (cp) it.plan.checkpoint = cp; else delete it.plan.checkpoint;
          }
        } else if (name === "adopt") {
          if (!text(op.id)) throw new Fail("adopt needs the id of an item on the list (search_items shows them)");
          const it = st.items.find((x) => x.id === text(op.id) && x.kind !== "note");
          if (!it) throw new Fail(`no item with the id ${text(op.id)} on the list`);
          if (it.plan) throw new Fail(`"${it.title}" is already part of a project`);
          const mine = JSON.parse(JSON.stringify(it));
          mine.plan = Object.assign({ id: pid, role: "step" }, text(op.checkpoint) ? { checkpoint: checkpointOf(op.checkpoint) } : {});
          old.push(it); work.push(mine);
        } else if (name === "drop") {
          const it = part(op.id, "drop");
          it.deleted = true;
          for (const x of work) if (x.plan.checkpoint === it.id) delete x.plan.checkpoint; // its steps stay, loose
        } else if (name === "shift") {
          if (!Number.isInteger(op.days) || !op.days) throw new Fail("shift needs days, like 2 or -1");
          let from = null;
          if (text(op.from)) {
            const d = text(op.from).match(/^(\d{4})-(\d{2})-(\d{2})$/);
            from = d ? new Date(+d[1], +d[2] - 1, +d[3]).getTime() : parseTime(op.from);
          }
          const cp = text(op.checkpoint) ? checkpointOf(op.checkpoint) : null;
          for (const it of work) {
            if (it.id === pid || !isOpen(it) || !it.due) continue;
            if (cp && it.id !== cp && it.plan.checkpoint !== cp) continue;
            if (from != null && t(it.due) < from) continue;
            it.due = shiftDay(it.due, op.days);
          }
        } else throw new Fail(`no operation called "${name}" (add_step, add_checkpoint, edit, adopt, drop, shift)`);
      }
      const out = [];
      let changed = 0, dropped = 0;
      const same = (a, b) => JSON.stringify(Object.assign({}, a, { due: t(a.due) })) === JSON.stringify(Object.assign({}, b, { due: t(b.due) }));
      for (const it of work) {
        const o = old.find((x) => x.id === it.id);
        if (!o) { if (it.deleted) added--; else out.push(it); continue; }
        if (same(o, it)) continue;
        if (it.deleted) dropped++; else changed++;
        out.push(touch(it));
      }
      if (out.length) {
        await save(st, ...out);
        for (const it of out) { const i = st.items.findIndex((x) => x.id === it.id); if (i >= 0) st.items[i] = it; else st.items.push(it); }
        st.items = st.items.filter((it) => !it.deleted);
      }
      const now = st.items.find((x) => x.id === pid);
      return { project: projectDetail(now, st, Date.now()), changed: out.length > 0, added, edited: changed, dropped };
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
    if (method === "GET" && u.pathname === "/v1/projects") return projects.list(q);
    if (method === "POST" && u.pathname === "/v1/projects") return projects.create(b);
    if (sub("/v1/projects/")) return method === "GET" ? projects.read(sub("/v1/projects/")) : projects.edit(sub("/v1/projects/"), b);
    if (method === "GET" && u.pathname === "/v1/items") return items.list(q);
    if (method === "POST" && u.pathname === "/v1/items") return items.create(b);
    if (sub("/v1/items/")) return method === "GET" ? items.read(sub("/v1/items/")) : items.edit(sub("/v1/items/"), b);
    if (method === "GET" && u.pathname === "/v1/classes") return classes();
    if (method === "POST" && u.pathname === "/v1/capture") return capture(b);
    throw new Fail("not found");
  };
}

module.exports = { routes, parseTime, pack, unpack, preview, titleOf };
