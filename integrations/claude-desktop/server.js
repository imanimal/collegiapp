#!/usr/bin/env node
/* Collegiapp's MCP server: Claude Desktop, Claude Code or any MCP client can search, read and write your notes and
   add items from a chat, through the app's bridge on 127.0.0.1:4747 (src-tauri/src/bridge.rs). Plain Node, no
   dependencies, MCP over stdio (one JSON-RPC message per line).

   The app has to be running (in the tray is enough); if it isn't, the first call starts it. The first call also asks
   you in the app to allow the connection, with a code the chat shows too, and the token it gets back is kept in
   ~/.collegiapp/assistant.json for every client on this computer. COLLEGIAPP_BRIDGE and COLLEGIAPP_TOKEN_FILE point
   it somewhere else (tests). */
"use strict";
const http = require("http"), fs = require("fs"), os = require("os"), path = require("path"), { spawn } = require("child_process");

// the manifest beside it carries the version (the app stamps its own when it hands the server out, src-tauri/src/mcp.rs)
const VERSION = (() => { try { return require("./manifest.json").version; } catch (e) { return "0.0.0"; } })();
const BRIDGE = new URL(process.env.COLLEGIAPP_BRIDGE || "http://127.0.0.1:4747");
const TOKEN_FILE = process.env.COLLEGIAPP_TOKEN_FILE || path.join(os.homedir(), ".collegiapp", "assistant.json");
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const PAIR_WAIT = 50e3, PAIR_TTL = 115e3, START_WAIT = 25e3;

const MARKDOWN = `COLLEGIAPP MARKDOWN (the only formatting a note can hold)
- # Heading 1, ## Heading 2, ### Heading 3 (no deeper). The title is the note's own field, so the text doesn't start with a heading that repeats it.
- A blank line separates paragraphs; a single newline is a line break inside one.
- **bold**, *italic*, <u>underline</u>, ~~strikethrough~~, ==highlight==, \`inline code\`, [link text](https://example.com); a bare https:// link also works.
- "- " bullets, "1. " numbered items, "- [ ] " and "- [x] " checklist items. Nest any list by indenting two spaces.
- "> " quotes. A callout is a quote whose first line is [!NOTE], [!TIP], [!IMPORTANT] or [!WARNING].
- Code blocks fenced with \`\`\` (a language after the opening fence is fine), a divider is ---, tables use | pipes | with a | --- | line under the header row.
- Drawings appear as ![Drawing|center 40%](drawing:1). Keep each one exactly as written, where it belongs unless the user asks to move it; you can't make new ones.
- Nothing else: no HTML besides <u>, no other images, footnotes, math markup or heading levels past ###. Write formulas in plain text or \`code\`.
- Headings in sentence case. Students skim: short paragraphs, lists where they help, ==highlight== only the few things to remember.`;

const GRAMMAR = `Each task is one line in Collegiapp's quick-add grammar: the words left over are the title. A class like 130a or cs16 sets the course; dates like fri, tmr, 11/12, "in 3d"; times like 5pm or 11:59p; a range like 2-3pm (or "5pm for 1h") gives it an end and makes it an event unless a kind word says otherwise; ~2h is an estimate; ! !! !!! is priority; #tag; @place; whenfree moves it to the nearest slot clear of classes and events. Words like hw, lab, quiz, midterm, final, read, project, apply or oh set the kind. Example: pa3 130a fri 11:59p ~4h !!`;

const INSTRUCTIONS = `Collegiapp is the user's planner and notes app (they're a university student). These tools reach it on this computer while it runs, even in the tray, so the user doesn't have to open it.
- When the user asks to save, jot, write up or keep something in their notes, write it with create_note. To add to a note they already have, find it with search_notes and use append_to_note. Say what you saved; don't repeat the whole note in the chat unless asked.
- Notes tagged #ai hold the user's standing rules for notes an AI writes: search "#ai" before writing and follow them.
- update_note with text replaces the whole note (the old text goes to the app's trash). Read it first and keep every fact, link, number, date and checkbox the user wrote unless they asked you to drop it. Prefer append_to_note for additions.
- Everything else on the user's list (tasks, assignments, exams, classes, events, appointments) is an item. Look before you act: search_items finds them (its query takes words plus kind:event, due:today, due<=week, course:130a, status:todo), read_item shows one in full, update_item changes, finishes (status done) or deletes one, and add_item puts a new event or task on the list with real times. Both attach links (links on add_item, add_links and remove_links on update_item): when the user gives you a page, video or document for an item, attach it instead of pasting it into the notes. The user's Google Calendar events arrive as items too, and an item you add here shows in the app on every device they sync.
- A project is a long-term plan the user follows a day at a time: small dated steps grouped under checkpoints (milestones). list_projects shows each with its progress and how many steps are behind, read_project shows every checkpoint and step with its id, create_project makes one in a single call, and update_project changes one with a batch of operations (add_step, add_checkpoint, edit, adopt, drop, shift). Read a project before you change it and name steps by id, so what the user checked off stays checked off. Keep each step small and concrete, something to do in one sitting on its day; a day off has no step. A missed step keeps its date and shows as behind until the user does it or you move it, so when they fall behind, replan with shift or edit instead of deleting.
- Write times as the user's local time like 2026-11-04T14:00, or with an offset. Check today's date before you resolve "tomorrow" or "Friday".
- File a note under a class when it's for one (list_classes shows them; a code like "CMPSC 130A" or an alias works).
- The first call asks the user to click Allow in Collegiapp. If a tool says it's waiting for that, tell the user the code and to click Allow, then try again.

${MARKDOWN}`;

