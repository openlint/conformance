import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, compare, fixturePath, judge, linterCommand, loadKnownFailures, loadTests, matches, run, RunnerError } from "../lib/runner.mjs";

const doc = "/abs/document.yaml";

test("matches compares only the fields the expectation names", () => {
  assert.ok(matches({ code: "a" }, { code: "a", path: ["x"] }, doc));
  assert.ok(!matches({ code: "a" }, { code: "b" }, doc));
  assert.ok(matches({ path: ["info", 0] }, { path: ["info", 0] }, doc));
  assert.ok(!matches({ path: ["info"] }, { path: ["info", 0] }, doc));
  assert.ok(matches({ range: { start: { line: 1 } } }, { range: { start: { line: 1, character: 4 } } }, doc));
  assert.ok(matches({ has: ["message", "range"] }, { message: "m", range: {} }, doc));
  assert.ok(!matches({ has: ["source"] }, { message: "m" }, doc));
  assert.ok(matches({ source: "${document}" }, { source: doc }, doc));
  assert.ok(!matches({ code: "a" }, null, doc));
});

test("compare checks the count, then matches in any order unless ordered", () => {
  const actual = [{ code: "b" }, { code: "a" }];
  assert.equal(compare([{ code: "a" }, { code: "b" }], actual, doc), null);
  assert.match(compare([{ code: "a" }, { code: "b" }], actual, doc, true), /result 0 does not match/);
  assert.match(compare([{ code: "a" }], actual, doc), /expected 1 results, got 2/);
  assert.match(compare([{ code: "a" }, { code: "a" }], actual, doc), /no result matches/);
});

test("classify follows the linter contract", () => {
  assert.equal(classify(1, '[{"code":"a"}]', "").outcome, "results");
  assert.equal(classify(0, "  []\ntrailing text", "").outcome, "results");
  assert.equal(classify(2, "Error: bad ruleset", "").outcome, "rejected");
  assert.equal(classify(0, "no json", "").outcome, "broken");
});

test("judge handles the three forms of expect", () => {
  const results = { outcome: "results", results: [] };
  const rejected = { outcome: "rejected", detail: "nope" };
  assert.ok(judge({ expect: { ruleset: "valid" } }, results, doc).ok);
  assert.ok(!judge({ expect: { ruleset: "valid" } }, rejected, doc).ok);
  assert.ok(judge({ expect: { ruleset: "invalid" } }, rejected, doc).ok);
  assert.ok(judge({ expect: { rejected: true } }, rejected, doc).ok);
  assert.ok(!judge({ expect: { rejected: true } }, results, doc).ok);
  assert.ok(judge({ expect: { results: [] } }, results, doc).ok);
  assert.ok(!judge({ expect: { results: [] } }, rejected, doc).ok);
  assert.ok(!judge({ expect: { ruleset: "invalid" } }, { outcome: "broken", detail: "timeout" }, doc).ok);
});

test("fixturePath keeps fixtures inside the test directory", () => {
  assert.equal(fixturePath("/t", "ruleset.yaml"), "/t/ruleset.yaml");
  for (const bad of ["/etc/passwd", "../x", "a/../../x", "c:x", ""]) assert.throws(() => fixturePath("/t", bad), RunnerError);
});

test("linterCommand splits like a shell and keeps placeholders", () => {
  assert.deepEqual(linterCommand("node 'my linter.js' lint -r {ruleset} {document}", "/nowhere"), ["node", "my linter.js", "lint", "-r", "{ruleset}", "{document}"]);
  assert.throws(() => linterCommand("node 'open"), RunnerError);
});

