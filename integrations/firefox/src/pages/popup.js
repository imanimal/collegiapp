/* Collegiapp for Firefox: the toolbar popup (Alt+Shift+C). Connect, quick add, the four actions on the tab in front of
   you, the top of Do first, and the Gmail settings. Everything goes through the background (CF.ask). */
const CF = globalThis.CF, u = CF.u, $ = (s) => document.querySelector(s);
let S = CF.DEFAULTS, st = null, peek = null;

const THEMES = CF.themes.BUILTIN;
function look() { CF.themes.apply(CF.themes.pick(S, THEMES)); }

async function draw() {
  S = await CF.store.settings(); look();
  const r = await CF.ask("status"); st = r.st;
  const pill = $("#state");
  pill.textContent = !st.up ? "Not running" : r.paired && st.paired ? "Connected" : "Not connected";
  pill.dataset.k = !st.up ? "bad" : r.paired && st.paired ? "ok" : "warn";
  const m = $("#main");
  if (!st.up) m.innerHTML = `<section class="card"><p>Collegiapp isn't running on this computer. Open it (it can stay in the tray) and this connects by itself.</p>
    <p class="dim">Don't have it? <a href="${CF.u.esc("https://github.com/imanimal/collegiapp")}" target="_blank" rel="noopener">Get Collegiapp</a>.</p></section>`;
  else if (!(r.paired && st.paired)) m.innerHTML = pairHTML(r.pairing);
  else m.innerHTML = mainHTML();
  m.insertAdjacentHTML("beforeend", settingsHTML());
  if (st.up && r.paired && st.paired) { fillTab(); fillDoFirst(); const q = $("#q"); if (q) q.focus(); }
}

function pairHTML(p) {
  const live = p && p.status === "pending";
  const why = p && { denied: "Collegiapp said no. Try again if that was a slip.", expired: "Nobody answered in time. Try again.", error: p.error }[p.status];
  return `<section class="card"><p>Connect this browser so Gmail and any page can send to Collegiapp.</p>
    ${live ? `<div class="lcd big">${u.esc(p.code)}</div><p class="dim">Collegiapp is asking whether to allow "Collegiapp for Firefox". Check the code matches and click Allow.</p>`
      : `<button class="key primary" data-a="pair">Connect</button>${why ? `<p class="bad">${u.esc(why)}</p>` : ""}`}</section>`;
}

function mainHTML() {
  return `<form class="card qa" id="qa"><label class="sub" for="q">Quick add</label>
      <input id="q" placeholder="pa3 130a fri 11:59p ~4h !!" autocomplete="off" spellcheck="false">
      <div class="row"><label class="tog"><input type="checkbox" id="qlink"> Link this tab</label><span class="sp"></span><button class="key primary" type="submit">Add</button></div>
      <p class="msg" id="qmsg" role="status"></p></form>
    <section class="card"><div class="sub" id="tabT">This tab</div>
      <div class="keys"><button class="key primary" data-a="setup" title="Your AI reads it and drafts the tasks, events and note it needs (Alt+Shift+S)">Set it up</button><button class="key" data-a="ask">Ask AI…</button><button class="key" data-a="task">Add task</button><button class="key" data-a="note">Save note</button></div>
      <p class="msg" id="tmsg" role="status"></p></section>
    <section class="card" id="df" hidden></section>`;
}

function settingsHTML() {
  const opt = (sel, look) => THEMES.map((t) => `<option value="${t.id}"${t.id === sel ? " selected" : ""}>${u.esc(t.name)}</option>`).join("");
  const tog = (k, l) => `<label class="tog"><input type="checkbox" data-s="${k}"${S[k] ? " checked" : ""}> ${l}</label>`;
  return `<details class="card set"><summary class="sub">Gmail and theme</summary>
    ${tog("gmailBar", "Collegiapp bar on open emails")}${tog("gmailLook", "Gmail in my theme")}${tog("focusVeil", "Cover the inbox during a focus session")}
    <div class="grid"><label>Day<select data-s="theme">${opt(S.theme)}</select></label><label>Night<select data-s="nightTheme">${opt(S.nightTheme)}</select></label>
    <label>Night is<select data-s="night"><option value="auto"${S.night === "auto" ? " selected" : ""}>With the system</option><option value="on"${S.night === "on" ? " selected" : ""}>Always</option><option value="off"${S.night === "off" ? " selected" : ""}>Never</option></select></label></div>
    ${st && st.paired ? `<button class="key ghost sm" data-a="unpair">Disconnect this browser</button>` : ""}</details>`;
}

async function fillTab() {
  peek = await CF.ask("tabPeek").catch(() => null);
  const t = $("#tabT"); if (!t || !peek) return;
  t.textContent = peek.gmail ? "Gmail · open an email first" : peek.kind === "email" ? "This email · " + u.clip(peek.title, 46) : peek.kind === "selection" ? "The selected text" : "This page · " + u.clip(peek.title || peek.url, 46);
}
async function fillDoFirst() {
  const r = await CF.ask("doFirst"), el = $("#df"); if (!el || !r.ok || !r.value || !r.value.item) return;
  const it = r.value.item, why = ((r.value.score || {}).reasons || []).slice(0, 2).join(" · ");
  el.hidden = false;
  el.innerHTML = `<div class="sub">Do first</div><div class="lcd row"><b>${u.esc(it.title)}</b></div>${why ? `<p class="dim">${u.esc(why)}</p>` : ""}`;
}

function say(id, r, ok) { const m = $(id); if (!m) return; m.textContent = r.ok ? ok || r.done.join(" · ") : r.error; m.dataset.k = r.ok ? "ok" : "bad"; }

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-a]"); if (!b) return;
  const a = b.dataset.a;
  if (a === "pair") { b.disabled = true; await CF.ask("pair"); return draw(); }
  if (a === "unpair") { await CF.ask("unpair"); return draw(); }
  b.disabled = true;
  const r = await CF.ask("tabAct", { act: a });
  b.disabled = false; say("#tmsg", r);
  if (r.ok && (a === "setup" || a === "ask")) setTimeout(() => window.close(), 900);
});
document.addEventListener("submit", async (e) => {
  if (e.target.id !== "qa") return;
  e.preventDefault();
  const q = $("#q"), text = q.value.trim(); if (!text) return q.focus();
  const link = $("#qlink").checked && peek && peek.url;
  const r = await CF.ask("capture", { text, url: link || null, title: link ? (peek.kind === "email" ? "Email" : u.clip(peek.title, 60)) : null });
  say("#qmsg", r, r.ok ? "Added · " + (r.value.title || text) : "");
  if (r.ok) q.value = "";
});
document.addEventListener("change", async (e) => {
  const k = e.target.dataset.s; if (!k) return;
  await CF.store.setSettings({ [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });
  S = await CF.store.settings(); look();
});
CF.api.storage.onChanged.addListener((ch) => { if (ch.pairing || ch.cap) draw(); });
draw();
