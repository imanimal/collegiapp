/* The user's list in Firestore, read and written as the user (Firebase ID token over REST), so firestore.rules still
   decide what the connector can touch. Documents are the sync's own (docs/SYNC.md § How it works): an item is
   users/{uid}/items/{id} with `j` its Rust JSON, `c` its course's, `d` the device and `s` the server's time; the
   courses live in users/{uid}/meta/settings as `course.<id>` keys. The desktop and web apps pull what this writes on
   their next sync, like an edit from another device. */
"use strict";
const API = "https://firestore.googleapis.com/v1";
const DEVICE = "claude"; // `d` and updated_by on what the connector writes
const CACHE_MS = 15e3;

class Unauthorized extends Error {}

function firebase({ apiKey, projectId, fetch }) {
  const root = `projects/${projectId}/databases/(default)/documents`;
  const tokens = new Map(); // refresh token → { t, until }
  const cache = new Map(); // uid → { at, items, settings }

  async function json(r) {
    const text = await r.text();
    let v = null;
    try { v = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
    return v;
  }
  const why = (v, r) => (v && v.error && (v.error.message || v.error)) || "HTTP " + r.status;

  // Google's ID token from the sign-in page → a Firebase session of the connector's own (requestUri: the page's site)
  async function signIn(idToken, requestUri) {
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=${encodeURIComponent(apiKey)}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ postBody: `id_token=${encodeURIComponent(idToken)}&providerId=google.com`, requestUri, returnSecureToken: true }),
    });
    const v = await json(r);
    if (!r.ok || !v || !v.refreshToken || !v.localId) throw new Error("Google sign-in failed: " + why(v, r));
    return { uid: v.localId, rt: v.refreshToken, email: v.email || "" };
  }

  async function idToken(rt) {
    const c = tokens.get(rt);
    if (c && c.until > Date.now() + 300e3) return c.t;
    const r = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=refresh_token&refresh_token=" + encodeURIComponent(rt),
    });
    const v = await json(r);
    if (!r.ok || !v || !v.id_token) {
      const e = why(v, r);
      if (/TOKEN_EXPIRED|INVALID_REFRESH_TOKEN|USER_DISABLED|USER_NOT_FOUND/.test(e)) throw new Unauthorized(e);
      throw new Error("Firebase: " + e);
    }
    tokens.set(rt, { t: v.id_token, until: Date.now() + (parseInt(v.expires_in, 10) || 3600) * 1e3 });
    return v.id_token;
  }

  async function call(method, url, token, body) {
    const r = await fetch(url, {
      method, headers: Object.assign({ Authorization: "Bearer " + token }, body ? { "Content-Type": "application/json" } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    const v = await json(r);
    if (r.status === 404 && method === "GET") return null;
    if (r.status === 401) throw new Unauthorized(why(v, r));
    if (!r.ok) throw new Error(r.status === 403 ? "Firestore said no to this account" : "Firestore: " + why(v, r));
    return v;
  }
  const text = (f, k) => (f && f[k] && typeof f[k].stringValue === "string" ? f[k].stringValue : null);
  const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };

  // Every item document (j and c only) and the settings map. Cached a few seconds, so a run of tool calls reads once.
  async function load(uid, rt) {
    const c = cache.get(uid);
    if (c && Date.now() - c.at < CACHE_MS) return c;
    const token = await idToken(rt);
    const docs = [];
    let page = "";
    for (let i = 0; i < 100; i++) {
      const q = new URLSearchParams({ pageSize: "300" });
      q.append("mask.fieldPaths", "j"); q.append("mask.fieldPaths", "c");
      if (page) q.set("pageToken", page);
      const v = (await call("GET", `${API}/${root}/users/${uid}/items?${q}`, token)) || {};
      for (const d of v.documents || []) docs.push({ item: parse(text(d.fields, "j")), course: parse(text(d.fields, "c")) });
      if (!(page = v.nextPageToken)) break;
    }
    const s = await call("GET", `${API}/${root}/users/${uid}/meta/settings`, token);
    const out = { at: Date.now(), docs, settings: (s && parse(text(s.fields, "j"))) || {} };
    cache.set(uid, out);
    return out;
  }

  // Write whole item documents with the server's time, as the apps do.
  async function write(uid, rt, rows) {
    const token = await idToken(rt);
    const writes = rows.map(({ item, course }) => {
      const fields = { j: { stringValue: JSON.stringify(item) }, d: { stringValue: DEVICE } };
      if (course) fields.c = { stringValue: JSON.stringify(course) };
      return { update: { name: `${root}/users/${uid}/items/${item.id}`, fields }, updateTransforms: [{ fieldPath: "s", setToServerValue: "REQUEST_TIME" }] };
    });
    await call("POST", `${API}/${root}:commit`, token, { writes });
    const c = cache.get(uid);
    if (c) for (const { item, course } of rows) {
      const i = c.docs.findIndex((d) => d.item && d.item.id === item.id);
      if (i >= 0) c.docs[i] = { item, course }; else c.docs.push({ item, course });
    }
  }

  return { signIn, idToken, load, write };
}

module.exports = { firebase, Unauthorized, DEVICE };
