/* Collegiapp for Firefox: Gmail's colours in your theme. Gmail sets nearly every colour on its own class rules (some
   30,000), so instead of chasing class names this rewrites Gmail's stylesheets in place: each colour becomes the theme
   token that plays the same part, judged by how close it sits to Gmail's paper or its ink (Gmail's light or dark theme
   alike). White panels become --pc-surface, the page --pc-bg, hover tints --pc-surface2, hairlines --pc-line, grey text
   --pc-text2/3, Google blue the accent. Other hues (red badges, label colours) stay. Values are var(--pc-*), so a theme
   change needs no second pass, and every change is kept so turning the look off puts Gmail back exactly.
   Icons drawn as grey or white pictures can't be recoloured, so when your theme and Gmail's are opposite (a dark theme
   on Gmail's light one) they're inverted. */
(function () {
  const CF = globalThis.CF || (globalThis.CF = {});
  const COLOR = /#[0-9a-f]{3,8}\b|rgba?\([^()]*\)|\b(white|black|whitesmoke|gainsboro|silver|(light|dark|dim)?gr[ae]y)\b/gi;
  const NAMED = { white: "#ffffff", black: "#000000", whitesmoke: "#f5f5f5", gainsboro: "#dcdcdc", silver: "#c0c0c0", gray: "#808080", grey: "#808080", lightgray: "#d3d3d3", lightgrey: "#d3d3d3", darkgray: "#a9a9a9", darkgrey: "#a9a9a9", dimgray: "#696969", dimgrey: "#696969" };
  // Gmail's colour variables (--gm3-sys-color-surface, --gm3-sys-color-on-surface…) by what their names say they paint
  const VROLE = (p) => (!/colou?r|surface|background|outline|primary|secondary|tertiary|text|-bg\b|-fg\b/i.test(p) || /-rgb$|font|shadow|elevation|opacity|state-layer|shape/i.test(p) ? null
    : /(^|-)on-|text|foreground|-fg\b|icon/i.test(p) ? "fg" : /outline|border|divider|stroke/i.test(p) ? "line" : "bg");
  const ROLE = (p) => p.startsWith("--") ? VROLE(p) : (p === "background-color" || p === "background-image" ? "bg" : p === "color" || p === "fill" || p === "stroke" || p === "caret-color" || p === "text-decoration-color" ? "fg" : /^(border-(top|right|bottom|left)-color|outline-color|column-rule-color)$/.test(p) ? "line" : null);
  const ICON = /url\("?https:\/\/(ssl|www)\.gstatic\.com\/(ui\/v1\/icons|images\/icons\/material)\/[^)]*?(black|baseline_nv|_grey|gm_grey|white|_gm_)/i;
  const v = (k) => `var(--pc-${k})`, mix = (k, pct, to) => `color-mix(in srgb, var(--pc-${k}) ${Math.round(pct)}%, ${to || "transparent"})`;

  function rgba(c) {
    c = NAMED[c.toLowerCase()] || c;
    if (c[0] === "#") {
      let h = c.slice(1); if (h.length <= 4) h = [...h].map((x) => x + x).join("");
      if (h.length !== 6 && h.length !== 8) return null;
      return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1);
    }
    const n = c.slice(c.indexOf("(") + 1, -1).split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    if (n.length < 3 || n.some(isNaN)) return null;
    return [n[0], n[1], n[2], n.length > 3 ? n[3] : 1];
  }
  const lum = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  function hue([r, g, b]) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn; if (!d) return 0;
    const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (h * 60 + 360) % 360;
  }

  /** One colour, in its role, as a token; null keeps Gmail's. `dark`: Gmail's own theme is dark; `onBlue`: the same
      rule paints a blue background (white text there is text on the accent). */
  function map(c, role, dark, onBlue) {
    const x = rgba(c); if (!x || x[3] === 0) return null;
    const L = lum(x), t = dark ? L : 1 - L; // 0 = Gmail's paper, 1 = Gmail's ink
    const chroma = (Math.max(x[0], x[1], x[2]) - Math.min(x[0], x[1], x[2])) / 255, h = hue(x);
    const blue = chroma > 0.12 && h >= 195 && h <= 235;
    if (chroma > 0.12 && t > 0.04 && t < 0.88) {
      if (!blue) return null; // red, green, yellow, label colours: they mean something
      if (x[3] < 1) return mix("accent", x[3] * 100);
      if (role === "bg") return t < 0.3 ? mix("accent", 22, v("surface")) : v("accent");
      if (role === "line") return t < 0.3 ? mix("accent", 40, v("line")) : v("accent");
      return t < 0.3 ? v("accent") : v("acc2");
    }
    if (x[3] < 1) return t > 0.5 ? mix("text", x[3] * 100) : mix("surface", x[3] * 100);
    if (role === "bg") return v(t < 0.006 ? "surface" : t < 0.035 ? "bg" : t < 0.1 ? "surface2" : t < 0.22 ? "line" : t < 0.5 ? "text3" : t < 0.75 ? "text2" : "text");
    if (role === "line") return v(t < 0.3 ? "line" : t < 0.6 ? "text3" : "text2");
    return t > 0.82 ? v("text") : t > 0.55 ? v("text2") : t > 0.25 ? v("text3") : t > 0.08 ? v("line") : onBlue ? v("on-accent") : v("surface");
  }

  function make(doc) {
    const undo = [];
    let done = new WeakSet(), seen = new WeakMap();
    let dark = null, on = false, flip = false;
    function rule(r) {
      if (done.has(r)) return; done.add(r);
      if (r.cssRules && !r.style) { for (const k of r.cssRules) rule(k); return; }
      const st = r.style; if (!st || !st.length || /data-cf|\.cf-|#cf-/.test(r.selectorText || "")) return; // ours
      const bg = st.getPropertyValue("background-color"), bgx = bg && rgba(bg.trim());
      const onBlue = !!(bgx && bgx[3] > 0.5 && hue(bgx) >= 195 && hue(bgx) <= 235 && (Math.max(...bgx.slice(0, 3)) - Math.min(...bgx.slice(0, 3))) / 255 > 0.3);
      const change = [];
      for (let i = 0; i < st.length; i++) {
        const p = st[i], role = ROLE(p); if (!role) continue;
        const val = st.getPropertyValue(p); if (!val || val.includes("var(--pc-")) continue;
        // colours outside url(…), which can name a colour ("arrow_white_24dp.png")
        const nv = val.split(/(url\([^)]*\))/).map((s, j) => (j % 2 ? s : s.replace(COLOR, (c) => map(c, role, dark, onBlue) || c))).join("");
        if (nv !== val) change.push([p, nv, val, st.getPropertyPriority(p)]);
      }
      const img = st.getPropertyValue("background-image");
      if (img && ICON.test(img) && !st.getPropertyValue("filter")) change.push(["filter", "var(--cf-icon-flip, none)", "", ""]);
      for (const [p, nv, val, pri] of change) { st.setProperty(p, nv, pri); undo.push([st, p, val, pri]); }
    }
    function sheet(s) {
      let rs; try { rs = s.cssRules; } catch (e) { return; } // another site's stylesheet (fonts)
      if (seen.get(s) === rs.length) return; seen.set(s, rs.length);
      for (const r of rs) rule(r);
    }
    return {
      /** Gmail's own theme, read once before anything changes, from its app frame's text (.wl; the loading screen
          before it isn't themed, and a picture theme leaves its background clear). */
      measure() {
        const wl = dark === null && doc.querySelector(".wl"); if (!wl) return;
        const x = rgba(getComputedStyle(wl).color);
        if (x) { dark = lum(x) > 0.5; doc.documentElement.dataset.cfGmail = dark ? "dark" : "light"; }
      },
      run(enabled, scheme) {
        this.measure(); if (dark === null) return;
        if (!enabled) { if (on) this.off(); return; }
        on = true;
        for (const s of doc.styleSheets) sheet(s);
        const f = (scheme === "dark") !== dark;
        if (f !== flip) { flip = f; doc.documentElement.style.setProperty("--cf-icon-flip", f ? "invert(1) hue-rotate(180deg)" : "none"); }
      },
      off() {
        for (let i = undo.length - 1; i >= 0; i--) { const [st, p, val, pri] = undo[i]; if (val) st.setProperty(p, val, pri); else st.removeProperty(p); }
        undo.length = 0; on = false; flip = false; done = new WeakSet(); seen = new WeakMap();
        doc.documentElement.style.removeProperty("--cf-icon-flip");
      },
      get gmailDark() { return dark; },
    };
  }
  CF.recolor = { make, map };
})();
