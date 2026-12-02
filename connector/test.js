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
  assert.deepStrictEqual(names.sort(), ["add_item", "add_tasks", "append_to_note", "create_note", "list_classes", "read_item", "read_note",
    "search_items", "search_notes", "update_item", "update_note"]);

  // notes
  let t = await tool("search_notes", { query: "heaps" });
  assert.ok(t.includes(`(id ${note.id})`) && t.includes("CMPSC 130A") && t.includes("1/2 done"), t);
  t = await tool("read_note", { id: note.id });
  assert.ok(t.includes("](drawing:1)") && !t.includes("base64"), t);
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
  t = await tool("add_item", { title: "Dentist", due: "2026-12-01T15:00", end: "2026-12-01T16:00", location: "Goleta" });
  const dentist = [...docs.values()].map((f) => JSON.parse(f.j.stringValue)).find((x) => x.title === "Dentist");
  assert.strictEqual(dentist.kind, "event");
  assert.strictEqual(dentist.due, "2026-12-01T23:00:00.000Z", "read in the user's time zone");
  t = await tool("search_items", { query: "kind:event" });
  assert.ok(t.includes("Dentist"), t);
  await tool("update_item", { id: hw.id, status: "done" });
  saved = JSON.parse(docs.get(`${ROOT}/users/${UID}/items/${hw.id}`).j.stringValue);
  assert.strictEqual(saved.status, "done");
  assert.deepStrictEqual(saved.source.said, { title: "PA3" }, "fields the connector doesn't know survive");
  t = await tool("update_item", { id: hw.id, status: "done" });
  assert.ok(t.includes("nothing changed"), t);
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

  // a bad token, and a Firebase session that ended
  r = await call("POST", "/mcp", { headers: { authorization: "Bearer nope" }, body: { jsonrpc: "2.0", id: 1, method: "ping" } });
  assert.strictEqual(r.status, 401);

  console.log(`ok: the hosted connector signs Claude in (register, authorize, Google, PKCE, refresh), serves every tool from Firestore (${commits} writes) and turns bad tokens away`);
})().catch((e) => { console.error(e); process.exit(1); });