class Fail extends Error {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ───────────── the bridge ───────────── */

function request(method, p, body, token) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Accept: "application/json" };
    if (data) Object.assign(headers, { "Content-Type": "application/json", "Content-Length": data.length });
    if (token) headers.Authorization = "Bearer " + token;
    const req = http.request({ host: BRIDGE.hostname, port: BRIDGE.port || 80, method, path: p, headers, timeout: 15e3 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"); } catch (e) { /* not JSON */ }
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on("timeout", () => req.destroy(new Error("Collegiapp didn't answer")));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

const saved = {
  load() { try { return JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8")); } catch (e) { return null; } },
  save(v) { fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true }); fs.writeFileSync(TOKEN_FILE, JSON.stringify(v, null, 2) + "\n", { mode: 0o600 }); },
  clear() { try { fs.unlinkSync(TOKEN_FILE); } catch (e) { /* already gone */ } },
};

async function up() {
  try { const r = await request("GET", "/v1/ping"); return r.status === 200 && !!r.body && r.body.app === "collegiapp"; } catch (e) { return false; }
}

// Start the installed app in the tray. On Windows it goes through Explorer: Claude Desktop is an MSIX package that
// redirects its children's AppData, so a direct start would run a private copy of the app with its own data.
function launch() {
  const quiet = { detached: true, stdio: "ignore" };
  try {
    if (process.platform === "win32") {
      const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
      spawn("explorer.exe", [path.join(local, "Collegiapp", "collegiapp.exe")], quiet).unref();
    } else if (process.platform === "darwin") spawn("open", ["-g", "-a", "Collegiapp", "--args", "--minimized"], quiet).unref();
    else spawn("collegiapp", ["--minimized"], quiet).unref();
  } catch (e) { /* not installed where we looked */ }
}

let starting = null;
async function ready() {
  if (await up()) return;
  if (!starting) starting = (async () => {
    if (!process.env.COLLEGIAPP_BRIDGE) launch();
    for (const end = Date.now() + START_WAIT; Date.now() < end;) { await sleep(1000); if (await up()) return; }
    throw new Fail("Collegiapp isn't running and didn't start. Open it (it can stay in the tray), then try again.");
  })().finally(() => { starting = null; });
  return starting;
}

// Ask the app to allow this client: it shows a code and Allow; the client polls until you answer. Calls made while
// one request is open share it.
let client = "Claude", pending = null, pairing = null;
async function pair() {
  if (!pending || Date.now() - pending.at > PAIR_TTL) {
    const r = await request("POST", "/v1/pair", { name: client, kind: "assistant" });
    if (r.status !== 200 || !r.body || !r.body.id) throw new Fail("Collegiapp didn't take the connection request: " + errText(r));
    pending = { id: r.body.id, code: r.body.code, at: Date.now() };
  }
  for (const end = Date.now() + PAIR_WAIT; Date.now() < end;) {
    const r = await request("GET", "/v1/pair/" + pending.id), st = r.body && r.body.status;
    if (st === "allowed" && r.body.token) {
      pending = null;
      saved.save({ token: r.body.token, name: client, paired: new Date().toISOString() });
      return r.body.token;
    }
    if (st === "denied") { pending = null; throw new Fail("Collegiapp wasn't allowed to connect (Don't allow). Ask again for a new request."); }
    if (st === "expired") { pending = null; throw new Fail("The connection request in Collegiapp expired. Ask again for a new one."); }
    await sleep(1000);
  }
  throw new Fail(`Waiting for you to allow ${client} in Collegiapp: click Allow in its window (the code there is ${pending.code}), then ask again.`);
}
const pairOnce = () => pairing || (pairing = pair().finally(() => { pairing = null; }));

function errText(r) {
  const e = r.body && r.body.error;
  if (r.status === 404 && e === "not found") return "this Collegiapp is too old for notes from a chat; update it (tray › Check for updates)";
  return e || "HTTP " + r.status;
}

async function bridgeApi(method, p, body) {
  await ready();
  let token = (saved.load() || {}).token || (await pairOnce());
  let r = await request(method, p, body, token);
  if (r.status === 401) { // forgotten in Connect sources: ask again
    saved.clear();
    token = await pairOnce();
    r = await request(method, p, body, token);
  }
  if (r.status >= 400) throw new Fail(errText(r));
  return r.body;
}

/* ───────────── what the tools say ───────────── */

const day = (t) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
function about(n) {
  return [n.class, ...(n.tags || []).filter((t) => t.toLowerCase() !== "pinned").map((t) => "#" + t), n.pinned && "pinned", n.archived && "archived",
    n.checklist && `${n.checklist[0]}/${n.checklist[1]} done`, "edited " + day(n.updated)].filter(Boolean).join(" · ");
}
const line = (n) => `- "${n.title}" (id ${n.id}) · ${about(n)}${n.preview ? "\n  " + n.preview : ""}`;
const str = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
const list = (v) => (Array.isArray(v) ? v.map(str) : typeof v === "string" && v.trim() ? [v] : []);
const needId = (a, what = "note") => { const id = str(a.id).trim(); if (!id) throw new Fail(`Which ${what}? Pass its id from search_${what}s.`); return encodeURIComponent(id); };
const SCHEDULED = ["class", "event", "ticket", "office_hours"];
const clock = (t) => new Date(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const when = (t) => new Date(t).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
function itemLine(it) {
  const span = it.due ? (it.end && it.end !== it.due ? `${when(it.due)} to ${clock(it.end)}` : when(it.due)) : "";
  return `- "${it.title}" (id ${it.id}) · ${[it.kind, it.status, it.class, span && (SCHEDULED.includes(it.kind) ? "" : "due ") + span, it.location && "at " + it.location,
    (it.tags || []).map((t) => "#" + t).join(" "), it.priority && "!".repeat(it.priority), it.source && it.source !== "manual" && "from " + it.source].filter(Boolean).join(" · ")}${it.notes ? "\n  " + it.notes.replace(/\s+/g, " ").slice(0, 160) : ""}`;
}
const linksLine = (it) => (it.links && it.links.length ? "\n  links: " + it.links.join(", ") : "");

/* projects (collegiapp_core::plans) */
const dayOf = (t) => (t ? new Date(t).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) : "no date");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
function projectLine(p) {
  const span = p.start ? (dayOf(p.start) === dayOf(p.end) ? dayOf(p.start) : `${dayOf(p.start)} to ${dayOf(p.end)}`) : "";
  const next = p.next_checkpoint ? `next checkpoint: ${p.next_checkpoint[0]} (${dayOf(p.next_checkpoint[1])})` : "";
  return `"${p.title}" (id ${p.id}) · ${[p.archived && "archived", p.class, `${p.done}/${p.total} done`, p.behind ? `${p.behind} behind` : !p.archived && p.total > p.done && "on track",
    p.today && `${p.today} due today`, span, next].filter(Boolean).join(" · ")}`;
}
const BOX = { done: "[x]", dropped: "[-]" };
function stepLine(s, pad) {
  return `${pad}- ${BOX[s.status] || "[ ]"} "${s.title}" (id ${s.id}) · ${[dayOf(s.due), s.status === "doing" && "doing", s.behind && "behind", s.est_minutes && `~${s.est_minutes} min`].filter(Boolean).join(" · ")}`
    + (s.notes ? `\n${pad}  ${s.notes.replace(/\s+/g, " ").slice(0, 200)}` : "") + (s.links && s.links.length ? `\n${pad}  links: ${s.links.join(", ")}` : "");
}
function projectText(p) {
  const out = [projectLine(p)];
  if (p.links && p.links.length) out.push("links: " + p.links.join(", "));
  if (p.notes) out.push(p.notes);
  out.push("---");
  for (const c of p.checkpoints || []) {
    out.push(`Checkpoint ${BOX[c.status] || "[ ]"} "${c.title}" (id ${c.id}) · ${[dayOf(c.due), c.behind && "behind"].filter(Boolean).join(" · ")}${c.notes ? "\n  " + c.notes.replace(/\s+/g, " ").slice(0, 200) : ""}`);
    for (const s of c.steps) out.push(stepLine(s, "  "));
  }
  if (p.steps && p.steps.length) { out.push("Steps under no checkpoint"); for (const s of p.steps) out.push(stepLine(s, "  ")); }
  return out.join("\n");
}
const STEP = { type: "object", properties: {
  title: { type: "string", description: "Short and concrete, sentence case: one sitting's work" },
  due: { type: "string", description: "The day it's for, like 2026-12-14" },
  notes: { type: "string", description: "What to do, in a line or two" },
  est_minutes: { type: "integer", minimum: 1 },
  links: { type: "array", items: { type: "string" }, description: "Links to the lesson or material" },
}, required: ["title", "due"] };
const stepIn = (s) => { const o = { title: str(s && s.title), links: list(s && s.links) }; for (const k of ["due", "notes"]) if (s && typeof s[k] === "string") o[k] = s[k]; if (s && Number.isInteger(s.est_minutes)) o.est_minutes = s.est_minutes; return o; };
const checkpointIn = (c) => Object.assign(stepIn(c), { steps: (Array.isArray(c && c.steps) ? c.steps : []).map(stepIn), links: undefined, est_minutes: undefined });

// The tools over an `api(method, path, body)` that answers like the bridge's routes. Here it's the app on this
// computer; the hosted connector (functions/, for Claude in the cloud) answers the same routes from Firestore.
const makeTools = (api) => [
  {
    name: "search_notes",
    title: "Search notes",
    description: "Search the user's Collegiapp notes, pinned first, then the newest edit. The query takes words from the title or text, #tag, or a class like 130a; leave it empty for recent notes. Returns each note's id, title, class, tags and a preview; read_note gives the whole text.",
    inputSchema: { type: "object", properties: {
      query: { type: "string", description: "Words, #tag or a class; empty for the newest notes" },
      include_archived: { type: "boolean", description: "Also archived notes (default false)" },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "At most this many (default 20)" },
    } },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(a) {
      const q = new URLSearchParams({ q: str(a.query), limit: String(Math.min(100, Math.max(1, parseInt(a.limit, 10) || 20))) });
      if (a.include_archived) q.set("archived", "1");
      const notes = (await api("GET", "/v1/notes?" + q)).notes || [];
      if (!notes.length) return a.query ? `No notes match "${str(a.query)}".` : "There are no notes yet.";
      return `${notes.length} note${notes.length > 1 ? "s" : ""}:\n` + notes.map(line).join("\n");
    },
  },
  {
    name: "read_note",
    title: "Read a note",
    description: "The whole text of one Collegiapp note, in Collegiapp Markdown, with its class and tags. Drawings show as ![Drawing|…](drawing:N) stand-ins; keep them as they are when you write the note back.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The note's id from search_notes" } }, required: ["id"] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(a) {
      const n = (await api("GET", "/v1/notes/" + needId(a))).note;
      return `"${n.title}" (id ${n.id}) · ${about(n)}\n---\n${n.text || "(empty)"}`;
    },
  },
  {
    name: "create_note",
    title: "Create a note",
    description: "Save a new note in Collegiapp. Write the text in Collegiapp Markdown (see the server instructions); the title is its own field, so the text shouldn't start with a heading that repeats it.",
    inputSchema: { type: "object", properties: {
      title: { type: "string", description: "Short, sentence case" },
      text: { type: "string", description: "The note in Collegiapp Markdown" },
      class: { type: "string", description: "A class to file it under: a code like \"CMPSC 130A\", an alias, or a number like 130a" },
      tags: { type: "array", items: { type: "string" }, description: "Tags without #" },
      pinned: { type: "boolean", description: "Pin it to the top of Notes" },
    }, required: ["title", "text"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(a) {
      const n = (await api("POST", "/v1/notes", { title: str(a.title), text: str(a.text), class: a.class ? str(a.class) : null, tags: list(a.tags), pinned: !!a.pinned })).note;
      return `Saved "${n.title}" in Collegiapp (id ${n.id})${n.class ? " under " + n.class : ""}.`;
    },
  },
  {
    name: "append_to_note",
    title: "Add to a note",
    description: "Add Collegiapp Markdown to the end of an existing note, after a blank line. Nothing already there changes.",
    inputSchema: { type: "object", properties: {
      id: { type: "string", description: "The note's id from search_notes" },
      text: { type: "string", description: "What to add, in Collegiapp Markdown" },
    }, required: ["id", "text"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(a) {
      if (!str(a.text).trim()) throw new Fail("Nothing to add.");
      const r = await api("POST", "/v1/notes/" + needId(a), { append: str(a.text) });
      return `Added to "${r.note.title}" in Collegiapp.`;
    },
  },
  {
    name: "update_note",
    title: "Change a note",
    description: "Change an existing note: text replaces its whole text (read it first and keep what the user wrote; the old text goes to the app's trash), and title, class, tags, pinned and archived change only what you pass.",
    inputSchema: { type: "object", properties: {
      id: { type: "string", description: "The note's id from search_notes" },
      title: { type: "string" },
      text: { type: "string", description: "The whole new text, in Collegiapp Markdown, with its drawing stand-ins kept" },
      class: { type: "string", description: "A class to file it under; an empty string takes it out of its class" },
      add_tags: { type: "array", items: { type: "string" } },
      remove_tags: { type: "array", items: { type: "string" } },
      pinned: { type: "boolean" },
      archived: { type: "boolean", description: "Archived notes leave the Notes view; the Done view keeps them" },
    }, required: ["id"] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(a) {
      const e = {};
      for (const k of ["title", "text", "class"]) if (typeof a[k] === "string") e[k] = a[k];
      for (const k of ["pinned", "archived"]) if (typeof a[k] === "boolean") e[k] = a[k];
      e.add_tags = list(a.add_tags); e.remove_tags = list(a.remove_tags);
      const r = await api("POST", "/v1/notes/" + needId(a), e);
      return r.changed ? `Changed "${r.note.title}" in Collegiapp (${about(r.note)}).` : `"${r.note.title}" already looked like that; nothing changed.`;
    },
  },
  {
    name: "search_items",
    title: "Search the list",
    description: "Search everything on the user's Collegiapp list except notes: tasks, assignments, exams, quizzes, classes, office hours, events and appointments. The query takes words from the title, notes or location plus filters: kind:event, kind:exam, course:130a, status:todo, tag:x, due:today, due:tomorrow, due<=week (everything through the coming Sunday), due>=3d, is:overdue, src:gcalev (their Google Calendar events), src:canvas. Open items only unless all is true; the soonest first. Each result has its id, kind, status, class, due (the start for a class or event), end, location and a preview of its notes.",
    inputSchema: { type: "object", properties: {
      query: { type: "string", description: "Words and filters; empty for everything open" },
      all: { type: "boolean", description: "Also done and dropped items (default false)" },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "At most this many (default 30)" },
    } },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(a) {
      const q = new URLSearchParams({ q: str(a.query), limit: String(Math.min(100, Math.max(1, parseInt(a.limit, 10) || 30))) });
      if (a.all) q.set("all", "1");
      const items = (await api("GET", "/v1/items?" + q)).items || [];
      if (!items.length) return a.query ? `Nothing on the list matches "${str(a.query)}".` : "Nothing open on the list.";
      return `${items.length} item${items.length > 1 ? "s" : ""}:\n` + items.map(itemLine).join("\n");
    },
  },
  {
    name: "read_item",
    title: "Read an item",
    description: "One item from the list in full, with its whole notes text and links.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The item's id from search_items" } }, required: ["id"] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(a) {
      const it = (await api("GET", "/v1/items/" + needId(a, "item"))).item;
      return `${itemLine(it).split("\n")[0]}${linksLine(it)}\n---\n${it.notes || "(no notes)"}`;
    },
  },
  {
    name: "add_item",
    title: "Add an event or task",
    description: "Put one item on the user's list with exact times. For something that happens at a time (a meeting, appointment, dinner, office hours) give due as the start and end as the finish, which makes it an event on their calendar; for something to do, give kind (task, assignment, exam, quiz, lab, reading, project, errand, application) and due as the deadline. Attach web addresses with links. Use add_tasks instead when a quick-add line says it better.",
    inputSchema: { type: "object", properties: {
      title: { type: "string" },
      kind: { type: "string", description: "event (the default when due and end are both given), task, assignment, exam, quiz, lab, reading, project, class, office_hours, ticket, errand, application" },
      due: { type: "string", description: "Local time like 2026-11-04T14:00, or with an offset; for an event, its start" },
      end: { type: "string", description: "Local time the event ends (an event with a start and no end runs an hour)" },
      class: { type: "string", description: "A class code, alias or number like 130a" },
      location: { type: "string" },
      notes: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      links: { type: "array", items: { type: "string" }, description: "Web addresses to attach, like the assignment page, a reading or a video (each starts with https://)" },
      priority: { type: "integer", minimum: 0, maximum: 3 },
      est_minutes: { type: "integer", minimum: 1, description: "How long the work takes" },
    }, required: ["title"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(a) {
      const b = {};
      for (const k of ["title", "kind", "due", "end", "class", "location", "notes"]) if (typeof a[k] === "string") b[k] = a[k];
      b.tags = list(a.tags); b.links = list(a.links);
      for (const k of ["priority", "est_minutes"]) if (Number.isInteger(a[k])) b[k] = a[k];
      const it = (await api("POST", "/v1/items", b)).item;
      return `Added to Collegiapp:\n${itemLine(it)}${linksLine(it)}`;
    },
  },
  {
    name: "update_item",
    title: "Change or delete an item",
    description: "Change an item from the list: only what you pass changes. Reschedule it (due, end), rename it, mark it done (status \"done\") or back to todo, file it under a class, add notes, attach or take off links, or delete it. An empty string clears due, end, class or location. Items that come from Canvas or Google Calendar keep your status, notes and tags across their next refresh, but a time or title you change there is put back from the source, so change those at the source. A deleted item goes to the app's trash.",
    inputSchema: { type: "object", properties: {
      id: { type: "string", description: "The item's id from search_items" },
      title: { type: "string" },
      kind: { type: "string" },
      status: { type: "string", enum: ["inbox", "todo", "doing", "done", "dropped"] },
      due: { type: "string", description: "Local time like 2026-11-04T14:00; the start for a class or event; empty clears it" },
      end: { type: "string" },
      class: { type: "string", description: "A class code, alias or number; empty takes it out of its class" },
      location: { type: "string" },
      notes: { type: "string", description: "Replaces its notes (read_item first and keep what's there)" },
      append_notes: { type: "string", description: "Added after its notes" },
      add_tags: { type: "array", items: { type: "string" } },
      remove_tags: { type: "array", items: { type: "string" } },
      add_links: { type: "array", items: { type: "string" }, description: "Web addresses to attach (each starts with https://); one it already has is left alone" },
      remove_links: { type: "array", items: { type: "string" }, description: "Web addresses to take off, exactly as read_item shows them" },
      priority: { type: "integer", minimum: 0, maximum: 3 },
      est_minutes: { type: "integer", minimum: 0, description: "0 clears it" },
      delete: { type: "boolean", description: "Delete the item" },
    }, required: ["id"] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(a) {
      const e = {};
      for (const k of ["title", "kind", "status", "due", "end", "class", "location", "notes", "append_notes"]) if (typeof a[k] === "string") e[k] = a[k];
      for (const k of ["priority", "est_minutes"]) if (Number.isInteger(a[k])) e[k] = a[k];
      e.add_tags = list(a.add_tags); e.remove_tags = list(a.remove_tags);
      e.add_links = list(a.add_links); e.remove_links = list(a.remove_links);
      if (a.delete === true) e.delete = true;
      const r = await api("POST", "/v1/items/" + needId(a, "item"), e);
      if (r.deleted) return `Deleted "${r.item.title}" from Collegiapp (it's in the trash).`;
      return r.changed ? `Changed in Collegiapp:\n${itemLine(r.item)}${linksLine(r.item)}` : `"${r.item.title}" already looked like that; nothing changed.`;
    },
  },
  {
    name: "list_projects",
    title: "List projects",
    description: "The user's projects in Collegiapp: long-term plans made of dated steps under checkpoints. Each shows its id, how many steps are done, how many are behind (missed and still open), how many are due today, its dates and its next checkpoint.",
    inputSchema: { type: "object", properties: { include_archived: { type: "boolean", description: "Also archived projects (default false)" } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(a) {
      const ps = (await api("GET", "/v1/projects" + (a.include_archived ? "?all=1" : ""))).projects || [];
      if (!ps.length) return "No projects in Collegiapp yet. create_project makes one.";
      return `${plural(ps.length, "project")}:\n` + ps.map((p) => "- " + projectLine(p)).join("\n");
    },
  },
  {
    name: "read_project",
    title: "Read a project",
    description: "One project in full: its description and links, then every checkpoint and step in day order with its id, day and state ([x] done, [ ] open, \"behind\" when its day has passed). Read it before update_project so you can name steps by id.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The project's id from list_projects" } }, required: ["id"] },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(a) {
      return projectText((await api("GET", "/v1/projects/" + needId(a, "project"))).project);
    },
  },
  {
    name: "create_project",
    title: "Create a project",
    description: "Make a project in Collegiapp in one call: a title, a short description, links, and its checkpoints, each with the dated steps that lead to it. Each step lands on the user's list on its day, beside the steps of their other projects, and a missed one stays as behind. Write steps small and concrete (one sitting each), give every step a day, and leave days off without a step. A checkpoint is a milestone that is plainly true or not (\"first commit is on GitHub\"), on the day it should be reached.",
    inputSchema: { type: "object", properties: {
      title: { type: "string", description: "Short, sentence case" },
      notes: { type: "string", description: "What the project is for, in a few plain sentences" },
      class: { type: "string", description: "A class to file it under: a code, an alias, or a number like 130a" },
      links: { type: "array", items: { type: "string" }, description: "Links for the whole project, like the document with the full plan" },
      checkpoints: { type: "array", description: "In day order", items: { type: "object", properties: {
        title: { type: "string" }, due: { type: "string", description: "The day to reach it, like 2026-12-16" }, notes: { type: "string" },
        steps: { type: "array", items: STEP, description: "The steps that lead to this checkpoint" },
      }, required: ["title", "due"] } },
      steps: { type: "array", items: STEP, description: "Steps under no checkpoint" },
    }, required: ["title"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(a) {
      const b = { title: str(a.title), links: list(a.links), checkpoints: (Array.isArray(a.checkpoints) ? a.checkpoints : []).map(checkpointIn), steps: (Array.isArray(a.steps) ? a.steps : []).map(stepIn) };
      for (const k of ["notes", "class"]) if (typeof a[k] === "string") b[k] = a[k];
      const p = (await api("POST", "/v1/projects", b)).project;
      return `Made the project in Collegiapp:\n${projectText(p)}`;
    },
  },
  {
    name: "update_project",
    title: "Change a project",
    description: "Change a project: title, notes, class, add_links and archived change the project itself, then ops run in order, all or nothing. Each op is an object with op set to: \"add_step\" (title, due, and optionally checkpoint, notes, est_minutes, links); \"add_checkpoint\" (title, due, and optionally notes and steps); \"edit\" (id of a step or checkpoint, then any of title, due, notes, append_notes, est_minutes, links, status, checkpoint) to rename, move to another day, finish or reopen one; \"adopt\" (id of an item already on the list from search_items, and optionally checkpoint) to make that item a step of this project, keeping its state; \"drop\" (id) to remove one (it goes to the app's trash; a dropped checkpoint leaves its steps); \"shift\" (days, and optionally from and checkpoint) to move every step and checkpoint that is still open by that many days, only those due on or after from, only that checkpoint and its steps. Steps you don't name keep their state, and a shift never moves finished ones. To split a step, edit it into the first half and add_step the rest. Archiving drops the steps still open.",
    inputSchema: { type: "object", properties: {
      id: { type: "string", description: "The project's id from list_projects" },
      title: { type: "string" },
      notes: { type: "string", description: "Replaces the project's description" },
      append_notes: { type: "string" },
      class: { type: "string", description: "Empty takes it out of its class" },
      add_links: { type: "array", items: { type: "string" } },
      archived: { type: "boolean", description: "true when it's finished or abandoned; false brings it back" },
      ops: { type: "array", items: { type: "object", properties: {
        op: { type: "string", enum: ["add_step", "add_checkpoint", "edit", "adopt", "drop", "shift"] },
        id: { type: "string", description: "edit, drop: the step's or checkpoint's id from read_project; adopt: an item's id from search_items" },
        title: { type: "string" },
        due: { type: "string", description: "A day like 2026-12-14" },
        notes: { type: "string" },
        append_notes: { type: "string" },
        est_minutes: { type: "integer", minimum: 0 },
        links: { type: "array", items: { type: "string" } },
        status: { type: "string", enum: ["todo", "doing", "done", "dropped"] },
        checkpoint: { type: "string", description: "A checkpoint's id: where an added or edited step goes (empty takes it out), or the one a shift moves" },
        steps: { type: "array", items: STEP, description: "add_checkpoint: its steps" },
        days: { type: "integer", description: "shift: days later; negative is earlier" },
        from: { type: "string", description: "shift: only what is due on or after this day" },
      }, required: ["op"] } },
    }, required: ["id"] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async run(a) {
      const u = { add_links: list(a.add_links) };
      for (const k of ["title", "notes", "append_notes", "class"]) if (typeof a[k] === "string") u[k] = a[k];
      if (typeof a.archived === "boolean") u.archived = a.archived;
      u.ops = (Array.isArray(a.ops) ? a.ops : []).map((o) => {
        const x = { op: str(o && o.op), links: list(o && o.links) };
        for (const k of ["id", "title", "due", "notes", "append_notes", "status", "checkpoint", "from"]) if (o && typeof o[k] === "string") x[k] = o[k];
        for (const k of ["est_minutes", "days"]) if (o && Number.isInteger(o[k])) x[k] = o[k];
        if (o && Array.isArray(o.steps)) x.steps = o.steps.map(stepIn);
        return x;
      });
      const r = await api("POST", "/v1/projects/" + needId(a, "project"), u);
      if (!r.changed) return `"${r.project.title}" already looked like that; nothing changed.`;
      const did = [r.added && `${r.added} added`, r.edited && `${r.edited} changed`, r.dropped && `${r.dropped} dropped`].filter(Boolean).join(", ");
      return `Changed the project in Collegiapp${did ? ` (${did})` : ""}:\n${projectText(r.project)}`;
    },
  },
  {
    name: "list_classes",
    title: "List classes",
    description: "The user's classes in Collegiapp, with the codes and aliases create_note and update_note take for class.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run() {
      const cs = (await api("GET", "/v1/classes")).classes || [];
      if (!cs.length) return "No classes in Collegiapp yet.";
      return cs.map((c) => `- ${c.code}${c.title ? " · " + c.title : ""}${c.aliases && c.aliases.length ? " (also " + c.aliases.join(", ") + ")" : ""}${c.quarter ? " · " + c.quarter : ""}${c.hidden ? " · hidden" : ""}`).join("\n");
    },
  },
  {
    name: "add_tasks",
    title: "Add tasks",
    description: "Add tasks to the user's Collegiapp list. " + GRAMMAR,
    inputSchema: { type: "object", properties: { tasks: { type: "array", items: { type: "string" }, minItems: 1, description: "One quick-add line per task" } }, required: ["tasks"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(a) {
      const lines = list(a.tasks).map((t) => t.trim()).filter(Boolean);
      if (!lines.length) throw new Fail("No tasks to add.");
      const titles = [];
      for (const text of lines) titles.push((await api("POST", "/v1/capture", { text })).title);
      return `Added to Collegiapp: ${titles.map((t) => `"${t}"`).join(", ")}.`;
    },
  },
];
const TOOLS = makeTools(bridgeApi);

/* ───────────── MCP over stdio ───────────── */

const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");

async function dispatch(m) {
  if (!m || typeof m !== "object") return;
  const has = m.id !== undefined && m.id !== null;
  const reply = (result) => has && send({ jsonrpc: "2.0", id: m.id, result });
  const fail = (code, message) => has && send({ jsonrpc: "2.0", id: m.id, error: { code, message } });
  const p = m.params || {};
  switch (m.method) {
    case "initialize": {
      const who = str((p.clientInfo || {}).name);
      client = /claude/i.test(who) ? "Claude" : who.trim().slice(0, 40) || "An assistant";
      return reply({
        protocolVersion: PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "collegiapp", title: "Collegiapp", version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping": return reply({});
    case "tools/list": return reply({ tools: TOOLS.map(({ run, ...t }) => t) });
    case "tools/call": {
      const t = TOOLS.find((x) => x.name === p.name);
      if (!t) return fail(-32602, "Unknown tool: " + p.name);
      try {
        return reply({ content: [{ type: "text", text: await t.run(p.arguments || {}) }] });
      } catch (e) {
        const text = e instanceof Fail ? e.message : e && e.code === "ECONNREFUSED" ? "Collegiapp stopped answering. Open it, then try again." : "Collegiapp: " + (e && e.message);
        return reply({ content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      if (has && m.method) return fail(-32601, "Method not found: " + m.method);
  }
}

// Serve when started as the server: `node server.js`, or imported by a host that puts this file in argv[1]. Claude
// Desktop's built-in Node does that (its mcp-runtime nodeHost runs the entry point with import() inside a utility
// process, with stdin and stdout routed through a message port), so require.main there is the host, not this module.
// A test that only requires it for dispatch() gets no stdio loop.
function startedAsServer() {
  if (require.main === module) return true;
  const real = (p) => { try { return fs.realpathSync(p); } catch (e) { return path.resolve(p); } };
  const a = process.argv[1] ? real(process.argv[1]) : "", b = real(__filename);
  return !!a && (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
}

if (startedAsServer()) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const text = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!text) continue;
      let m;
      try { m = JSON.parse(text); } catch (e) { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
      (Array.isArray(m) ? m : [m]).forEach((x) => dispatch(x).catch((e) => process.stderr.write("collegiapp: " + e.stack + "\n")));
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

module.exports = { TOOLS, makeTools, dispatch, INSTRUCTIONS, MARKDOWN, PROTOCOLS, VERSION, Fail };
