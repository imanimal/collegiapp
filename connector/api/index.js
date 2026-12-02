/* Vercel entry point: every path (vercel.json rewrites /mcp, /oauth/* and /.well-known/* here) goes to the hosted
   connector in ../app.js. CONNECTOR_KEY (32 random bytes in base64) seals its tokens; it's a Vercel environment
   variable, and changing it signs every client out. The project's apiKey and id come from ui/js/cloud-config.js,
   like the apps. */
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");
const { makeHandler } = require("../app");

const cfg = (() => {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "ui", "cloud-config.js"), "utf8"), ctx);
  return ctx.window.CA_CLOUD;
})();
const host = process.env.VERCEL_PROJECT_PRODUCTION_URL;
const origin = process.env.CONNECTOR_ORIGIN || (host ? "https://" + host : "http://localhost:3000");

let handle = null;
module.exports = (req, res) => {
  handle = handle || makeHandler({ key: process.env.CONNECTOR_KEY, apiKey: cfg.apiKey, projectId: cfg.projectId, origin, page: `https://${cfg.projectId}.firebaseapp.com` });
  return handle(req, res);
};
