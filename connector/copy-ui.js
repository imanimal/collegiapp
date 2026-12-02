/* Copies what the connector shares with the rest of the repo into connector/ui/ (Vercel uploads only this folder):
   the quick-add and filter engine and the shape conversions from ui/js, the project config, and the local MCP server
   whose tools the connector serves. Runs before every deploy and every test (package.json). */
"use strict";
const fs = require("fs"), path = require("path");
const root = path.join(__dirname, ".."), out = path.join(__dirname, "ui");
fs.mkdirSync(out, { recursive: true });
for (const f of ["ui/js/engine.js", "ui/js/store.js", "ui/js/cloud-config.js", "integrations/claude-desktop/server.js", "integrations/claude-desktop/manifest.json"]) {
  fs.copyFileSync(path.join(root, f), path.join(out, path.basename(f)));
}
