import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { FileTests, Problem, TestReport } from "../src/checks.ts";
import type { Config, TargetConfig } from "../src/config.ts";
import type { GitHub } from "../src/github.ts";
import { NightLog } from "../src/log.ts";
import { Night, type CheckRunner, type Tools } from "../src/night.ts";
import { scanSource, withoutSuppressions } from "../src/scanner.ts";
import { composeMorning, toMarkdown } from "../src/morning.ts";
import { newRun, RunStore, type GateReading, type RunState } from "../src/state.ts";
import type { NewIssue } from "../src/sonar.ts";
import type { TirionOutcome, TirionRequest } from "../src/tirion.ts";
import { Crew, workTheNight } from "../src/workflow.ts";
import { WorktreePool } from "../src/worktrees.ts";

const REPO = "aamithkishoretj/sample";
const START = new Date(2026, 11, 23, 4, 0, 0);
const DISABLE = "// eslint-disable-next-line no-bad\n";

const FILES: Readonly<Record<string, string>> = {
  "package-lock.json": "{}\n",
  "src/a.ts": `${DISABLE}export const a = 1;\n${DISABLE}export const a2 = 2;\n`,
  "src/c.ts": `${DISABLE}export const c = BAD;\n`,
  "src/d.ts": `${DISABLE}export const d = BAD;\n`,
};

