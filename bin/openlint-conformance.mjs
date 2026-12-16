#!/usr/bin/env node
// openlint-conformance: run the OpenLint specification's conformance tests
// against one linter.
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { format, formatEntry, linterCommand, loadKnownFailures, loadRegistry, loadTests, run, RunnerError, TIMEOUT_MS } from "../lib/runner.mjs";

const USAGE = `Usage: openlint-conformance <conformance dir> --linter '<command>' [options]

  <conformance dir>       a spec version's conformance directory, such as spec/v1/conformance
  --linter <command>      the linter command, with {ruleset} and {document},
                          e.g. 'openlint lint -r {ruleset} -f json {document}'
  --known-failures <file> tests the linter is known to fail, with a reason each
  --registry <file|url>   the spec's requirements.json, so tests of proposed
                          requirements don't count and classes are reported
  --only <prefix>         run only tests whose id starts with this, e.g. /conf/given
  --json <file>           also write the report as JSON
  --timeout <seconds>     per test (default ${TIMEOUT_MS / 1000})

Exit status: 0 when every counted test passes and no known failure passes,
1 when not, 2 when the tests or the linter can't be run.`;

async function main(argv) {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        linter: { type: "string" },
        "known-failures": { type: "string" },
        registry: { type: "string" },
        only: { type: "string", default: "" },
        json: { type: "string" },
        timeout: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    console.error(`error: ${e.message}\n\n${USAGE}`);
    return 2;
  }
  const { values: o, positionals } = args;
  if (o.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length !== 1 || !o.linter) {
    console.error(USAGE);
    return 2;
  }
  try {
    const tests = loadTests(positionals[0]);
    const known = o["known-failures"] ? loadKnownFailures(o["known-failures"]) : new Map();
    const registry = o.registry ? await loadRegistry(o.registry) : null;
    const timeoutMs = o.timeout ? Number(o.timeout) * 1000 : TIMEOUT_MS;
    if (!(timeoutMs > 0)) throw new RunnerError("--timeout has to be a positive number of seconds");
    const report = await run({ tests, cmd: linterCommand(o.linter), only: o.only, known, registry, timeoutMs, onResult: (e) => console.log(formatEntry(e)) });
    console.log(format(report));
    if (o.json) writeFileSync(o.json, JSON.stringify(report, null, 2) + "\n");
    return report.ok ? 0 : 1;
  } catch (e) {
    if (e instanceof RunnerError) {
      console.error(`error: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

process.exitCode = await main(process.argv.slice(2));
