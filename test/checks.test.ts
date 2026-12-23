import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { CheckError, Checks } from "../src/checks.ts";
import { parseConfig, type TargetConfig } from "../src/config.ts";
import type { RunResult } from "../src/process.ts";
import { createSampleOrigin, sampleConfig } from "../src/sample.ts";
import { scanSource, withoutSuppressions } from "../src/scanner.ts";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "unsnooze-checks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

function sampleTarget(dir: string): TargetConfig {
  const base = { targets: [{ repo: "aamithkishoretj/x", baseBranch: "m", sonarProject: "p", install: ["node"], lockfile: "l" }] };
  const [target] = sampleConfig(parseConfig(JSON.stringify(base), dir)).targets;
  assert.ok(target);
  return target;
}

function wake(path: string): void {
  const source = readFileSync(path, "utf8");
  writeFileSync(path, withoutSuppressions(source, scanSource(source, path)));
}

test("real ESLint and node:test results are read correctly on the sample repo", async (t) => {
  const dir = tempDir(t);
  const worktree = await createSampleOrigin(dir);
  const checks = new Checks(sampleTarget(dir), worktree, join(dir, "scratch"));

  const clean = await checks.lint();
  assert.deepEqual(clean.problems, []);
  assert.ok(clean.covered.has("src/grade.js"));
  wake(join(worktree, "src/greet.js"));
  assert.deepEqual((await checks.lint(["src/greet.js"])).problems, []);
  wake(join(worktree, "src/grade.js"));
  const ringing = await checks.lint(["src/grade.js"]);
  assert.equal(ringing.problems.length, 1);
  assert.match(ringing.problems[0]?.message ?? "", /src\/grade\.js:7 .*no-duplicate-case/);
  assert.equal((await checks.lint()).problems.length, 1, "the cache notices the change");

  const file = "test/greet.test.js";
  const asleep = (await checks.tests([file])).files.get(file);
  assert.deepEqual([asleep?.passed, asleep?.skipped, asleep?.broken], [1, 1, false]);
  wake(join(worktree, file));
  assert.equal((await checks.tests([file])).files.get(file)?.passed, 2);

  writeFileSync(join(worktree, "src/greet.js"), 'export const greet = () => "no";\n');
  const broken = await checks.tests();
  assert.equal(broken.files.get(file)?.broken, true);
  assert.equal(broken.files.get("test/grade.test.js")?.broken, false);
  assert.ok(((await checks.tests([file])).files.get(file)?.failed ?? 0) > 0);
});

test("checks find the target's own Node.js first on PATH", async (t) => {
  const dir = tempDir(t);
  const oldPath = process.env.PATH ?? "";
  t.after(() => (process.env.PATH = oldPath));
  process.env.PATH = join(dir, "system-node") + delimiter + oldPath;
  // Plays a type checker that reports the first PATH folder as its error.
  writeFileSync(join(dir, "tsc.cjs"), 'console.log("a.ts(1,1): error TS1: " + process.env.PATH.split(require("node:path").delimiter)[0]);\n');
  const target = { ...sampleTarget(dir), types: { command: ["node", "tsc.cjs"] } };
  const first = async (config: TargetConfig): Promise<string> => (await new Checks(config, dir, join(dir, "scratch")).types())[0]?.message ?? "";
  assert.equal(await first({ ...target, node: process.execPath }), `a.ts:1 error TS1: ${dirname(process.execPath)}`);
  assert.match(await first(target), /system-node$/);
});

function faked(t: TestContext, target: Partial<TargetConfig>, stdout: string, code: number): Checks {
  const dir = tempDir(t);
  const result: RunResult = { code, stdout, stderr: "", timedOut: false, durationMs: 1 };
  return new Checks({ ...sampleTarget(dir), ...target }, dir, join(dir, "scratch"), () => Promise.resolve(result));
}

test("type errors are listed, and a crash is not mistaken for a verdict", async (t) => {
  const types = { types: { command: ["node", "tsc"] } };
  const errors = "src/a.ts(3,7): error TS2322: Type 'string' is not assignable.\r\nsrc/b.ts(1,1): error TS1005: ';' expected.\r\n";
  assert.deepEqual((await faked(t, types, errors, 2).types()).map((problem) => problem.message), [
    "src/a.ts:3 error TS2322: Type 'string' is not assignable.",
    "src/b.ts:1 error TS1005: ';' expected.",
  ]);
  await assert.rejects(faked(t, types, "heap out of memory", 134).types(), CheckError);
  await assert.rejects(faked(t, {}, "Oops", 2).lint(), CheckError);
  await assert.rejects(faked(t, {}, "", 1).tests(["a.js"]), CheckError);
});
