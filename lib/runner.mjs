// The conformance runner: applies the specification's conformance tests to one
// linter. It's the one runner every CI uses: the spec's CI on a pull request's
// own tests, the toolbox's CI on its pinned spec commit, and the conformance
// board on spec main (openlint/community discussion #53).
//
// Ported from openlint/spec tools/conformance.py, with the same contract:
//
//   * The linter command is a template. {ruleset} and {document} are replaced
//     with fixture paths, and the command runs in the test's directory so
//     relative references in fixtures resolve.
//   * The linter prints the results as a JSON array on stdout, in the result
//     model of the specification, with [] when there are none.
//   * When the ruleset can't be loaded, the linter prints nothing parseable as
//     JSON on stdout and exits nonzero.
//   * A linter that runs past the timeout, or exits 0 without printing
//     results, breaks the contract and fails the test whatever it expects.
//
// Added here: a list of known failures. A test on the list that fails doesn't
// fail the run. A test on the list that passes does, so the list can't go
// stale.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export const TIMEOUT_MS = 10_000;
const PREFLIGHT_RULESET = "rules:\n  preflight:\n    given: $\n    then:\n      function: truthy\n";
const TEST_ID = /^\/conf\/[a-z0-9]+(-[a-z0-9]+)*\/[a-z0-9]+(-[a-z0-9]+)*$/;

export class RunnerError extends Error {}

// ---- loading -------------------------------------------------------------

// The file a fixture name refers to; it has to stay inside the test directory.
export function fixturePath(testDir, name) {
  if (typeof name !== "string" || !name || /^[/\\]/.test(name) || name.includes(":") || name.split(/[/\\]/).includes("..")) {
    throw new RunnerError(`fixture name ${JSON.stringify(name)} has to be a relative path inside the test directory`);
  }
  const path = resolve(testDir, name);
  const rel = relative(resolve(testDir), path);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new RunnerError(`fixture name ${JSON.stringify(name)} leaves the test directory`);
  return path;
}

// Every test in a conformance directory (<dir>/<topic>/<name>/test.json), by id.
export function loadTests(conformanceDir) {
  const dir = resolve(conformanceDir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new RunnerError(`${conformanceDir}: not a directory`);
  const tests = [];
  for (const topic of readdirSync(dir).sort()) {
    const topicDir = join(dir, topic);
    if (!statSync(topicDir).isDirectory()) continue;
    for (const name of readdirSync(topicDir).sort()) {
      const file = join(topicDir, name, "test.json");
      if (!existsSync(file)) continue;
      const id = `/conf/${topic}/${name}`;
      if (!TEST_ID.test(id)) throw new RunnerError(`${relative(dir, file)}: directory names don't form a test id /conf/<topic>/<name>`);
      let data;
      try {
        data = JSON.parse(readFileSync(file, "utf8"));
      } catch (e) {
        throw new RunnerError(`${relative(dir, file)}: ${e.message}`);
      }
      const problem = checkTest(data);
      if (problem) throw new RunnerError(`${relative(dir, file)}: ${problem}`);
      tests.push({ id, dir: join(topicDir, name), ...data });
    }
  }
  if (!tests.length) throw new RunnerError(`${conformanceDir}: no tests (expected <topic>/<name>/test.json)`);
  return tests;
}

// The fields the runner relies on. The spec's build validates test.json
// against test.schema.json in full; this only guards against running a test
// it would misread.
function checkTest(t) {
  if (!t || typeof t !== "object" || Array.isArray(t)) return "not an object";
  if (!Array.isArray(t.for) || !t.for.length) return '"for" has to list the requirements the test covers';
  if (typeof t.class !== "string") return '"class" is missing';
  const e = t.expect;
  if (!e || typeof e !== "object") return '"expect" is missing';
  const forms = ["ruleset", "rejected", "results"].filter((k) => k in e);
  if (forms.length !== 1) return '"expect" has to have exactly one of "ruleset", "rejected" or "results"';
  if ("ruleset" in e && !["valid", "invalid"].includes(e.ruleset)) return '"expect.ruleset" has to be "valid" or "invalid"';
  if ("results" in e && !Array.isArray(e.results)) return '"expect.results" has to be an array';
  return null;
}

// The status of each requirement ("current" or "proposed"), from the spec's
// registry (requirements.json), given as a path or URL.
export async function loadRegistry(source) {
  let text;
  if (/^https?:\/\//.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new RunnerError(`${source}: HTTP ${res.status}`);
    text = await res.text();
  } else {
    text = readFileSync(source, "utf8");
  }
  const reg = JSON.parse(text);
  if (!Array.isArray(reg.requirements)) throw new RunnerError(`${source}: no "requirements" array`);
  return {
    status: new Map(reg.requirements.map((r) => [r.id, r.status])),
    classes: (reg.classes || []).map((c) => ({ id: c.id, name: c.name, members: c.members || [] })),
    version: reg.version,
  };
}

// Known failures: { "failures": { "<test id>": { "reason": "...", "issue": "<url>" } } }
export function loadKnownFailures(file) {
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new RunnerError(`${file}: ${e.message}`);
  }
  const failures = data?.failures;
  if (!failures || typeof failures !== "object" || Array.isArray(failures)) throw new RunnerError(`${file}: needs a "failures" object keyed by test id`);
  for (const [id, entry] of Object.entries(failures)) {
    if (!TEST_ID.test(id)) throw new RunnerError(`${file}: ${JSON.stringify(id)} isn't a test id /conf/<topic>/<name>`);
    if (!entry || typeof entry.reason !== "string" || !entry.reason.trim()) throw new RunnerError(`${file}: ${id} needs a "reason"`);
  }
  return new Map(Object.entries(failures));
}

