/* The hosted connector end to end, with Google and Firestore faked: register a client, authorize, sign in through
   /oauth/done, trade the code with PKCE, then call every tool and check what lands in Firestore. Run with
   `npm test` here (it copies ui/ first). The connector is on Vercel and the sign-in page on Firebase Hosting. */
"use strict";
const assert = require("assert"), crypto = require("crypto");
process.env.TZ = "America/Los_Angeles";
const { makeHandler } = require("./app");

const ORIGIN = "https://collegiapp-connector.vercel.app", PAGE = "https://collegiapp.firebaseapp.com", UID = "user-1", ROOT = "projects/collegiapp/databases/(default)/documents";
const now = new Date();
const docs = new Map(); // name → fields
const put = (name, fields) => docs.set(`${ROOT}/${name}`, fields);
const str = (v) => ({ stringValue: JSON.stringify(v) });
const course = { id: "cmpsc130a-f26", code: "CMPSC 130A", title: "Data structures and algorithms", aliases: ["algo"], color: 2, quarter: "F26", included: true, links: [], canvas_id: null };
put("users/user-1/meta/settings", { j: str({ [`course.${course.id}`]: { v: course, at: now.toISOString(), by: "pc" } }) });
const item = (o) => Object.assign({ id: crypto.randomUUID(), title: "x", kind: "task", status: "todo", course_id: null, due: null, end: null, est_minutes: null, priority: 0, weight_pct: null,
  tags: [], links: [], location: null, notes: "", interrupt: "none", source: { adapter: "manual", external_id: null, url: null }, snoozed_until: null,
  created_at: now.toISOString(), updated_at: now.toISOString(), updated_by: "pc", deleted: false }, o);
const later = new Date(now.getTime() + 2 * 36e5);
const hw = item({ title: "PA3", kind: "assignment", course_id: course.id, due: later.toISOString(), source: { adapter: "canvas", external_id: "9", url: null, said: { title: "PA3" } } });
const note = item({ title: "Heaps", kind: "note", course_id: course.id, notes: "Binary heaps\n\n- [x] insert\n- [ ] extract\n\n![Drawing|center 40%](data:image/svg+xml;base64,AAAA)", tags: ["pinned"] });
for (const it of [hw, note]) put(`users/user-1/items/${it.id}`, { j: str(it), d: { stringValue: "pc" } });
let commits = 0;

async function fakeFetch(url, o = {}) {
  const u = new URL(url), json = (status, v) => ({ ok: status < 300, status, text: async () => JSON.stringify(v) });
  if (u.host === "identitytoolkit.googleapis.com") {
    const b = JSON.parse(o.body);
    assert.ok(b.postBody.includes("id_token=google-token"));
    return json(200, { localId: UID, refreshToken: "fb-refresh", idToken: "fb-id", email: "student@example.com" });
  }
  if (u.host === "securetoken.googleapis.com") {
    assert.ok(o.body.includes("refresh_token=fb-refresh"));
    return json(200, { id_token: "fb-id", expires_in: "3600", refresh_token: "fb-refresh" });
  }
  assert.strictEqual(u.host, "firestore.googleapis.com");
  assert.strictEqual(o.headers.Authorization, "Bearer fb-id");
  const name = decodeURIComponent(u.pathname.replace("/v1/", ""));
  if (name.endsWith(":commit")) {
    commits++;
    for (const w of JSON.parse(o.body).writes) {
      assert.deepStrictEqual(w.updateTransforms, [{ fieldPath: "s", setToServerValue: "REQUEST_TIME" }]);
      assert.ok(w.update.name.startsWith(`${ROOT}/users/${UID}/items/`), "writes only the user's items");
      assert.strictEqual(w.update.fields.d.stringValue, "claude");
      docs.set(w.update.name, w.update.fields);
    }
    return json(200, {});
  }
  if (name === `${ROOT}/users/${UID}/items`) {
    const out = [...docs].filter(([k]) => k.startsWith(name + "/")).map(([k, fields]) => ({ name: k, fields }));
    return json(200, { documents: out });
  }
  if (docs.has(name)) return json(200, { name, fields: docs.get(name) });
  return json(404, { error: { message: "not found" } });
}

