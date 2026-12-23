import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { RunOptions, RunResult } from "../src/process.ts";
import { interpretTirion, runTirion, tirionArgs } from "../src/tirion.ts";

interface Fixture {
  readonly code: number;
  readonly result: object;
}
const fixtures = JSON.parse(readFileSync(new URL("./fixtures/tirion-results.json", import.meta.url), "utf8")) as Record<string, Fixture>;
const NOW = Date.UTC(2026, 11, 23);

function finished(overrides: Partial<RunResult>): RunResult {
  return { code: 1, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...overrides };
}

function fixture(name: string): RunResult {
  const found = fixtures[name];
  assert.ok(found, name);
  return finished({ code: found.code, stdout: JSON.stringify(found.result) });
}

test("successful triage and fixer runs return their answer, even one that mentions limits", () => {
  const triage = interpretTirion(fixture("triage_success"), NOW);
  assert.equal(triage.kind, "ok");
  assert.match(triage.kind === "ok" ? triage.text : "", /weekly limit reached/);
  assert.deepEqual(interpretTirion(fixture("fixer_success"), NOW), { kind: "ok", text: "Removed the comment." });
});

test("an unrecognised provider failure is unavailable, not a failed fix", () => {
  const outcome = interpretTirion(fixture("schema_unsupported"), NOW);
  assert.equal(outcome.kind, "unavailable");
  assert.match(outcome.kind === "unavailable" ? outcome.message : "", /not supported/);
});

test("a refused permission is a failed attempt", () => {
  const outcome = interpretTirion(fixture("fixer_asked_for_shell"), NOW);
  assert.equal(outcome.kind === "failed" && outcome.reason, "permission_fail");
});

test("any cost the plan did not cover is a limit, even on a successful run", () => {
  const outcome = interpretTirion(fixture("billed_past_plan"), NOW);
  assert.equal(outcome.kind === "limit" && outcome.limit, "billed_past_plan");
});

test("documented limit messages are recognised, with their reset when one is given", () => {
  const hour = 3_600_000;
  const cases = [
    ["5-hour limit reached · resets in 2h 30m", "five_hour", NOW + 2.5 * hour],
    ["Weekly limit reached · resets in 3 days 4 hours", "weekly", NOW + 76 * hour],
    ["Fable's weekly limit reached", "weekly", null],
    ["quota exhausted; resets in 45m (04:10)", "unknown", NOW + 0.75 * hour],
    ["Your Claude plan's limit is reached · try again once it resets", "unknown", null],
    ["Your Claude plan's extra usage limit is reached · resets in 1h", "extra_usage", NOW + hour],
  ] as const;
  for (const [message, limit, resetAt] of cases) {
    const inError = finished({ stdout: JSON.stringify({ exit_classification: "failure", error: { message } }) });
    const inStderr = finished({ stderr: `error: ${message}\n` });
    for (const run of [inError, inStderr]) {
      const outcome = interpretTirion(run, NOW);
      assert.ok(outcome.kind === "limit", message);
      assert.equal(outcome.limit, limit, message);
      assert.equal(outcome.resetAt, resetAt, message);
    }
  }
});

test("a time limit is a failed attempt; a lost connection or missing command is not", () => {
  assert.equal(interpretTirion(finished({ code: null, timedOut: true }), NOW).kind, "failed");
  const cancelled = JSON.stringify({ exit_classification: "cancelled" });
  assert.equal(interpretTirion(finished({ code: 143, stdout: cancelled }), NOW).kind, "failed");
  assert.equal(interpretTirion(finished({ code: 130, stdout: cancelled }), NOW).kind, "unavailable");
  const lost = JSON.stringify({ exit_classification: "connection_lost" });
  assert.equal(interpretTirion(finished({ code: 75, stdout: lost }), NOW).kind, "unavailable");
  assert.equal(interpretTirion(finished({ code: null, startError: "ENOENT" }), NOW).kind, "unavailable");
});

test("exit code 0 without a success classification is not trusted", () => {
  assert.equal(interpretTirion(finished({ code: 0, stdout: "not json" }), NOW).kind, "unavailable");
});

test("the fixer has no shell, triage only asks, and neither uses --output-schema", () => {
  const fixer = tirionArgs({ role: "fixer", timeoutMs: 90_000, effort: "low" });
  const triage = tirionArgs({ role: "triage", timeoutMs: 60_000 });
  assert.equal(fixer[fixer.indexOf("--deny-tool") + 1], "shell");
  assert.equal(fixer[fixer.indexOf("--reasoning-effort") + 1], "low");
  assert.equal(fixer[fixer.indexOf("--timeout") + 1], "90");
  assert.equal(triage[triage.indexOf("--mode") + 1], "ask");
  assert.equal(triage.includes("--reasoning-effort"), false);
  for (const args of [fixer, triage]) {
    assert.equal(args[args.indexOf("--prompt-permission-mode") + 1], "fail-on-ask");
    assert.ok(args.includes("--allow-network=deny"));
    assert.equal(args.includes("--output-schema"), false);
  }
});

test("the prompt goes in on stdin, with the spend cap set", async () => {
  let seen: { argv: readonly string[]; options: RunOptions } | undefined;
  const outcome = await runTirion({ role: "fixer", prompt: "do it", cwd: "w", timeoutMs: 1_000 }, (argv, options) => {
    seen = { argv, options };
    return Promise.resolve(fixture("fixer_success"));
  });
  assert.equal(outcome.kind, "ok");
  assert.equal(seen?.argv[0], "tirion");
  assert.equal(seen?.argv.includes("do it"), false);
  assert.equal(seen?.options.input, "do it");
  assert.equal(seen?.options.env?.TIRION_SESSION_COST_CAP_USD, "0.01");
});