// ---- running the linter -------------------------------------------------

// The template split like a shell would (quotes, no expansion); a relative path
// that exists is made absolute, since tests run in their own directories.
export function linterCommand(template, cwd = process.cwd()) {
  const parts = [];
  let cur = "", quote = null, any = false;
  for (const ch of template) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      any = true;
    } else if (/\s/.test(ch)) {
      if (cur || any) parts.push(cur);
      cur = "";
      any = false;
    } else cur += ch;
  }
  if (quote) throw new RunnerError("unbalanced quote in the linter command");
  if (cur || any) parts.push(cur);
  if (!parts.length) throw new RunnerError("empty linter command");
  return parts.map((p) => (!p.includes("{") && !isAbsolute(p) && existsSync(resolve(cwd, p)) ? resolve(cwd, p) : p));
}

// What the linter did: { outcome: "results" | "rejected" | "broken", results, detail }
export function runLinter(cmd, ruleset, document, cwd, timeoutMs = TIMEOUT_MS) {
  const args = cmd.map((p) => p.replaceAll("{ruleset}", ruleset).replaceAll("{document}", document));
  return new Promise((done) => {
    let stdout = "", stderr = "", timedOut = false;
    let child;
    try {
      child = spawn(args[0], args.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return done({ outcome: "broken", detail: `the linter could not be started: ${e.message}` });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      done({ outcome: "broken", detail: `the linter could not be started: ${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return done({ outcome: "broken", detail: `the linter ran longer than ${timeoutMs / 1000} seconds` });
      done(classify(code, stdout, stderr));
    });
  });
}

export function classify(code, stdout, stderr) {
  const out = stdout.trimStart();
  if (out.startsWith("[")) {
    const results = leadingJson(out);
    if (Array.isArray(results)) return { outcome: "results", results, detail: stderr.trim() };
  }
  const detail = stderr.trim() || stdout.trim();
  if (code === 0) return { outcome: "broken", detail: `the linter exited with status 0 without printing results as JSON: ${detail.slice(0, 200)}` };
  return { outcome: "rejected", detail: detail || `exit ${code}` };
}

// The JSON value at the start of s, ignoring anything printed after it
// (like Python's raw_decode).
function leadingJson(s) {
  let depth = 0, inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") {
      if (--depth === 0) {
        try {
          return JSON.parse(s.slice(0, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

// ---- judging ------------------------------------------------------------

// Partial match: every field the expectation names must agree, nested objects
// recursively; "has" lists fields that must be present; "${document}" stands
// for the absolute path of the document fixture.
export function matches(expected, actual, document) {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  for (const [key, value] of Object.entries(expected)) {
    if (key === "has") {
      if (!value.every((k) => k in actual)) return false;
      continue;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      if (!matches(value, actual[key], document)) return false;
      continue;
    }
    const want = typeof value === "string" ? value.replaceAll("${document}", document) : value;
    if (!deepEqual(actual[key], want)) return false;
  }
  return true;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  return false;
}

// Null when the results meet the expectation, otherwise why not.
export function compare(expected, actual, document, ordered = false) {
  if (expected.length !== actual.length) return `expected ${expected.length} results, got ${actual.length}: ${summarize(actual)}`;
  if (ordered) {
    for (let i = 0; i < expected.length; i++) {
      if (!matches(expected[i], actual[i], document)) return `result ${i} does not match ${JSON.stringify(expected[i])}; got ${summarize(actual)}`;
    }
    return null;
  }
  const remaining = [...actual];
  for (const e of expected) {
    const i = remaining.findIndex((a) => matches(e, a, document));
    if (i === -1) return `no result matches ${JSON.stringify(e)}; got ${summarize(actual)}`;
    remaining.splice(i, 1);
  }
  return null;
}

export function summarize(results) {
  return JSON.stringify(results.map((r) => Object.fromEntries(["code", "path", "severity"].filter((k) => r && k in r).map((k) => [k, r[k]]))));
}

// Whether one test passed: { ok, reason }.
export function judge(test, run, document) {
  const e = test.expect;
  if (run.outcome === "broken") return { ok: false, reason: run.detail };
  if ("ruleset" in e) {
    const loaded = run.outcome === "results";
    const ok = loaded === (e.ruleset === "valid");
    return { ok, reason: ok ? "" : loaded ? "linter loaded a ruleset expected to be invalid" : `linter rejected a ruleset expected to be valid: ${run.detail}` };
  }
  if (e.rejected) {
    const ok = run.outcome === "rejected";
    return { ok, reason: ok ? "" : `linter accepted the ruleset and produced ${summarize(run.results)}` };
  }
  if (run.outcome === "rejected") return { ok: false, reason: `linter rejected the ruleset: ${run.detail}` };
  const reason = compare(e.results, run.results, document, Boolean(e.ordered));
  return { ok: !reason, reason: reason || "" };
}

// ---- the run ------------------------------------------------------------

// Runs the tests and returns a report. Nothing is printed; see format().
//   tests          from loadTests()
//   cmd            from linterCommand()
//   only           run only tests whose id starts with this
//   known          Map from loadKnownFailures(), or empty
//   registry       from loadRegistry(), or null: without it every test counts
//   onResult       called with each test's entry as it finishes
export async function run({ tests, cmd, only = "", known = new Map(), registry = null, timeoutMs = TIMEOUT_MS, onResult = () => {} }) {
  const tmp = mkdtempSync(join(tmpdir(), "openlint-conformance-"));
  try {
    const empty = join(tmp, "empty.yaml");
    writeFileSync(empty, "{}\n");
    const preflight = join(tmp, "preflight.yaml");
    writeFileSync(preflight, PREFLIGHT_RULESET);
    const pre = await runLinter(cmd, preflight, empty, tmp, timeoutMs);
    if (pre.outcome !== "results") {
      throw new RunnerError(`the linter printed no results for a ruleset every linter has to load:\n  ${(pre.detail || "").split("\n").slice(0, 6).join("\n  ")}`);
    }
    const selected = tests.filter((t) => t.id.startsWith(only));
    if (!selected.length) throw new RunnerError(`no test matches ${JSON.stringify(only)}`);
    const unknownKnown = [...known.keys()].filter((id) => !tests.some((t) => t.id === id));
    const entries = [];
    for (const test of selected) {
      const ruleset = fixturePath(test.dir, test.ruleset ?? "ruleset.yaml");
      const document = test.document ? fixturePath(test.dir, test.document) : empty;
      const r = await runLinter(cmd, ruleset, document, test.dir, timeoutMs);
      const { ok, reason } = judge(test, r, document);
      const proposed = registry ? test.for.some((id) => registry.status.get(id) === "proposed") : false;
      let status;
      if (proposed) status = ok ? "pass-proposed" : "fail-proposed";
      else if (known.has(test.id)) status = ok ? "unexpected-pass" : "known-failure";
      else status = ok ? "pass" : "fail";
      const entry = { id: test.id, class: test.class, for: test.for, status, reason: ok ? undefined : reason, known: known.get(test.id) };
      entries.push(entry);
      onResult(entry);
    }
    return summarizeRun(entries, registry, unknownKnown, only);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function summarizeRun(entries, registry, unknownKnown, only) {
  const count = (s) => entries.filter((e) => e.status === s).length;
  const failing = new Set(entries.filter((e) => e.status !== "pass" && e.status !== "pass-proposed").map((e) => e.id));
  const ranIds = new Set(entries.map((e) => e.id));
  let classesPassed = null;
  if (registry && !only) {
    const proposedReqs = new Set([...registry.status].filter(([, s]) => s === "proposed").map(([id]) => id));
    classesPassed = registry.classes
      .filter((c) => !c.members.some((m) => proposedReqs.has(m)))
      .filter((c) => {
        const ts = entries.filter((e) => e.class === c.name);
        return ts.length && ts.every((e) => !failing.has(e.id));
      })
      .map((c) => c.id);
  }
  const failedReqs = [...new Set(entries.filter((e) => e.status === "fail").flatMap((e) => e.for))].sort();
  const summary = {
    pass: count("pass"),
    fail: count("fail"),
    knownFailure: count("known-failure"),
    unexpectedPass: count("unexpected-pass"),
    proposedPass: count("pass-proposed"),
    proposedFail: count("fail-proposed"),
  };
  // Known failures for tests that no longer exist are reported, not fatal:
  // the toolbox's list may name tests a newer spec commit renamed.
  return { ok: summary.fail === 0 && summary.unexpectedPass === 0, summary, entries, failedRequirements: failedReqs, classesPassed, staleKnownFailures: unknownKnown.filter((id) => !ranIds.has(id)) };
}

// The human-readable report.
export function format(report) {
  const lines = [];
  const s = report.summary;
  const counted = s.pass + s.fail + s.knownFailure + s.unexpectedPass;
  lines.push("", `${s.pass + s.unexpectedPass} of ${counted} tests passed`);
  if (s.knownFailure) lines.push(`${s.knownFailure} known failures (on the list, still failing)`);
  if (s.unexpectedPass) lines.push(`${s.unexpectedPass} tests on the known-failures list now pass: take them off the list`);
  if (s.fail) lines.push(`${s.fail} tests failed that aren't on the known-failures list`);
  if (s.proposedPass + s.proposedFail) lines.push(`${s.proposedPass} of ${s.proposedPass + s.proposedFail} tests of proposed requirements pass; they don't count`);
  if (report.failedRequirements.length) lines.push("requirements with a failing test:", ...report.failedRequirements.map((r) => `  ${r}`));
  if (report.classesPassed?.length) lines.push(`conformance classes passed in full: ${report.classesPassed.join(", ")}`);
  if (report.staleKnownFailures.length) lines.push("known failures that name no test in this spec:", ...report.staleKnownFailures.map((id) => `  ${id}`));
  return lines.join("\n");
}

export function formatEntry(e) {
  const mark = { pass: "pass", fail: "FAIL", "known-failure": "known", "unexpected-pass": "UNEXPECTED PASS", "pass-proposed": "pass", "fail-proposed": "fail" }[e.status];
  const note = e.status.endsWith("-proposed") ? "  (proposed requirement, not counted)" : e.status === "known-failure" ? `  (${e.known.issue || e.known.reason})` : "";
  const lines = [`${mark}  ${e.id}${note}`];
  if (e.reason && e.status !== "known-failure") lines.push(`      ${e.reason}`);
  if (e.status === "unexpected-pass") lines.push(`      on the known-failures list (${e.known.reason}), but it passes`);
  return lines.join("\n");
}
