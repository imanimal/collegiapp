/* Collegiapp's hosted connector: the local MCP server's tools over Streamable HTTP, for Claude in the cloud (Claude
   Duet, claude.ai custom connectors), which can't reach the app on the user's computer. It reads and writes the list
   the user syncs to their Google account (data.js, routes.js), so it works while their computers are off.

   It runs on Vercel's free plan (api/index.js), so the Firebase project stays on Spark.

   Sign-in is OAuth 2.1 with PKCE and dynamic client registration, as MCP asks. /oauth/authorize sends the browser to
   the web app's sign-in page (`page`: ui/link.html on Firebase Hosting, `mcp` mode, where Google sign-in is allowed),
   which signs in with Google and posts Google's ID token back to this connector's /oauth/done (link.js posts only to
   its CONNECTOR address); the connector starts a Firebase session of its own with it, like the desktop app does, and
   hands the client a code. Nothing is stored here: client ids, codes and tokens are sealed records (seal.js) that carry
   the Firebase session, and Firestore's rules still decide what it can read. Revoking the Google account's Firebase
   sessions ends every token. */
"use strict";
const crypto = require("crypto");
const { sealer } = require("./seal");
const { firebase, Unauthorized } = require("./data");
const { routes } = require("./routes");
const server = require("./ui/server.js");

const CODE_MS = 5 * 60e3, REQUEST_MS = 15 * 60e3, ACCESS_S = 3600;
const DEFAULT_TZ = "America/Los_Angeles";
// where a client may send the browser back: Claude's own sites, or this computer (Claude Code, the MCP inspector)
const okRedirect = (u) => {
  try {
    const x = new URL(u);
    if (x.protocol === "https:" && /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/.test(x.hostname)) return true;
    return x.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname);
  } catch (e) { return false; }
};
const okZone = (tz) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch (e) { return false; } };
const hash = (s) => crypto.createHash("sha256").update(String(s)).digest("base64url");

// What Claude is told: the local server's instructions, less what only holds on the computer.
function instructions() {
  const cut = (s, from, to) => { if (!s.includes(from)) throw new Error("server.js INSTRUCTIONS changed: " + from); return s.replace(from, to); };
  let s = server.INSTRUCTIONS;
  s = cut(s, "These tools reach it on this computer while it runs, even in the tray, so the user doesn't have to open it.",
    "These tools reach the list and notes the user syncs to their Google account, so they work while the user's computers are off; the app picks up changes on its next sync.");
  s = cut(s, " (the old text goes to the app's trash)", "");
  s = cut(s, "\n- The first call asks the user to click Allow in Collegiapp. If a tool says it's waiting for that, tell the user the code and to click Allow, then try again.", "");
  return s;
}
// the local server's tools
function tools(api) {
  return server.makeTools(api).map((t) => (t.name === "update_note"
    ? Object.assign({}, t, { description: t.description.replace(" (read it first and keep what the user wrote; the old text goes to the app's trash)", " (read it first and keep what the user wrote; the old text isn't kept)") })
    : t));
}