test("loadKnownFailures needs a reason for each test id", () => {
  const dir = mkdtempSync(join(tmpdir(), "kf-"));
  const f = join(dir, "kf.json");
  writeFileSync(f, JSON.stringify({ failures: { "/conf/given/x": { reason: "bug", issue: "https://example.org/1" } } }));
  assert.equal(loadKnownFailures(f).get("/conf/given/x").reason, "bug");
  writeFileSync(f, JSON.stringify({ failures: { "/conf/given/x": {} } }));
  assert.throws(() => loadKnownFailures(f), /needs a "reason"/);
  writeFileSync(f, JSON.stringify({ failures: { "given/x": { reason: "r" } } }));
  assert.throws(() => loadKnownFailures(f), /isn't a test id/);
});

// A fake linter: node script that prints results for a ruleset with "rules"
// and rejects anything else.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "conf-"));
  const linter = join(dir, "linter.mjs");
  writeFileSync(linter, `import { readFileSync } from "node:fs";
const r = readFileSync(process.argv[2], "utf8");
if (!r.includes("rules")) { console.error("bad ruleset"); process.exit(2); }
console.log(r.includes("fire") ? JSON.stringify([{ code: "fire", path: [] }]) : "[]");
`);
  const conf = join(dir, "conformance");
  const add = (topic, name, data, ruleset) => {
    const d = join(conf, topic, name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "test.json"), JSON.stringify({ for: [`/req/${topic}/${name}`], class: "core", purpose: "p", ...data }));
    writeFileSync(join(d, "ruleset.yaml"), ruleset);
    if (data.document) writeFileSync(join(d, data.document), "a: 1\n");
  };
  add("a", "valid", { expect: { ruleset: "valid" } }, "rules: {}\n");
  add("a", "invalid", { expect: { ruleset: "invalid" } }, "nothing\n");
  add("b", "fires", { document: "doc.yaml", expect: { results: [{ code: "fire" }] } }, "rules: fire\n");
  add("b", "wrong", { document: "doc.yaml", expect: { results: [{ code: "other" }] } }, "rules: fire\n");
  return { dir, conf, cmd: ["node", linter, "{ruleset}", "{document}"] };
}

test("run: counts failures, honours known failures and catches stale ones", async () => {
  const { conf, cmd } = fixture();
  const tests = loadTests(conf);
  assert.deepEqual(tests.map((t) => t.id), ["/conf/a/invalid", "/conf/a/valid", "/conf/b/fires", "/conf/b/wrong"]);

  let report = await run({ tests, cmd });
  assert.equal(report.ok, false);
  assert.deepEqual(report.summary, { pass: 3, fail: 1, knownFailure: 0, unexpectedPass: 0, proposedPass: 0, proposedFail: 0 });
  assert.deepEqual(report.failedRequirements, ["/req/b/wrong"]);

  report = await run({ tests, cmd, known: new Map([["/conf/b/wrong", { reason: "bug" }]]) });
  assert.equal(report.ok, true);
  assert.equal(report.summary.knownFailure, 1);

  report = await run({ tests, cmd, known: new Map([["/conf/b/wrong", { reason: "bug" }], ["/conf/b/fires", { reason: "stale" }], ["/conf/z/gone", { reason: "old" }]]) });
  assert.equal(report.ok, false);
  assert.equal(report.summary.unexpectedPass, 1);
  assert.deepEqual(report.staleKnownFailures, ["/conf/z/gone"]);
});

test("run: tests of proposed requirements don't count", async () => {
  const { conf, cmd } = fixture();
  const registry = { status: new Map([["/req/b/wrong", "proposed"]]), classes: [{ id: "/conf/core", name: "core", members: ["/req/b/wrong"] }] };
  const report = await run({ tests: loadTests(conf), cmd, registry });
  assert.equal(report.ok, true);
  assert.equal(report.summary.proposedFail, 1);
  assert.deepEqual(report.classesPassed, []);
});

test("run: a linter that can't load the preflight ruleset stops the run", async () => {
  const { conf } = fixture();
  await assert.rejects(run({ tests: loadTests(conf), cmd: ["node", "-e", "process.exit(3)"] }), /printed no results/);
});