const root = mkdtempSync(join(tmpdir(), "unsnooze-night-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function write(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

/** The fork on "GitHub": a local repository the pool clones from. */
const origin = join(root, "origin");
for (const [path, contents] of Object.entries(FILES)) write(join(origin, path), contents);
git(origin, "init", "--quiet", "--initial-branch=master");
git(origin, "config", "core.autocrlf", "false");
git(origin, "add", ".");
git(origin, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "base");

const TARGET: TargetConfig = {
  repo: REPO,
  baseBranch: "master",
  sonarProject: "sample",
  install: ["node", "-e", ""],
  lockfile: "package-lock.json",
};

/** Lint complains about BAD unless the line above disables it. A test fails while its source says BAD. */
function fakeChecks(worktree: string): CheckRunner {
  const sources = (): string[] => readdirSync(join(worktree, "src")).map((name) => `src/${name}`);
  const read = (file: string): string => readFileSync(join(worktree, file), "utf8");
  const tests = (files: readonly string[] = sources().filter((file) => file.endsWith(".test.ts"))): Promise<TestReport> => {
    const reports = new Map<string, FileTests>();
    for (const file of files) {
      const failed = read(file.replace(".test", "")).includes("BAD");
      reports.set(file, { passed: failed ? 0 : 1, failed: failed ? 1 : 0, skipped: 0, broken: failed, message: failed ? "expected 1" : "" });
    }
    return Promise.resolve({ files: reports, noisy: false });
  };
  return {
    has: (check) => check !== "types",
    lint: (files = sources()) => {
      const problems: Problem[] = [];
      for (const file of files) {
        const lines = read(file).split("\n");
        lines.forEach((line, index) => {
          if (line.includes("BAD") && !lines[index - 1]?.includes("eslint-disable")) problems.push({ file, message: `${file}:${index + 1} BAD (no-bad)` });
        });
      }
      return Promise.resolve({ problems, covered: new Set(files) });
    },
    types: () => Promise.resolve([]),
    typedFiles: () => Promise.resolve(new Set<string>()),
    tests,
    testsWithRetry: tests,
  };
}

/** Does what a good Tirion would do. */
function obedientTirion(request: TirionRequest): TirionOutcome {
  if (request.role === "triage") {
    const verdict = request.prompt.includes("File: src/c.ts") ? "fix" : "leave";
    return { kind: "ok", text: JSON.stringify({ verdict, reason: "because", files: [] }) };
  }
  if (request.prompt.startsWith("Remove exactly")) {
    const wanted = [...request.prompt.matchAll(/^\d+\. (\S+), line (\d+)/gm)].map((match) => ({ file: match[1] ?? "", line: Number(match[2]) }));
    for (const file of new Set(wanted.map((item) => item.file))) {
      const path = join(request.cwd, file);
      const source = readFileSync(path, "utf8");
      const remove = scanSource(source, file).filter((found) => wanted.some((item) => item.file === file && item.line === found.line));
      writeFileSync(path, withoutSuppressions(source, remove));
    }
    return { kind: "ok", text: "done" };
  }
  writeFileSync(join(request.cwd, "src/c.ts"), "export const c = 1;\n");
  writeFileSync(join(request.cwd, "src/c.test.ts"), 'it("c", () => {\n  expect(c).toBe(1);\n});\n');
  return { kind: "ok", text: "done" };
}

/** One night with everything outside unsnooze replaced. `process()` acts as one process of unsnooze. */
class World {
  readonly dir: string;
  readonly config: Config;
  readonly created: string[] = [];
  readonly pushed: string[] = [];
  readonly asked: string[] = [];
  readonly madeReady: number[] = [];
  gate: GateReading["status"] = "passed";
  issues: NewIssue[] = [];
  clock = START.getTime();
  tirion: (request: TirionRequest) => TirionOutcome = obedientTirion;

  constructor(name: string, stayOnDuty = false) {
    this.dir = join(root, name);
    this.config = { hours: 6, stayOnDuty, workDir: join(this.dir, "work"), runsDir: join(this.dir, "runs"), targets: [TARGET] };
    RunStore.create(this.config.runsDir, newRun([REPO], START, 6));
  }

  #tools(): Tools {
    const github: GitHub = {
      push: (_repo, _worktree, sha) => Promise.resolve(void this.pushed.push(sha)),
      find: () => Promise.resolve(this.created.length > 0 ? { number: 1, url: "https://example.invalid/pull/1" } : undefined),
      createDraft: (request) => Promise.resolve(void this.created.push(request.branch)),
      updateBody: () => Promise.resolve(),
      markReady: (_repo, number) => Promise.resolve(void this.madeReady.push(number)),
    };
    return {
      tirion: (request) => {
        this.asked.push(request.role === "triage" ? "triage" : request.prompt.startsWith("Remove") ? "remove" : "fix");
        return Promise.resolve(this.tirion(request));
      },
      github,
      sonar: {
        issues: () => Promise.resolve([]),
        newIssues: () => Promise.resolve(this.issues),
        gate: (_project, _number, commit) => Promise.resolve({ at: "", commit, status: this.gate, detail: this.gate }),
      },
      pool: (target) => new WorktreePool(this.config.workDir, target, origin),
      checks: (_target, slot) => fakeChecks(join(this.config.workDir, "targets", "aamithkishoretj__sample", slot)),
      now: () => this.clock,
      sleep: (ms) => Promise.resolve(void (this.clock += ms)),
    };
  }

  /** Runs until the end, or until `stopAt` says the process dies just before or just after this save. */
  async process(stopAt?: (step: string | null) => "before" | "after" | undefined): Promise<"done" | "killed"> {
    const store = RunStore.unfinished(this.config.runsDir);
    assert.ok(store);
    const save = store.save.bind(store);
    let killed = false;
    store.save = () => {
      const death = killed ? "before" : stopAt?.(stable(store.state.step));
      if (death !== "before") save();
      if (death === undefined) return;
      killed = true;
      throw new Error("killed");
    };
    const night = new Night(this.config, store, new NightLog(store.dir, () => undefined), this.#tools());
    const report = (): Promise<string> => {
      store.state.finishedAt = "end";
      store.save();
      return Promise.resolve("report");
    };
    try {
      if (store.state.step !== null || existsSync(join(store.dir, "omega-checkpoint.json"))) night.noteResume();
      await workTheNight(night, new Crew(night, store.dir, report));
      return "done";
    } catch (error) {
      if (!killed) throw error;
      return "killed";
    }
  }

  state(): RunState {
    const [run] = RunStore.list(this.config.runsDir);
    return RunStore.open(this.config.runsDir, run ?? "").state;
  }

  /** Commits on the local branch, oldest first. */
  commits(): string[] {
    const repo = join(this.config.workDir, "targets", "aamithkishoretj__sample", "fix");
    return git(repo, "log", "--reverse", "--format=%s", `refs/heads/unsnooze/${this.state().runId}`).trim().split("\n");
  }
}

/** Step names carry commit ids, which differ from run to run. */
function stable(step: string | null): string | null {
  return step?.replace(/\b[0-9a-f]{9}\b/g, "<commit>") ?? null;
}

function assertGoodNight(world: World, label: string): void {
  const [target] = world.state().targets;
  assert.ok(target);
  assert.deepEqual(target.alarms.map((alarm) => alarm.status), ["removed", "removed", "fixed", "left"], label);
  assert.deepEqual(target.problems, [], label);
  assert.equal(target.status, "finished", label);
  assert.equal(target.pushedSha, target.headSha, label);
  assert.equal(world.created.length, 1, `${label}: one pull request`);
  assert.deepEqual(world.commits(), ["base", "Remove 2 suppressions nothing needs any more", "Fix the problem behind eslint-disable in c.ts"], label);
}

let steps: string[] = [];

test("a night removes, fixes, leaves and opens one pull request", async () => {
  const world = new World("whole");
  const seen: string[] = [];
  assert.equal(await world.process((step) => void seen.push(step ?? "")), "done");
  steps = [...new Set(seen.filter(Boolean))];
  assertGoodNight(world, "uninterrupted");
  assert.deepEqual([...world.asked].sort(), ["fix", "remove", "triage", "triage"]);
  const state = world.state();
  assert.match(state.targets[0]?.alarms[2]?.proof ?? "", /c\.test\.ts fails on the old code/);
  assert.equal(state.targets[0]?.gate?.status, "passed");
  const log = readFileSync(join(world.config.runsDir, state.runId, "night-shift.log"), "utf8");
  assert.match(log, /Listener -> Triage: alarm 3 of 4 is ringing/);
  assert.match(log, /Fixer -> Doorman: /);
});

test("killed at any step, a night resumes there and repeats no finished step", async () => {
  assert.ok(steps.length > 10, "the first test lists the steps");
  const kills = steps.flatMap((step) => ["start", "end"].map((when) => ({ step, when })));
  const worker = async (): Promise<void> => {
    for (let kill = kills.shift(); kill !== undefined; kill = kills.shift()) {
      const { step, when } = kill;
      const label = `killed at the ${when} of "${step}"`;
      const world = new World(`kill-${kills.length}`);
      let running = false;
      const outcome = await world.process((current) => {
        // "start": the step is on disk but has done nothing. "end": all its work happened, but was not saved.
        if (current !== step) return running ? "before" : undefined;
        running = true;
        return when === "start" ? "after" : undefined;
      });
      assert.equal(outcome, "killed", label);
      const before = [...world.asked];
      assert.equal(await world.process(), "done", label);
      assertGoodNight(world, label);
      assert.equal(world.state().interruptions.length, 1, label);
      // Only the model call of the interrupted step may happen twice.
      const extra = world.asked.length - 4;
      assert.ok(extra <= (/^(?:Triage|Fixer)/.test(step) ? 1 : 0), `${label}: asked ${before.join()} then ${world.asked.join()}`);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
});

test("a usage limit is waited out and never counts as an attempt", async () => {
  const world = new World("limit");
  let limits = 0;
  world.tirion = (request) => {
    if (request.role === "triage" || limits >= 3) return obedientTirion(request);
    limits += 1;
    return limits === 2
      ? { kind: "limit", limit: "five_hour", resetAt: world.clock + 60 * 60_000, message: "5-hour limit reached" }
      : { kind: "limit", limit: "billed_past_plan", resetAt: null, message: "billed past the plan" };
  };
  assert.equal(await world.process(), "done");
  assertGoodNight(world, "limits");
  const state = world.state();
  assert.deepEqual(state.targets[0]?.alarms.map((alarm) => alarm.attempts), [0, 0, 0, 0]);
  assert.deepEqual(state.limits.map((limit) => limit.limit), ["billed_past_plan", "five_hour", "billed_past_plan"]);
  assert.ok(state.limits.every((limit) => limit.endedAt !== undefined));
  assert.ok(world.clock >= START.getTime() + 2 * 60 * 60_000, "it waited 30, 60 and 30 minutes");
});

test("without a SonarQube analysis the night ends, and the pull request stays a draft", async () => {
  const passed = new World("gate-passed");
  assert.equal(await passed.process(), "done");
  assert.deepEqual(passed.madeReady, [1]);

  for (const [status, waited] of [["not-analyzed", 0], ["unknown", 15 * 60_000]] as const) {
    const world = new World(`gate-${status}`);
    world.gate = status;
    assert.equal(await world.process(), "done");
    assertGoodNight(world, status);
    assert.deepEqual(world.madeReady, [], `${status}: still a draft`);
    assert.equal(world.clock - START.getTime(), waited, `${status}: time spent waiting`);
    const morning = composeMorning(world.state());
    assert.match(morning.sections[0]?.items[0]?.text ?? "", /^SonarQube has not analyzed this/);
    assert.doesNotMatch(toMarkdown(morning), /gate passed\./);
  }
});

test("a crew that finishes early stays on duty: new issues are fixed and failed calls retried", async () => {
  const world = new World("duty", true);
  world.issues = [
    { key: "ours", file: "src/c.ts", line: 1, message: "Say why (ts:S1)" },
    { key: "not-ours", file: "src/d.ts", line: 2, message: "Old news (ts:S2)" },
  ];
  let nonsense = 0;
  world.tirion = (request) => {
    if (request.role === "triage" && request.prompt.includes("File: src/d.ts") && nonsense < 2) {
      nonsense += 1;
      return { kind: "ok", text: "Sure! Here is my answer." };
    }
    if (request.prompt.startsWith("Fix one issue SonarQube")) {
      writeFileSync(join(request.cwd, "src/c.ts"), "// One is enough.\nexport const c = 1;\n");
      return { kind: "ok", text: "done" };
    }
    return obedientTirion(request);
  };
  assert.equal(await world.process(), "done");
  const state = world.state();
  const [target] = state.targets;
  assert.deepEqual(target?.alarms.map((alarm) => alarm.status), ["removed", "removed", "fixed", "left", "fixed"]);
  assert.equal(target?.alarms[4]?.kind, "sonar-issue");
  assert.equal(target?.alarms[3]?.reason, "because", "the failed triage was asked again");
  assert.equal(target?.pushedSha, target?.headSha);
  assert.equal(world.created.length, 1);
  assert.ok(world.clock >= START.getTime() + (5 * 60 + 40) * 60_000, "on duty until it is time to wrap up");
  assert.equal(state.duty?.length, 23, "one round every 15 minutes");
  const log = readFileSync(join(world.config.runsDir, state.runId, "night-shift.log"), "utf8");
  assert.match(log, /duty round 1 found: sample: passed, 1 new issues on changed lines, 1 failed Tirion calls to retry/);
  assert.match(log, /duty round 23 found: sample: passed, 0 new issues on changed lines, 0 failed/);
});

test("a sloppy batch is split after two mismatches, and bad fixes stop after two attempts", async () => {
  const world = new World("sloppy");
  world.tirion = (request) => {
    const outcome = obedientTirion(request);
    if (request.role === "fixer" && request.prompt.startsWith("Remove exactly these 2")) {
      writeFileSync(join(request.cwd, "src/a.ts"), "export const a = 1;\n\nexport const a2 = 2;\n");
    }
    if (request.prompt.startsWith("Fix")) rmSync(join(request.cwd, "src/c.test.ts"));
    return outcome;
  };
  assert.equal(await world.process(), "done");
  const [target] = world.state().targets;
  assert.deepEqual(target?.alarms.map((alarm) => alarm.status), ["removed", "removed", "left", "left"]);
  assert.equal(target?.alarms[2]?.attempts, 2);
  assert.match(target?.alarms[2]?.reason ?? "", /without adding a test/);
  assert.equal(target?.rejections.length, 4);
  assert.equal(world.asked.filter((what) => what === "remove").length, 4);
});