function makeHandler({ key, apiKey, projectId, origin, page, fetch = globalThis.fetch }) {
  const box = sealer(key), db = firebase({ apiKey, projectId, fetch });
  const INSTRUCTIONS = instructions(), TOOL_LIST = tools(null).map(({ run, ...t }) => t);
  const RESOURCE = origin + "/mcp", PRM = origin + "/.well-known/oauth-protected-resource";

  const send = (res, status, body, headers = {}) => {
    const h = Object.assign({ "Cache-Control": "no-store" }, headers);
    let out = body;
    if (body != null && typeof body === "object") { h["Content-Type"] = "application/json"; out = JSON.stringify(body); }
    res.writeHead(status, h);
    res.end(out == null ? "" : out);
  };
  const redirect = (res, to) => send(res, 302, null, { Location: to });
  const oauthError = (res, error, description, status = 400) => send(res, status, { error, error_description: description });
  const bodyOf = (req) => {
    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : typeof req.body === "string" ? req.body : req.rawBody ? req.rawBody.toString("utf8") : "";
    if (/json/.test(req.headers["content-type"] || "")) { try { return JSON.parse(raw); } catch (e) { return null; } }
    return Object.fromEntries(new URLSearchParams(raw));
  };
  const unauthorized = (res, why) => send(res, 401, { error: "invalid_token", error_description: why },
    { "WWW-Authenticate": `Bearer resource_metadata="${PRM}"${why ? `, error="invalid_token", error_description="${why}"` : ""}` });

  /* ── OAuth ── */

  const metadata = () => ({
    issuer: origin, authorization_endpoint: origin + "/oauth/authorize", token_endpoint: origin + "/oauth/token", registration_endpoint: origin + "/oauth/register",
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["collegiapp"],
  });

  function register(req, res) {
    const b = bodyOf(req) || {}, uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || !uris.every(okRedirect)) return oauthError(res, "invalid_redirect_uri", "Collegiapp only sends sign-ins back to Claude or this computer.");
    const name = clip(String(b.client_name || "Claude"), 60);
    const client_id = box.seal({ k: "client", r: uris, n: name });
    send(res, 201, { client_id, client_name: name, redirect_uris: uris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" });
  }

  function authorize(req, res, q) {
    const c = box.open(q.get("client_id"), "client"), r = q.get("redirect_uri") || (c && c.r.length === 1 ? c.r[0] : "");
    if (!c) return send(res, 400, "Unknown client. Add the connector again in Claude.", { "Content-Type": "text/plain; charset=utf-8" });
    if (!c.r.includes(r)) return send(res, 400, "That redirect address isn't this client's.", { "Content-Type": "text/plain; charset=utf-8" });
    const back = (err) => { const u = new URL(r); u.searchParams.set("error", err); if (q.get("state")) u.searchParams.set("state", q.get("state")); return redirect(res, u.toString()); };
    if (q.get("response_type") !== "code") return back("unsupported_response_type");
    if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(q.get("code_challenge") || "")) return back("invalid_request");
    const sealed = box.seal({ k: "req", c: hash(q.get("client_id")), r, st: q.get("state") || "", cc: q.get("code_challenge"), exp: Date.now() + REQUEST_MS });
    const h = new URLSearchParams({ mcp: sealed, who: c.n, to: new URL(r).host });
    redirect(res, `${page}/link.html#${h}`);
  }

  // the sign-in page's post: Google's ID token (or a cancel) for one authorize request
  async function done(req, res) {
    const b = bodyOf(req) || {}, rq = box.open(b.req, "req");
    if (!rq) return send(res, 400, "This sign-in ran out. Start again from Claude.", { "Content-Type": "text/plain; charset=utf-8" });
    const u = new URL(rq.r);
    if (rq.st) u.searchParams.set("state", rq.st);
    u.searchParams.set("iss", origin);
    if (!b.id_token) { u.searchParams.set("error", "access_denied"); return redirect(res, u.toString()); }
    let who;
    try { who = await db.signIn(String(b.id_token), page); } catch (e) {
      u.searchParams.set("error", "access_denied"); u.searchParams.set("error_description", String(e.message).slice(0, 200));
      return redirect(res, u.toString());
    }
    const tz = okZone(b.tz) ? String(b.tz) : DEFAULT_TZ;
    u.searchParams.set("code", box.seal({ k: "code", uid: who.uid, rt: who.rt, tz, c: rq.c, r: rq.r, cc: rq.cc, exp: Date.now() + CODE_MS }));
    redirect(res, u.toString());
  }

  function token(req, res) {
    const b = bodyOf(req) || {};
    const issue = (s) => send(res, 200, {
      access_token: box.seal({ k: "at", uid: s.uid, rt: s.rt, tz: s.tz, exp: Date.now() + ACCESS_S * 1e3 }), token_type: "Bearer", expires_in: ACCESS_S,
      refresh_token: box.seal({ k: "rt", uid: s.uid, rt: s.rt, tz: s.tz, c: s.c }), scope: "collegiapp",
    });
    if (b.grant_type === "authorization_code") {
      const code = box.open(b.code, "code");
      if (!code) return oauthError(res, "invalid_grant", "The code is wrong or ran out.");
      if (b.client_id && hash(b.client_id) !== code.c) return oauthError(res, "invalid_grant", "The code is another client's.");
      if ((b.redirect_uri || code.r) !== code.r) return oauthError(res, "invalid_grant", "redirect_uri doesn't match.");
      if (!b.code_verifier || hash(b.code_verifier) !== code.cc) return oauthError(res, "invalid_grant", "PKCE check failed.");
      return issue(code);
    }
    if (b.grant_type === "refresh_token") {
      const t = box.open(b.refresh_token, "rt");
      if (!t || (b.client_id && hash(b.client_id) !== t.c)) return oauthError(res, "invalid_grant", "Sign in again.");
      return issue(t);
    }
    oauthError(res, "unsupported_grant_type", "authorization_code or refresh_token");
  }

  /* ── MCP ── */

  async function rpc(m, api) {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
    const has = m.id !== undefined && m.id !== null, p = m.params || {};
    if (!has) return null; // notifications (initialized, cancelled) need no answer
    const ok = (result) => ({ jsonrpc: "2.0", id: m.id, result }), fail = (code, message) => ({ jsonrpc: "2.0", id: m.id, error: { code, message } });
    switch (m.method) {
      case "initialize":
        return ok({ protocolVersion: server.PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : server.PROTOCOLS[0], capabilities: { tools: {} },
          serverInfo: { name: "collegiapp", title: "Collegiapp", version: server.VERSION }, instructions: INSTRUCTIONS });
      case "ping": return ok({});
      case "tools/list": return ok({ tools: TOOL_LIST });
      case "tools/call": {
        const t = tools(api).find((x) => x.name === p.name);
        if (!t) return fail(-32602, "Unknown tool: " + p.name);
        try {
          return ok({ content: [{ type: "text", text: await t.run(p.arguments || {}) }] });
        } catch (e) {
          if (e instanceof Unauthorized) throw e;
          const text = e instanceof server.Fail ? e.message : "Collegiapp: " + (e && e.message);
          return ok({ content: [{ type: "text", text }], isError: true });
        }
      }
      default: return fail(-32601, "Method not found: " + m.method);
    }
  }

  async function mcp(req, res) {
    if (req.method !== "POST") return send(res, 405, { error: "POST JSON-RPC here" }, { Allow: "POST" });
    const auth = String(req.headers.authorization || ""), at = auth.startsWith("Bearer ") ? box.open(auth.slice(7).trim(), "at") : null;
    if (!at) return unauthorized(res, auth ? "Sign in again" : "");
    const msg = bodyOf(req);
    if (msg == null) return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    // the user's time zone for "today" and local times; requests take turns (handle), so one TZ holds at a time
    process.env.TZ = at.tz || DEFAULT_TZ;
    const api = routes(db, at.uid, at.rt);
    try {
      const out = Array.isArray(msg) ? (await Promise.all(msg.map((m) => rpc(m, api)))).filter(Boolean) : await rpc(msg, api);
      if (out == null || (Array.isArray(out) && !out.length)) return send(res, 202, null);
      send(res, 200, out);
    } catch (e) {
      if (e instanceof Unauthorized) return unauthorized(res, "Your Google sign-in ended. Sign in again");
      throw e;
    }
  }

  // One request at a time per instance: each sets process.env.TZ for engine.js's local dates.
  let turn = Promise.resolve();
  return function handle(req, res) {
    const run = turn.then(() => serve(req, res));
    turn = run.catch(() => {});
    return run;
  };

  async function serve(req, res) {
    const u = new URL(req.url, origin);
    // Vercel's rewrite (vercel.json) hands the original path over as __p
    const p = (u.searchParams.get("__p") || u.pathname).replace(/^\/*/, "/").replace(/\/+$/, "") || "/";
    u.searchParams.delete("__p");
    try {
      if (req.method === "OPTIONS") return send(res, 204, null, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, mcp-protocol-version", "Access-Control-Allow-Methods": "GET, POST" });
      if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp")
        return send(res, 200, { resource: RESOURCE, authorization_servers: [origin], scopes_supported: ["collegiapp"], bearer_methods_supported: ["header"], resource_name: "Collegiapp" }, { "Access-Control-Allow-Origin": "*" });
      if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/oauth-authorization-server/mcp" || p === "/.well-known/openid-configuration")
        return send(res, 200, metadata(), { "Access-Control-Allow-Origin": "*" });
      if (p === "/oauth/register" && req.method === "POST") return register(req, res);
      if (p === "/oauth/authorize" && req.method === "GET") return authorize(req, res, u.searchParams);
      if (p === "/oauth/done" && req.method === "POST") return await done(req, res);
      if (p === "/oauth/token" && req.method === "POST") return token(req, res);
      if (p === "/mcp") return await mcp(req, res);
      send(res, 404, { error: "not found" });
    } catch (e) {
      console.error(e);
      send(res, 500, { error: "Collegiapp's connector failed: " + (e && e.message) });
    }
  }
}

function clip(s, n) { return Array.from(s).slice(0, n).join(""); }

module.exports = { makeHandler, okRedirect };
