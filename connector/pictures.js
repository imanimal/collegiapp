/* A note's drawings and pasted pictures as images Claude can look at (read_note). A pasted PNG, JPEG, GIF or WebP goes
   as it is. A drawing is an SVG, which a chat can't take, so resvg paints it on white as a PNG. resvg is an optional
   install: without it (or when a drawing won't render) that drawing is listed under `missed` and the note still reads.
   The desktop app does the same in src-tauri/src/pictures.rs. */
"use strict";

let Resvg = null;
try { ({ Resvg } = require("@resvg/resvg-js")); } catch (e) { Resvg = null; }
// a server has no fonts of its own, so a drawing's labels are set in this one
let FONT = null;
try { FONT = require.resolve("dejavu-fonts-ttf/ttf/DejaVuSans.ttf"); } catch (e) { FONT = null; }

const MAX = 8, EDGE = 1400, MIN = 480;

function drawSvg(b64) {
  const svg = Buffer.from(b64, "base64").toString("utf8");
  const num = (k) => { const m = new RegExp(`<svg[^>]*\\s${k}="([\\d.]+)`).exec(svg); return m ? parseFloat(m[1]) : 0; };
  const w = num("width") || 600, h = num("height") || 400;
  const k = Math.min(EDGE / Math.max(w, h), Math.max(1, MIN / Math.min(w, h)));
  const r = new Resvg(svg, { background: "#fff", fitTo: { mode: "width", value: Math.max(1, Math.round(w * k)) },
    font: { fontFiles: FONT ? [FONT] : [], loadSystemFonts: true, defaultFontFamily: "DejaVu Sans", sansSerifFamily: "DejaVu Sans" } });
  return Buffer.from(r.render().asPng()).toString("base64");
}

// media: the data addresses in stand-in order (drawing:1 first). Returns { images: [{ n, mime, data }], missed: [n] }.
function pictures(media) {
  const images = [], missed = [];
  (media || []).forEach((src, i) => {
    const n = i + 1, m = /^data:(image\/[a-z+]+);base64,([A-Za-z0-9+/=]+)$/i.exec(src);
    if (!m || i >= MAX) return missed.push(n);
    const mime = m[1].toLowerCase();
    if (/^image\/(png|jpeg|gif|webp)$/.test(mime)) return images.push({ n, mime, data: m[2] });
    if (mime !== "image/svg+xml" || !Resvg) return missed.push(n);
    try { images.push({ n, mime: "image/png", data: drawSvg(m[2]) }); } catch (e) { missed.push(n); }
  });
  return { images, missed };
}

module.exports = { pictures, canDraw: () => !!Resvg };
