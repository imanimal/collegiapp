/* Collegiapp for Firefox: the bridge client (background only). Collegiapp listens on 127.0.0.1:4747
   (src-tauri/src/bridge.rs):
     GET  /v1/ping                  { app, version, paired }
     POST /v1/pair {name}           { id, code }: Collegiapp shows the code and asks you to allow this browser
     GET  /v1/pair/<id>             { status: pending | allowed | denied | expired, token? }
     POST /v1/ask {ask, go, source} opens Ask AI with an email, page or selection attached; ask "setup" with go runs
                                    the "Set it up" preset at once
     POST /v1/capture {text, url, title, notes}   quick add in Collegiapp's grammar ("pa3 130a fri ~2h !!")
     POST /v1/notes {title, text, class, tags}    a new note
     GET  /v1/classes               { classes: [{ id, code, title, aliases, hidden }] }
     GET  /v1/dofirst               the top of Do first, or null
     GET  /v1/focus                 { active, until, level }
   Everything but ping and pair needs `Authorization: Bearer <token>` (storage.local "cap"). */
(function (g) {
  const CF = g.CF;
  const BASE = "http://127.0.0.1:4747";

  async function call(path, { method = "GET", body, token, ms = 4000 } = {}) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(BASE + path, { method, signal: ctl.signal, headers: Object.assign({ "Content-Type": "application/json" }, token ? { Authorization: "Bearer " + token } : {}),
        body: body ? JSON.stringify(body) : undefined });
      if (r.status === 401) { const e = new Error("Collegiapp forgot this browser. Connect again from the toolbar button."); e.unpaired = true; throw e; }
      if (!r.ok) { let m = ""; try { m = (await r.json()).error || ""; } catch (x) { /* not JSON */ } throw new Error(m ? "Collegiapp: " + m : `Collegiapp answered ${r.status}`); }
      return r.status === 204 ? null : await r.json();
    } catch (e) {
      if (e.name === "AbortError" || e instanceof TypeError) { const x = new Error("Collegiapp isn't running. Open it and try again."); x.offline = true; throw x; }
      throw e;
    } finally { clearTimeout(t); }
  }

  CF.cap = {
    BASE,
    HOME: "https://github.com/imanimal/collegiapp",
    ping: (token) => call("/v1/ping", { token, ms: 1500 }),
    pair: () => call("/v1/pair", { method: "POST", body: { name: "Collegiapp for Firefox" } }),
    pairStatus: (id) => call("/v1/pair/" + encodeURIComponent(id)),
    ask: (token, body) => call("/v1/ask", { method: "POST", token, body }),
    capture: (token, body) => call("/v1/capture", { method: "POST", token, body }),
    note: (token, body) => call("/v1/notes", { method: "POST", token, body }),
    classes: (token) => call("/v1/classes", { token }),
    doFirst: (token) => call("/v1/dofirst", { token }),
    focus: (token) => call("/v1/focus", { token, ms: 1500 }),
  };
})(globalThis);
