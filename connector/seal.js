/* Sealed strings: JSON encrypted with AES-256-GCM under CONNECTOR_KEY. The connector keeps no database of its own, so
   its OAuth client ids, codes and tokens are sealed records that only it can open, each with a kind (`k`) and, when
   it runs out, an expiry (`exp`, ms). */
"use strict";
const crypto = require("crypto");

function sealer(keyB64) {
  const key = Buffer.from(String(keyB64 || "").trim(), "base64");
  if (key.length !== 32) throw new Error("CONNECTOR_KEY must be 32 random bytes in base64");
  return {
    seal(o) {
      const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([c.update(JSON.stringify(o), "utf8"), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
    },
    // the record, or null when it isn't one of ours, is another kind or has run out
    open(s, kind) {
      try {
        const b = Buffer.from(String(s), "base64url");
        if (b.length < 29) return null;
        const d = crypto.createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
        d.setAuthTag(b.subarray(12, 28));
        const o = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
        if (!o || o.k !== kind || (o.exp && o.exp < Date.now())) return null;
        return o;
      } catch (e) {
        return null;
      }
    },
  };
}

module.exports = { sealer };