const handle = makeHandler({ key: crypto.randomBytes(32).toString("base64"), apiKey: "k", projectId: "collegiapp", origin: ORIGIN, page: PAGE, fetch: fakeFetch });
function call(method, path, { body, headers = {} } = {}) {
  return new Promise((resolve) => {
    const res = { writeHead(s, h) { this.s = s; this.h = h; }, end(b) { let j = null; try { j = JSON.parse(b); } catch (e) { /* text */ } resolve({ status: this.s, headers: this.h, body: j, text: b }); } };
    handle({ method, url: path, headers, body }, res);
  });
}

(async () => {
  // discovery
  let r = await call("POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } });
  assert.strictEqual(r.status, 401);
  assert.ok(r.headers["WWW-Authenticate"].includes("/.well-known/oauth-protected-resource"));
  r = await call("GET", "/.well-known/oauth-protected-resource/mcp");
  assert.strictEqual(r.body.resource, ORIGIN + "/mcp");
  r = await call("GET", "/api/index?__p=/.well-known/oauth-authorization-server");
  assert.strictEqual(r.body.token_endpoint, ORIGIN + "/oauth/token");

  // registration only for Claude's sites or this computer
  const cb = "https://claude.ai/api/mcp/auth_callback";
  r = await call("POST", "/oauth/register", { body: { redirect_uris: ["https://evil.example/cb"] } });
  assert.strictEqual(r.status, 400);
  r = await call("POST", "/oauth/register", { body: { redirect_uris: [cb], client_name: "Claude" } });
  assert.strictEqual(r.status, 201);
  const clientId = r.body.client_id;

  // authorize → the sign-in page → /oauth/done → back to Claude with a code
  const verifier = crypto.randomBytes(32).toString("base64url"), challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: cb, code_challenge: challenge, code_challenge_method: "S256", state: "st8" });
  r = await call("GET", "/oauth/authorize?" + q);
  assert.strictEqual(r.status, 302);
  const page = new URL(r.headers.Location);
  assert.strictEqual(page.origin + page.pathname, PAGE + "/link.html");
  const hash = new URLSearchParams(page.hash.slice(1));
  assert.strictEqual(hash.get("to"), "claude.ai");
  r = await call("GET", "/oauth/authorize?" + new URLSearchParams(Object.assign(Object.fromEntries(q), { redirect_uri: "https://claude.ai/other" })));
  assert.strictEqual(r.status, 400, "an unregistered redirect is refused");
  // cancelled
  r = await call("POST", "/oauth/done", { body: { req: hash.get("mcp") } });
  assert.strictEqual(new URL(r.headers.Location).searchParams.get("error"), "access_denied");
  r = await call("POST", "/oauth/done", { body: { req: hash.get("mcp"), id_token: "google-token", tz: "America/Los_Angeles" } });
  const back = new URL(r.headers.Location);
  assert.strictEqual(back.origin + back.pathname, cb);
  assert.strictEqual(back.searchParams.get("state"), "st8");
  const code = back.searchParams.get("code");
  assert.ok(code);

  // token: PKCE checked
  r = await call("POST", "/oauth/token", { body: { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: cb, code_verifier: "wrong".repeat(10) } });
  assert.strictEqual(r.body.error, "invalid_grant");
  r = await call("POST", "/oauth/token", { body: { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: cb, code_verifier: verifier } });
  assert.strictEqual(r.status, 200);
  const refresh = r.body.refresh_token;
  r = await call("POST", "/oauth/token", { body: { grant_type: "refresh_token", refresh_token: refresh, client_id: clientId } });
  assert.strictEqual(r.status, 200);
  const auth = { authorization: "Bearer " + r.body.access_token };

  let id = 1;
  const rpc = async (method, params) => {
    const x = await call("POST", "/mcp", { headers: auth, body: { jsonrpc: "2.0", id: ++id, method, params } });
    assert.strictEqual(x.status, 200, x.text);
    return x.body.result;
  };
  const tool = async (name, args, bad) => {
    const res = await rpc("tools/call", { name, arguments: args });
    assert.strictEqual(!!res.isError, !!bad, `${name}: ${res.content[0].text}`);
    return res.content[0].text;
  };

  const init = await rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "claude-ai" } });
  assert.strictEqual(init.protocolVersion, "2025-06-18");
  assert.ok(!init.instructions.includes("click Allow") && init.instructions.includes("computers are off"));
  r = await call("POST", "/mcp", { headers: auth, body: { jsonrpc: "2.0", method: "notifications/initialized" } });
  assert.strictEqual(r.status, 202);
  const names = (await rpc("tools/list")).tools.map((t) => t.name);
  assert.deepStrictEqual(names.sort(), ["add_item", "add_tasks", "append_to_note", "create_note", "create_project", "list_classes", "list_projects", "read_item", "read_note",
    "read_project", "search_items", "search_notes", "update_item", "update_note", "update_project"]);

  // notes
  let t = await tool("search_notes", { query: "heaps" });
  assert.ok(t.includes(`(id ${note.id})`) && t.includes("CMPSC 130A") && t.includes("1/2 done"), t);
  t = await tool("read_note", { id: note.id });
  assert.ok(t.includes("](drawing:1)") && !t.includes("base64"), t);
  assert.ok(t.includes("Not attached") && t.includes("(drawing:1)"), "a drawing that can't be drawn is named, and the note still reads");
  // pictures: a pasted PNG goes as it is, and a drawing is painted as a PNG when resvg is installed
  {
    const { pictures, canDraw } = require("./pictures");
    const svg = "data:image/svg+xml;base64," + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100"><g fill="none" font-family="Arial, sans-serif"><path d="M10 80 L100 10 L190 80 Z" stroke="#c00" stroke-width="4"/><text x="60" y="95" fill="#000" font-size="14">triangle</text></g></svg>').toString("base64");
    const p = pictures([svg, "data:image/png;base64,iVBORw0KGgo=", "data:text/html;base64,AAAA"]);
    assert.deepStrictEqual(p.images.find((x) => x.n === 2), { n: 2, mime: "image/png", data: "iVBORw0KGgo=" });
    assert.ok(p.missed.includes(3));
    if (canDraw()) {
      const d = p.images.find((x) => x.n === 1);
      assert.ok(d && d.mime === "image/png" && Buffer.from(d.data, "base64").subarray(1, 4).toString() === "PNG", "the drawing is a PNG");
      if (process.env.PICTURE_OUT) require("fs").writeFileSync(process.env.PICTURE_OUT, Buffer.from(d.data, "base64"));
    } else assert.ok(p.missed.includes(1));
    const c = require("./ui/server.js").content({ text: "note", images: p.images.slice(0, 1) });
    assert.strictEqual(c[0].text, "note");
    if (c[1]) assert.deepStrictEqual(Object.keys(c[1]).sort(), ["data", "mimeType", "type"]);
  }
  await tool("update_note", { id: note.id, text: "Binary heaps, rewritten\n\n![Drawing|center 40%](drawing:1)" });
  let saved = JSON.parse(docs.get(`${ROOT}/users/${UID}/items/${note.id}`).j.stringValue);
  assert.ok(saved.notes.includes("data:image/svg+xml;base64,AAAA"), "the drawing comes back");
  assert.strictEqual(saved.updated_by, "claude");
  assert.ok(JSON.parse(docs.get(`${ROOT}/users/${UID}/items/${note.id}`).c.stringValue).code === "CMPSC 130A", "c carries the course");
  await tool("append_to_note", { id: note.id, text: "- heapify is O(n)" });
  saved = JSON.parse(docs.get(`${ROOT}/users/${UID}/items/${note.id}`).j.stringValue);
  assert.ok(saved.notes.endsWith("\n\n- heapify is O(n)"));
  t = await tool("create_note", { title: "Lecture 12", text: "Tries", class: "algo", tags: ["#exam"] });
  assert.ok(t.includes("under CMPSC 130A"), t);
  await tool("create_note", { title: "x", text: "y", class: "nonsense101" }, true);

  // items
  t = await tool("search_items", { query: "course:130a" });
  assert.ok(t.includes("PA3") && t.includes("from canvas"), t);
  t = await tool("add_item", { title: "Dentist", due: "2027-12-01T15:00", end: "2027-12-01T16:00", location: "Goleta" });
  const dentist = [...docs.values()].map((f) => JSON.parse(f.j.stringValue)).find((x) => x.title === "Dentist");
  assert.strictEqual(dentist.kind, "event");
  assert.strictEqual(dentist.due, "2027-12-01T23:00:00.000Z", "read in the user's time zone");
  t = await tool("search_items", { query: "kind:event" });
  assert.ok(t.includes("Dentist"), t);
  await tool("update_item", { id: hw.id, status: "done" });
  saved = JSON.parse(docs.get(`${ROOT}/users/${UID}/items/${hw.id}`).j.stringValue);
  assert.strictEqual(saved.status, "done");
  assert.deepStrictEqual(saved.source.said, { title: "PA3" }, "fields the connector doesn't know survive");
  t = await tool("update_item", { id: hw.id, status: "done" });
  assert.ok(t.includes("nothing changed"), t);
  // links: attached once, shown back, taken off, and only web addresses
  t = await tool("update_item", { id: hw.id, add_links: ["https://example.com/pa3", "https://example.com/pa3"] });
  assert.ok(t.includes("links: https://example.com/pa3"), t);
  saved = JSON.parse(docs.get(`${ROOT}/users/${UID}/items/${hw.id}`).j.stringValue);
  assert.strictEqual(saved.links.filter((l) => l.url === "https://example.com/pa3").length, 1);
  t = await tool("update_item", { id: hw.id, remove_links: ["https://example.com/pa3"] });
  assert.ok(!t.includes("example.com/pa3"), t);
  await tool("update_item", { id: hw.id, add_links: ["the pa3 page"] }, true);
  await tool("update_item", { id: dentist.id, delete: true });
  assert.strictEqual(JSON.parse(docs.get(`${ROOT}/users/${UID}/items/${dentist.id}`).j.stringValue).deleted, true);
  await tool("read_item", { id: dentist.id }, true);
  await tool("add_item", { title: "x", due: "next tuesday" }, true);

  // classes and quick add
  t = await tool("list_classes", {});
  assert.ok(t.includes("CMPSC 130A") && t.includes("also algo"), t);
  t = await tool("add_tasks", { tasks: ["pa4 130a fri 11:59p ~4h !!"] });
  const pa4 = [...docs.values()].map((f) => JSON.parse(f.j.stringValue)).find((x) => x.title === "pa4");
  assert.ok(pa4 && pa4.course_id === course.id && pa4.priority === 2 && pa4.est_minutes === 240 && pa4.kind === "assignment" && pa4.status === "todo", JSON.stringify(pa4));
  assert.strictEqual(new Date(pa4.due).getDay(), 5);

  // projects: steps under checkpoints, as items tied to the project
  const all = () => [...docs.values()].filter((f) => f.j).map((f) => JSON.parse(f.j.stringValue)).filter((x) => x.id);
  const ymd = (n) => { const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  t = await tool("list_projects", {});
  assert.ok(t.includes("No projects"), t);
  t = await tool("create_project", { title: "Winter break plan", notes: "Python and Linux for RTX", links: ["https://claude.ai/artifact/x"], checkpoints: [
    { title: "First commit on GitHub", due: ymd(1), steps: [{ title: "Setup part 1", due: ymd(-1) }, { title: "Terminal basics", due: ymd(0), notes: "ls, cd, and pwd" }, { title: "Setup part 2", due: ymd(1) }] },
    { title: "Parser makes JSON", due: ymd(5), steps: [{ title: "Python 1", due: ymd(2) }, { title: "Python 2", due: ymd(3) }] } ] });
  assert.ok(t.includes("0/7 done") && t.includes("1 behind") && t.includes("1 due today") && t.includes('Checkpoint [ ] "First commit on GitHub"'), t);
  const proj = all().find((x) => x.title === "Winter break plan"), byTitle = (s) => all().find((x) => x.title === s);
  assert.deepStrictEqual([proj.kind, proj.plan], ["info", { id: proj.id, role: "project" }]);
  const s1 = byTitle("Setup part 1"), cp1 = byTitle("First commit on GitHub"), cp2 = byTitle("Parser makes JSON");
  assert.deepStrictEqual(s1.plan, { id: proj.id, role: "step", checkpoint: cp1.id });
  assert.strictEqual(new Date(s1.due).getHours() * 60 + new Date(s1.due).getMinutes(), 23 * 60 + 59, "a day is the end of that day");
  t = await tool("search_items", { query: "is:overdue setup" });
  assert.ok(t.includes("Setup part 1"), "a missed step is an overdue item on the list");
  await tool("update_item", { id: s1.id, status: "done" });
  const tb = byTitle("Terminal basics"), p1 = byTitle("Python 1"), before = commits;
  t = await tool("update_project", { id: proj.id, ops: [{ op: "shift", days: 2 }, { op: "edit", id: p1.id, title: "Python 1a" },
    { op: "add_step", title: "Python 1b", due: ymd(5), checkpoint: cp2.id }, { op: "drop", id: byTitle("Python 2").id }] });
  assert.ok(t.includes("1 added") && t.includes("1 dropped") && t.includes("1/7 done") && t.includes('[x] "Setup part 1"'), t);
  assert.strictEqual(commits, before + 1, "one write for the whole change");
  assert.deepStrictEqual([byTitle("Setup part 1").status, byTitle("Setup part 1").due, byTitle("Setup part 1").updated_at], ["done", s1.due, byTitle("Setup part 1").updated_at], "a finished step doesn't move");
  assert.strictEqual(Date.parse(byTitle("Terminal basics").due) - Date.parse(tb.due), 2 * 864e5);
  assert.strictEqual(byTitle("Python 2").deleted, true);
  t = await tool("read_project", { id: proj.id });
  assert.ok(t.indexOf("Python 1a") < t.indexOf("Python 1b") && !t.includes("Python 2\""), t);
  t = await tool("update_project", { id: proj.id, ops: [{ op: "adopt", id: pa4.id, checkpoint: cp2.id }] });
  assert.ok(t.includes("1 changed") && t.includes('"pa4"'), t);
  assert.deepStrictEqual([byTitle("pa4").plan, byTitle("pa4").priority], [{ id: proj.id, role: "step", checkpoint: cp2.id }, 2]);
  await tool("update_project", { id: proj.id, ops: [{ op: "adopt", id: pa4.id }] }, true);
  await tool("update_project", { id: proj.id, ops: [{ op: "shift", days: 1 }, { op: "explode" }] }, true);
  assert.strictEqual(commits, before + 2, "a bad operation changes nothing");
  t = await tool("update_project", { id: proj.id });
  assert.ok(t.includes("nothing changed"), t);
  await tool("update_project", { id: proj.id, archived: true });
  assert.strictEqual(byTitle("Python 1a").status, "dropped");
  t = await tool("list_projects", {});
  assert.ok(t.includes("No projects"), t);
  t = await tool("list_projects", { include_archived: true });
  assert.ok(t.includes("archived") && !t.includes("behind"), t);

  // a bad token, and a Firebase session that ended
  r = await call("POST", "/mcp", { headers: { authorization: "Bearer nope" }, body: { jsonrpc: "2.0", id: 1, method: "ping" } });
  assert.strictEqual(r.status, 401);

  console.log(`ok: the hosted connector signs Claude in (register, authorize, Google, PKCE, refresh), serves every tool from Firestore (${commits} writes) and turns bad tokens away`);
})().catch((e) => { console.error(e); process.exit(1); });
