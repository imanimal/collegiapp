// node --test integrations/firefox/tests/util.test.js
const test = require("node:test"), assert = require("node:assert");
globalThis.browser = { storage: {}, runtime: {} };
require("../src/lib/util.js");
require("../src/lib/themes.js");
const u = globalThis.CF.u;

test("subjects lose reply and forward prefixes", () => {
  assert.equal(u.bareSubject("Re: Fwd: RE: CMPSC 130A: PA3 out"), "CMPSC 130A: PA3 out");
  assert.equal(u.bareSubject("Fw[2]: Lab moved"), "Lab moved");
  assert.equal(u.bareSubject("Reading for Friday"), "Reading for Friday");
});

test("a class is found by code with or without the space, or by alias", () => {
  const cls = [{ code: "CMPSC 130A", aliases: ["algo"] }, { code: "MATH 4B", aliases: [] }, { code: "OLD 1", aliases: [], hidden: true }];
  assert.equal(u.findClass("[cmpsc130a] PA3 released", cls).code, "CMPSC 130A");
  assert.equal(u.findClass("Your algo midterm", cls).code, "CMPSC 130A");
  assert.equal(u.findClass("Math 4B section moved", cls).code, "MATH 4B");
  assert.equal(u.findClass("old 1 notice", cls), null);
  assert.equal(u.findClass("Lunch on Friday", cls), null);
});

test("the quick-add class word is an alias, else the course number", () => {
  assert.equal(u.classWord({ code: "CMPSC 130A", aliases: ["algo"] }), "algo");
  assert.equal(u.classWord({ code: "MATH 4B", aliases: [] }), "4b");
  assert.equal(u.classWord(null), "");
});

test("built-in themes pass their contrast checks", () => {
  for (const t of globalThis.CF.themes.BUILTIN) assert.deepEqual(globalThis.CF.themes.checks(t.tokens), [], t.id);
});

test("a task line drops tags and writes the class once", () => {
  const c = { code: "CMPSC 130A", aliases: [] };
  assert.equal(u.taskLine("Re: [CMPSC 130A] PA3 released", c), "PA3 released 130a");
  assert.equal(u.taskLine("CMPSC130A: Midterm room change", c), "Midterm room change 130a");
  assert.equal(u.taskLine("Fwd: Lunch?", null), "Lunch?");
});
