import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brokenFiles, CHECK_FOR, CheckError, type CheckName, type Checks, type FileTests } from "./checks.ts";
import type { Config, TargetConfig } from "./config.ts";
import { isProtectedFile, isTestFile, judgeFix, judgeRemovals, restorableLines, withRestored, type FixReading } from "./doorman.ts";
import { changedLines, changesIn, git, headOf, type FileChange } from "./git.ts";
import type { GitHub } from "./github.ts";
import type { NightLog, Role } from "./log.ts";
import { excerpt, fixPrompt, parseTriage, removalPrompt, restorePrompt, triagePrompt, type RemovalItem } from "./prompts.ts";
import { followUpBody, pullRequestBody, TESTS_ONLY, TYPES_ONLY } from "./report.ts";
import { SCANNED_EXTENSIONS, scanSource, withoutSuppressions, type Suppression } from "./scanner.ts";
import { DUPLICATION, type NewIssue, type Sonar } from "./sonar.ts";
import type { Alarm, Candidate, CommitIntent, RestorableLine, RunState, RunStore, TargetState } from "./state.ts";
import type { TirionOutcome, TirionRequest } from "./tirion.ts";
import type { Slot, WorktreePool } from "./worktrees.ts";

export type CheckRunner = Pick<Checks, "has" | "lint" | "types" | "typedFiles" | "tests" | "testsWithRetry">;

/** Everything outside unsnooze's own logic, so tests can replace it. */
export interface Tools {
  tirion(request: TirionRequest): Promise<TirionOutcome>;
  readonly github: GitHub;
  readonly sonar: Sonar;
  pool(target: TargetConfig): WorktreePool;
  checks(target: TargetConfig, slot: Slot): CheckRunner;
  now(): number;
  sleep(ms: number): Promise<void>;
}

const MINUTE = 60_000;
const BATCH_SIZE = 10;
const MAX_ATTEMPTS = 2;
const MAX_OUTAGES = 3;
const LIMIT_RETRY_MS = 30 * MINUTE;
const OUTAGE_RETRY_MS = 10 * MINUTE;
const DUTY_EVERY_MS = 15 * MINUTE;
const MAX_RETRIES = 3;
const MAX_FOLLOW_UPS = 3;
const OUTCOMES = { removal: "removed", fix: "fixed", restore: "left" } as const;
const COULD_NOT_START = "could not start on this repo";
const COULD_NOT_PUBLISH = "could not publish";
const GATE_WAIT_MS = 15 * MINUTE;
const GATE_POLL_MS = MINUTE;

const FINAL = new Set(["removed", "fixed", "left"]);

export function openAlarms(target: TargetState): Alarm[] {
  return target.alarms.filter((alarm) => !FINAL.has(alarm.status));
}

/** Finds an alarm's suppression in the current text of its file, after earlier removals moved it. */
export function locate(target: TargetState, alarm: Alarm, source: string): Suppression | undefined {
  const present = target.alarms.filter((other) => other.kind !== "sonar-issue" && other.file === alarm.file && other.status !== "removed" && other.status !== "fixed");
  const found = scanSource(source, alarm.file);
  const suppression = found[present.indexOf(alarm)];
  const same = found.length === present.length && suppression?.kind === alarm.kind && suppression.text === alarm.text;
  return same ? suppression : undefined;
}

/** The line an alarm is on now. A SonarQube issue has no suppression to look for. */
function lineNow(target: TargetState, alarm: Alarm, source: string): number | undefined {
  return alarm.kind === "sonar-issue" ? alarm.line : locate(target, alarm, source)?.line;
}

function firstLines(messages: readonly string[], limit = 12): string {
  const more = messages.length > limit ? [`... and ${messages.length - limit} more`] : [];
  return [...messages.slice(0, limit), ...more].join("\n").slice(0, 4_000);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One night's work. Each public method is one role's turn, safe to run again after a crash. */
export class Night {
  readonly #config: Config;
  readonly #store: RunStore;
  readonly #log: NightLog;
  readonly #tools: Tools;
  /** Test counts with the skip still in place, per commit and file. */
  readonly #before = new Map<string, FileTests | undefined>();

  constructor(config: Config, store: RunStore, log: NightLog, tools: Tools) {
    this.#config = config;
    this.#store = store;
    this.#log = log;
    this.#tools = tools;
  }

  get state(): RunState {
    return this.#store.state;
  }

  /** Records a crash or kill that happened before this process started. */
  noteResume(): void {
    const { state } = this;
    const step = state.step ?? "between steps";
    state.interruptions.push({ at: state.savedAt, step, resumedAt: new Date(this.#tools.now()).toISOString() });
    this.#log.say("Night shift", `resuming run ${state.runId}; it stopped at: ${step}`);
    this.#store.save();
  }

  /** What to do next: another round, a look around, a wait, or the end of the night. */
  next(): "round" | "duty" | "wait" | "wrap-up" {
    if (this.#outOfTime()) return "wrap-up";
    if (this.state.targets.some((target) => this.#hasWork(target))) return "round";
    if (this.state.targets.some((target) => this.#awaitsFollowUp(target))) return "duty";
    if (this.#config.stayOnDuty) return this.#tools.now() >= this.#nextDuty() ? "duty" : "wait";
    return this.#modelRetry() < this.#workUntil() ? "wait" : "wrap-up";
  }

  /** True for a pull request whose latest commit still needs SonarQube's answer in a follow-up run. */
  #awaitsFollowUp(target: TargetState): boolean {
    return this.state.followUp === true && target.baselineDone && target.status === "finished" && target.followedUp !== true;
  }

  /** When parked alarms may try Tirion again, or never when none is parked. */
  #modelRetry(): number {
    const parked = this.state.targets.some((target) => target.status !== "finished");
    return parked && this.state.modelRetryAt !== undefined ? Date.parse(this.state.modelRetryAt) : Infinity;
  }

  #nextDuty(): number {
    const last = this.state.duty?.at(-1);
    return last === undefined ? this.#tools.now() : Date.parse(last.at) + DUTY_EVERY_MS;
  }

  async wait(): Promise<void> {
    const duty = this.#config.stayOnDuty ? this.#nextDuty() : Infinity;
    const retry = this.#modelRetry();
    const until = Math.min(duty, retry, this.#workUntil());
    const what = until === retry ? "to try Tirion again" : until === duty ? "for the next duty round" : "to wrap up";
    await this.#step("Night shift", `waiting until ${new Date(until).toLocaleTimeString()} ${what}`, async () => {
      while (this.#tools.now() < until) await this.#tools.sleep(Math.min(until - this.#tools.now(), MINUTE));
    });
  }

  // Duty: every alarm has its answer, or waits for a limit, and the night is not over

  async watch(): Promise<string> {
    const at = new Date(this.#tools.now()).toISOString();
    const round = (this.state.duty?.length ?? 0) + 1;
    const found: string[] = [];
    const kind = this.state.followUp === true ? "follow-up" : "duty";
    await this.#step("Night shift", `${kind} round ${round}: reading SonarQube and looking for work to retry`, async () => {
      for (const target of this.state.targets) {
        if (this.state.followUp !== true) found.push(await this.#watch(target));
        else if (this.#awaitsFollowUp(target)) found.push(await this.#followUp(target));
      }
      this.state.duty = [...(this.state.duty ?? []), { at, found: found.join("; ") }];
    });
    const summary = `${kind} round ${round} found: ${found.join("; ")}`;
    this.#log.say("Night shift", summary);
    return summary;
  }

  async #watch(target: TargetState): Promise<string> {
    const name = target.repo.split("/")[1] ?? target.repo;
    if (!target.baselineDone) {
      if (target.status !== "finished") return `${name}: not started yet`;
      if ((target.startRetries ?? 0) >= MAX_RETRIES) return `${name}: could not start, and will not be tried again`;
      target.startRetries = (target.startRetries ?? 0) + 1;
      target.status = "waiting";
      return `${name}: could not start before, trying again`;
    }
    await this.#publish(target);
    const again = this.#retryFailed(target);
    const sonar = await this.#newIssues(target);
    if (again > 0 || sonar.added > 0) target.status = "working";
    return `${name}: ${sonar.text}, ${again} failed Tirion calls to retry`;
  }

  /** Waits for SonarQube's answer on the pushed commit, then queues what it found, for a few rounds at most. */
  async #followUp(target: TargetState): Promise<string> {
    const name = target.repo.split("/")[1] ?? target.repo;
    await this.#publish(target);
    const until = Math.min(this.#tools.now() + GATE_WAIT_MS, this.#workUntil());
    while ((await this.#readGate(target)) && this.#tools.now() < until) await this.#tools.sleep(GATE_POLL_MS);
    const rounds = target.rounds ?? 0;
    if (target.gate?.status !== "failed" || target.pushedSha !== target.headSha || rounds >= MAX_FOLLOW_UPS) {
      target.followedUp = true;
      return `${name}: ${target.gate?.detail ?? "no gate"}, after ${rounds} rounds of fixes`;
    }
    const again = this.#retryFailed(target);
    const sonar = await this.#newIssues(target);
    if (again + sonar.added === 0) {
      target.followedUp = true;
      return `${name}: ${sonar.text}, nothing left to try`;
    }
    target.rounds = rounds + 1;
    target.status = "working";
    return `${name}: ${sonar.text}, ${again} failed Tirion calls to retry, round ${target.rounds} of ${MAX_FOLLOW_UPS}`;
  }

  /** Reopens alarms that were left only because Tirion failed, and returns how many. */
  #retryFailed(target: TargetState): number {
    const again = target.alarms.filter((alarm) => alarm.status === "left" && alarm.retryAs !== undefined && (alarm.retries ?? 0) < MAX_RETRIES);
    for (const alarm of again) {
      alarm.status = alarm.retryAs ?? "ringing";
      alarm.retries = (alarm.retries ?? 0) + 1;
      alarm.attempts = Math.min(alarm.attempts, MAX_ATTEMPTS - 1);
      alarm.outages = 0;
      delete alarm.retryAs;
      delete alarm.reason;
    }
    return again.length;
  }

  /** Turns SonarQube's open issues on lines the crew changed into alarms, each one once. */
  async #newIssues(target: TargetState): Promise<{ text: string; added: number }> {
    const { pullRequest, pushedSha, baseSha } = target;
    if (pullRequest === undefined || pushedSha === undefined || baseSha === undefined) return { text: "no pull request", added: 0 };
    const config = this.#configOf(target);
    try {
      const gate = await this.#tools.sonar.gate(config.sonarProject, pullRequest.number, pushedSha);
      target.gate = gate;
      // Line numbers only mean something for the commit SonarQube really read.
      if (gate.status === "unknown" || gate.status === "not-analyzed" || pushedSha !== target.headSha) return { text: gate.detail, added: 0 };
      const changed = await changedLines(this.#tools.pool(config).path("fix"), baseSha, pushedSha);
      const issues: (NewIssue & { lines?: number[] })[] = await this.#tools.sonar.newIssues(config.sonarProject, pullRequest.number);
      const repeated = gate.failing?.includes(DUPLICATION) ? await this.#tools.sonar.repeatedCode(config.sonarProject, pullRequest.number) : [];
      const repeats = repeated.flatMap(({ file, lines: all }) => {
        const lines = all.filter((line) => changed.get(file)?.has(line));
        const message = `${lines.length} new lines repeat other code, on lines ${lines.join(", ")} (${DUPLICATION})`;
        return lines.slice(0, 1).map((line) => ({ key: `repeated code in ${file}`, file, line, lines, message }));
      });
      const ours = [...issues, ...repeats].filter(
        (issue) => changed.get(issue.file)?.has(issue.line) && !target.alarms.some((alarm) => alarm.issueKey === issue.key),
      );
      const restores: RestorableLine[][] = [];
      for (const { file, line, lines } of ours) restores.push(await this.#restorable(target, file, changed.get(file), lines ?? [line]));
      for (const [index, { key, file, line, message }] of ours.entries()) {
        const n = target.alarms.length + 1;
        const restore = restores[index] ?? [];
        target.alarms.push({
          n,
          kind: "sonar-issue",
          issueKey: key,
          file,
          line,
          text: message,
          status: "ringing",
          complaint: `SonarQube: ${message}`,
          attempts: 0,
          ...(restore.length === 0 ? {} : { restore }),
        });
        this.#log.handoff("Night shift", "Triage", `alarm ${n} is new: SonarQube says "${message}" at ${file}:${line}`);
      }
      return { text: `${gate.detail}, ${ours.length} new issues on changed lines`, added: ours.length };
    } catch (error) {
      return { text: `SonarQube could not be read (${messageOf(error)})`, added: 0 };
    }
  }

  /** Which of these lines the crew changed only by switching a suppression off. */
  async #restorable(target: TargetState, file: string, changed: ReadonlyMap<number, number> | undefined, lines: readonly number[]): Promise<RestorableLine[]> {
    const pairs = new Map(lines.map((line) => [line, changed?.get(line) ?? 0] as const).filter(([, old]) => old > 0));
    if (pairs.size === 0) return [];
    const cwd = this.#tools.pool(this.#configOf(target)).path("fix");
    const before = await git(cwd, ["show", `${target.baseSha ?? ""}:${file}`]);
    return restorableLines(before, await this.#sourceAt(target, file), file, pairs);
  }

  // Clerk

  async clerk(): Promise<string> {
    const picked = this.state.targets.find((target) => this.#hasWork(target));
    if (picked === undefined) delete this.state.currentRepo;
    else this.state.currentRepo = picked.repo;
    this.#store.save();
    if (picked === undefined) return "nothing to do";
    if (picked.baselineDone) return `${picked.repo}: ${openAlarms(picked).length} alarms open`;
    picked.status = "working";
    try {
      await this.#prepare(picked);
    } catch (error) {
      // One broken target must not cost the others their night.
      this.#solved(picked, COULD_NOT_START);
      this.#problem(picked, `${COULD_NOT_START}: ${messageOf(error)}`);
      this.state.step = null;
      picked.status = "finished";
      this.#store.save();
      return `${picked.repo}: could not start`;
    }
    if (this.state.followUp === true) return `${picked.repo}: back at ${picked.pullRequest?.url ?? ""}`;
    const pending = picked.alarms.filter((alarm) => alarm.status === "pending").length;
    const summary = `${picked.repo}: ${picked.alarms.length} alarms numbered, ${pending} to try`;
    this.#log.handoff("Clerk", "Listener", summary);
    return summary;
  }

  /** Takes up the crew's newest open pull request where it stands. Its alarms will come from SonarQube. */
  async #takeUp(target: TargetState, pool: WorktreePool): Promise<void> {
    const found = await this.#tools.github.newestOpen(target.repo);
    if (found === undefined) throw new Error("the crew has no open pull request here");
    await pool.fetchBase();
    for (const sha of [found.base, found.head]) await pool.fetchCommit(sha);
    target.branch = found.branch;
    target.baseSha = found.base;
    target.headSha = found.head;
    target.pushedSha = found.head;
    target.body = found.body;
    target.scanned = true;
    target.pullRequest = { number: found.number, url: found.url };
    this.#log.say("Clerk", `going back to ${found.url} at ${found.head.slice(0, 9)}`);
  }

  async #prepare(target: TargetState): Promise<void> {
    const config = this.#configOf(target);
    const pool = this.#tools.pool(config);
    await this.#step("Clerk", `getting ${target.repo} ready`, async () => {
      if (this.state.followUp === true && target.pullRequest === undefined) await this.#takeUp(target, pool);
      target.baseSha ??= await pool.fetchBase();
      target.headSha ??= target.baseSha;
      await pool.prepare(target.headSha, (message) => this.#log.say("Clerk", message));
    });
    if (!target.scanned) {
      await this.#step("Clerk", `scanning ${target.repo} at ${this.#head(target).slice(0, 9)}`, async () => {
        target.alarms = await this.#scan(pool.path("trial"));
        target.scanned = true;
      });
    }
    for (const check of ["lint", "types", "tests"] as const) {
      if (target.baseline.includes(check)) continue;
      await this.#step("Listener", `baseline ${check} on untouched ${target.repo}`, () => this.#baseline(target, config, check));
    }
    if (this.#config.maxAlarms !== undefined) this.#keepOnly(target, this.#config.maxAlarms);
    target.baselineDone = true;
    this.#solved(target, COULD_NOT_START);
    this.#store.save();
  }

  async #scan(worktree: string): Promise<Alarm[]> {
    const files = (await git(worktree, ["ls-files", "-z"])).split("\0");
    const alarms: Alarm[] = [];
    for (const file of files) {
      if (!SCANNED_EXTENSIONS.some((extension) => file.endsWith(extension)) || !existsSync(join(worktree, file))) continue;
      for (const { kind, line, text, leave } of scanSource(readFileSync(join(worktree, file), "utf8"), file)) {
        alarms.push({
          n: alarms.length + 1,
          kind,
          file,
          line,
          text,
          status: leave === undefined ? "pending" : "left",
          attempts: 0,
          ...(leave === undefined ? {} : { reason: leave }),
        });
      }
    }
    return alarms;
  }

  async #baseline(target: TargetState, config: TargetConfig, check: CheckName): Promise<void> {
    const checks = this.#tools.checks(config, "fix");
    const affected = target.alarms.filter((alarm) => alarm.status === "pending" && CHECK_FOR[alarm.kind] === check);
    const leave = (reason: string, which: (alarm: Alarm) => boolean = () => true): void => {
      for (const alarm of affected) if (alarm.status === "pending" && which(alarm)) this.#leave(alarm, reason);
    };
    if (check === "lint") {
      for (const alarm of target.alarms) {
        if (alarm.kind === "nosonar" && alarm.status === "pending") this.#leave(alarm, "only SonarQube can hear a NOSONAR, and that is not built yet");
      }
    }
    if (!checks.has(check)) {
      leave(`this repo has no ${check} check that could hear it`);
    } else {
      try {
        if (check === "tests") {
          const report = await checks.testsWithRetry();
          target.knownFailures = brokenFiles(report);
          target.noisyTests = report.noisy;
          leave("its test file already fails on untouched code here", (alarm) => target.knownFailures.includes(alarm.file));
          leave("the repo's test run does not include this file", (alarm) => !report.files.has(alarm.file));
          if (target.knownFailures.length > 0) {
            this.#log.say("Listener", `${target.knownFailures.length} test files already fail on untouched code: ${target.knownFailures.join(", ")}`);
          }
        } else {
          const covered = check === "lint" ? await checks.lint() : { problems: await checks.types(), covered: await checks.typedFiles() };
          if (covered.problems.length > 0) throw new CheckError(firstLines(covered.problems.map((problem) => problem.message), 3));
          leave(`the repo's ${check} check does not cover this file`, (alarm) => !covered.covered.has(alarm.file));
        }
      } catch (error) {
        if (!(error instanceof CheckError)) throw error;
        target.brokenChecks[check] = error.message;
        leave(`the repo's ${check} check already fails on untouched code`);
        this.#problem(target, `the ${check} check fails on untouched code, so it judged nothing tonight: ${error.message}`);
      }
    }
    target.baseline.push(check);
  }

  /** For rehearsals: keeps a few alarms of each kind and leaves the rest. */
  #keepOnly(target: TargetState, limit: number): void {
    const byKind = new Map<string, Alarm[]>();
    for (const alarm of target.alarms) {
      if (alarm.status === "pending") byKind.set(alarm.kind, [...(byKind.get(alarm.kind) ?? []), alarm]);
    }
    const keep = new Set<Alarm>();
    const queues = [...byKind.values()];
    while (keep.size < limit && queues.some((queue) => queue.length > 0)) {
      for (const queue of queues) {
        const next = queue.shift();
        if (next !== undefined && keep.size < limit) keep.add(next);
      }
    }
    for (const alarm of target.alarms) {
      if (alarm.status === "pending" && !keep.has(alarm)) this.#leave(alarm, `not tried: this run was limited to ${limit} alarms`);
    }
  }

  // Listener

  async listener(): Promise<string> {
    const target = this.#current();
    if (target === undefined) return "nothing to do";
    let tried = 0;
    while (tried < BATCH_SIZE && !this.#outOfTime()) {
      const alarm = target.alarms.find((candidate) => candidate.status === "pending");
      if (alarm === undefined) break;
      await this.#step("Listener", `trying ${this.#name(target, alarm)}: ${alarm.kind} at ${alarm.file}:${alarm.line}`, () => this.#trial(target, alarm));
      if (alarm.status === "ringing") this.#log.handoff("Listener", "Triage", `${this.#name(target, alarm)} is ringing`);
      else if (alarm.status === "quiet") this.#log.handoff("Listener", "Fixer", `${this.#name(target, alarm)} is silent and can be removed`);
      else this.#log.say("Listener", `${this.#name(target, alarm)} is left alone: ${alarm.reason ?? ""}`);
      tried += 1;
    }
    return `tried ${tried} alarms`;
  }

  async #trial(target: TargetState, alarm: Alarm): Promise<void> {
    const config = this.#configOf(target);
    const pool = this.#tools.pool(config);
    const checks = this.#tools.checks(config, "trial");
    const worktree = pool.path("trial");
    await pool.reset("trial", this.#head(target));
    const path = join(worktree, alarm.file);
    const source = readFileSync(path, "utf8");
    const suppression = locate(target, alarm, source);
    if (suppression === undefined) return this.#leave(alarm, "it could no longer be found after earlier changes");

    const check = CHECK_FOR[alarm.kind];
    try {
      const before = check === "tests" ? await this.#testsBefore(target, checks, alarm.file) : undefined;
      writeFileSync(path, withoutSuppressions(source, [suppression]));
      let complaints: string[] = [];
      if (check === "lint") {
        complaints = (await checks.lint([alarm.file])).problems.map((problem) => problem.message);
      } else if (check === "types") {
        complaints = (await checks.types()).map((problem) => problem.message);
      } else {
        const after = (await checks.tests([alarm.file])).files.get(alarm.file);
        if (after === undefined || before === undefined) return this.#leave(alarm, "its test file did not run");
        if (after.broken) complaints = [after.message];
        else if (after.passed <= before.passed) return this.#leave(alarm, "the test still does not run, because something around it is skipped too");
      }
      if (complaints.length === 0) {
        alarm.status = "quiet";
      } else {
        alarm.status = "ringing";
        alarm.complaint = firstLines(complaints);
      }
    } catch (error) {
      if (!(error instanceof CheckError)) throw error;
      this.#leave(alarm, `the check could not run without it: ${error.message}`);
    }
  }

  async #testsBefore(target: TargetState, checks: CheckRunner, file: string): Promise<FileTests | undefined> {
    const key = `${target.repo} ${this.#head(target)} ${file}`;
    if (!this.#before.has(key)) this.#before.set(key, (await checks.tests([file])).files.get(file));
    return this.#before.get(key);
  }

  // Triage

  async triage(): Promise<string> {
    const target = this.#current();
    let decided = 0;
    while (target !== undefined && this.#modelReady() && !this.#outOfTime()) {
      const alarm = target.alarms.find((candidate) => candidate.status === "ringing");
      if (alarm === undefined) break;
      await this.#step("Triage", `reading ${this.#name(target, alarm)}`, () => this.#decide(target, alarm));
      if (alarm.status === "to-fix") this.#log.handoff("Triage", "Fixer", `${this.#name(target, alarm)} should be ${alarm.putBack === true ? "put back to sleep" : "fixed"}: ${alarm.reason ?? ""}`);
      if (alarm.status === "left") this.#log.say("Triage", `${this.#name(target, alarm)} stays snoozed: ${alarm.reason ?? ""}`);
      if (alarm.status !== "ringing") decided += 1;
    }
    return `decided ${decided} alarms`;
  }

  async #decide(target: TargetState, alarm: Alarm): Promise<void> {
    const config = this.#configOf(target);
    const pool = this.#tools.pool(config);
    const head = this.#head(target);
    await pool.reset("trial", head);
    const source = readFileSync(join(pool.path("trial"), alarm.file), "utf8");
    const line = lineNow(target, alarm, source);
    if (line === undefined) return this.#leave(alarm, "it could no longer be found after earlier changes");
    let issues: string[] | undefined;
    try {
      issues = await this.#tools.sonar.issues(config.sonarProject, alarm.file);
    } catch (error) {
      this.#log.say("Triage", `could not read SonarQube issues, going on without them: ${messageOf(error)}`);
    }
    const prompt = triagePrompt(alarm, line, excerpt(source, line), issues);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const outcome = await this.#ask(target, [alarm], { role: "triage", prompt, cwd: pool.path("trial"), timeoutMs: 5 * MINUTE });
      if (outcome === undefined) return;
      const answer = outcome.kind === "ok" ? parseTriage(outcome.text) : undefined;
      if (answer === undefined || (answer.verdict === "restore" && alarm.restore === undefined)) {
        this.#log.say("Triage", `answer ${attempt} for ${this.#name(target, alarm)} was not usable`);
        continue;
      }
      alarm.reason = answer.reason;
      alarm.status = answer.verdict === "leave" ? "left" : "to-fix";
      alarm.putBack = answer.verdict === "restore";
      if (answer.verdict === "fix") {
        alarm.files = answer.files
          .map((file) => file.replaceAll("\\", "/").replace(/^\.\//, ""))
          .filter((file) => !file.includes("..") && !isProtectedFile(file) && existsSync(join(pool.path("trial"), file)));
      }
      return;
    }
    this.#leave(alarm, "triage gave no usable answer twice", "ringing");
  }

  // Fixer

  async fixer(): Promise<string> {
    const target = this.#current();
    if (target === undefined || target.candidate !== undefined || !this.#modelReady() || this.#outOfTime()) return "nothing to do";
    const quiet = target.alarms.filter((alarm) => alarm.status === "quiet");
    const pending = target.alarms.some((alarm) => alarm.status === "pending");
    const single = quiet.find((alarm) => target.singleRemovals.includes(alarm.n));
    if (single !== undefined) return this.#remove(target, [single]);
    if (quiet.length >= BATCH_SIZE || (quiet.length > 0 && !pending)) return this.#remove(target, quiet.slice(0, BATCH_SIZE));
    const next = target.alarms.find((alarm) => alarm.status === "to-fix");
    if (next !== undefined) return this.#fix(target, next);
    return "nothing to do";
  }

  async #remove(target: TargetState, alarms: Alarm[]): Promise<string> {
    const label = `removing ${alarms.length} silent alarm${alarms.length === 1 ? "" : "s"} (${alarms.map((alarm) => alarm.n).join(", ")})`;
    await this.#step("Fixer", label, async () => {
      const items: RemovalItem[] = [];
      for (const alarm of alarms) {
        const suppression = locate(target, alarm, await this.#sourceAt(target, alarm.file));
        if (suppression === undefined) this.#leave(alarm, "it could no longer be found after earlier changes");
        else items.push({ file: alarm.file, line: suppression.line, kind: alarm.kind, text: suppression.text });
      }
      const found = alarms.filter((alarm) => alarm.status === "quiet");
      if (found.length === 0) return;
      await this.#work(target, found, "removal", { prompt: removalPrompt(items), timeoutMs: 10 * MINUTE, effort: "low" });
    });
    return this.#handToDoorman(target, label);
  }

  async #fix(target: TargetState, alarm: Alarm): Promise<string> {
    const label = `${alarm.putBack === true ? "putting back what caused" : "fixing"} ${this.#name(target, alarm)}, attempt ${alarm.attempts + 1} of ${MAX_ATTEMPTS}`;
    await this.#step("Fixer", label, async () => {
      const line = lineNow(target, alarm, await this.#sourceAt(target, alarm.file));
      if (line === undefined) return this.#leave(alarm, "it could no longer be found after earlier changes");
      if (alarm.putBack === true) await this.#work(target, [alarm], "restore", { prompt: restorePrompt(alarm), timeoutMs: 10 * MINUTE, effort: "low" });
      else await this.#work(target, [alarm], "fix", { prompt: fixPrompt(alarm, line, target), timeoutMs: 20 * MINUTE });
    });
    return this.#handToDoorman(target, label);
  }

  #handToDoorman(target: TargetState, label: string): string {
    if (target.candidate === undefined) return `${label}: nothing to hand over`;
    this.#log.handoff("Fixer", "Doorman", `${label}: please check the diff`);
    return label;
  }

  /** Lets Tirion edit a clean fix worktree and saves whatever it left as a candidate. */
  async #work(
    target: TargetState,
    alarms: Alarm[],
    kind: Candidate["kind"],
    request: Pick<TirionRequest, "prompt" | "timeoutMs" | "effort">,
  ): Promise<void> {
    const pool = this.#tools.pool(this.#configOf(target));
    const head = this.#head(target);
    const cwd = pool.path("fix");
    await pool.reset("fix", head);
    const outcome = await this.#ask(target, alarms, { role: "fixer", cwd, ...request });
    if (outcome === undefined) return;
    // The diff decides, not what Tirion said about it.
    await git(cwd, ["add", "--all"]);
    const tree = (await git(cwd, ["write-tree"])).trim();
    const untouched = (await git(cwd, ["rev-parse", `${head}^{tree}`])).trim();
    const candidate: Candidate = { kind, alarms: alarms.map((alarm) => alarm.n), head, tree };
    if (tree === untouched) {
      const why = outcome.kind === "failed" ? `Tirion stopped (${outcome.reason}): ${outcome.message}` : "Tirion changed nothing";
      this.#reject(target, candidate, [why], false);
      if (outcome.kind === "failed") {
        for (const alarm of alarms) if (alarm.status === "left") alarm.retryAs = kind === "removal" ? "quiet" : "ringing";
      }
      return;
    }
    target.candidate = candidate;
  }

  // Doorman

  async doorman(): Promise<string> {
    const target = this.#current();
    const candidate = target?.candidate;
    if (target === undefined || candidate === undefined) return "nothing to do";
    const numbers = candidate.alarms.join(", ");
    if (target.commitIntent === undefined) {
      let verdict: { reasons: string[]; checksFailed: boolean; proof?: string } | undefined;
      await this.#step("Doorman", `checking the ${candidate.kind} for ${numbers}`, async () => {
        verdict = await this.#judge(target, candidate);
        if (verdict.reasons.length > 0) {
          this.#reject(target, candidate, verdict.reasons, verdict.checksFailed);
          delete target.candidate;
        } else {
          target.commitIntent = {
            parent: candidate.head,
            alarms: candidate.alarms,
            outcome: OUTCOMES[candidate.kind],
            ...(verdict.proof === undefined ? {} : { proof: verdict.proof }),
          };
        }
      });
      if (target.commitIntent === undefined) return `rejected ${numbers}`;
    }
    const intent = target.commitIntent;
    await this.#step("Doorman", `committing ${numbers}`, () => this.#commit(target, candidate, intent));
    this.#log.handoff("Doorman", "Night shift", `accepted the ${candidate.kind} for ${numbers} as ${this.#head(target).slice(0, 9)}`);
    return `accepted ${numbers}`;
  }

  async #checkOut(target: TargetState, candidate: Candidate): Promise<string> {
    const pool = this.#tools.pool(this.#configOf(target));
    await pool.reset("fix", candidate.head);
    await git(pool.path("fix"), ["read-tree", "--reset", "-u", candidate.tree]);
    return pool.path("fix");
  }

  async #judge(target: TargetState, candidate: Candidate): Promise<{ reasons: string[]; checksFailed: boolean; proof?: string }> {
    const cwd = await this.#checkOut(target, candidate);
    const checks = this.#tools.checks(this.#configOf(target), "fix");
    const changes = await changesIn(cwd);
    const alarms = target.alarms.filter((alarm) => candidate.alarms.includes(alarm.n));
    let proof: string | undefined;
    if (candidate.kind === "removal") {
      const reasons = judgeRemovals(changes, await this.#expected(target, alarms));
      if (reasons.length > 0) return { reasons, checksFailed: false };
    } else if (candidate.kind === "restore") {
      const reasons = await this.#judgeRestore(target, alarms[0], changes);
      if (reasons.length > 0) return { reasons, checksFailed: false };
    } else {
      const [alarm] = alarms;
      const suppression = alarm && locate(target, alarm, await this.#sourceAt(target, alarm.file));
      if (alarm === undefined || (suppression === undefined && alarm.kind !== "sonar-issue")) return { reasons: ["the suppression could not be found"], checksFailed: false };
      const reading = judgeFix({ changes, alarmFile: alarm.file, target: suppression, allowedFiles: alarm.files ?? [] });
      if (reading.reasons.length > 0) return { reasons: reading.reasons, checksFailed: false };
      if (reading.needsProof) {
        const proven = await this.#prove(target, cwd, checks, changes, reading);
        if ("reason" in proven) return { reasons: [proven.reason], checksFailed: false };
        proof = proven.proof;
      } else {
        const testCode = alarm.kind === "sonar-issue" && isTestFile(alarm.file);
        proof = testCode ? TESTS_ONLY : `${TYPES_ONLY}: the compiled code is unchanged, and all checks pass`;
      }
    }
    const reasons = await this.#fullChecks(target, checks);
    return { reasons, checksFailed: reasons.length > 0, ...(proof === undefined ? {} : { proof }) };
  }

  /** Putting back is allowed only for the lines the crew itself switched off, character for character. */
  async #judgeRestore(target: TargetState, alarm: Alarm | undefined, changes: readonly FileChange[]): Promise<string[]> {
    if (alarm?.restore === undefined) return ["the crew removed nothing here that could be put back"];
    const expected = withRestored(await this.#sourceAt(target, alarm.file), alarm.restore);
    if (expected === undefined) return ["the lines to put back have changed since"];
    return judgeRemovals(changes, new Map([[alarm.file, expected]]));
  }

  async #expected(target: TargetState, alarms: readonly Alarm[]): Promise<Map<string, string>> {
    const expected = new Map<string, string>();
    for (const file of new Set(alarms.map((alarm) => alarm.file))) {
      const source = await this.#sourceAt(target, file);
      const remove = alarms.filter((alarm) => alarm.file === file).map((alarm) => locate(target, alarm, source));
      expected.set(file, withoutSuppressions(source, remove.filter((item) => item !== undefined)));
    }
    return expected;
  }

  /** Runs the fix's tests against the old code, where one must fail, then against the new code. */
  async #prove(
    target: TargetState,
    cwd: string,
    checks: CheckRunner,
    changes: readonly FileChange[],
    reading: FixReading,
  ): Promise<{ proof: string } | { reason: string }> {
    if (!checks.has("tests") || target.brokenChecks.tests !== undefined) return { reason: "no working test check here can prove the fix" };
    if (reading.testFiles.some((file) => target.knownFailures.includes(file))) {
      return { reason: "its test file already fails on untouched code, so it proves nothing" };
    }
    try {
      for (const { path, before } of changes) {
        if (!reading.sourceFiles.includes(path)) continue;
        if (before === null) rmSync(join(cwd, path), { force: true });
        else writeFileSync(join(cwd, path), before);
      }
      const old = await checks.tests(reading.testFiles);
      await git(cwd, ["checkout", "--", "."]);
      const failed = [...old.files].filter(([, tests]) => tests.failed > 0);
      if (failed.length === 0) return { reason: "no test fails on the old code" };
      const fixed = await checks.tests(reading.testFiles);
      const stillBroken = reading.testFiles.filter((file) => {
        const tests = fixed.files.get(file);
        return tests === undefined || tests.broken || tests.passed === 0;
      });
      if (stillBroken.length > 0) return { reason: `its own tests do not pass with the fix: ${stillBroken.join(", ")}` };
      const [file, tests] = failed[0] ?? ["", undefined];
      return { proof: `${file} fails on the old code (${firstLines([tests?.message ?? ""], 1).split("\n")[0] ?? ""}) and passes with the fix` };
    } catch (error) {
      if (!(error instanceof CheckError)) throw error;
      return { reason: `the proof could not run: ${error.message}` };
    }
  }

  async #fullChecks(target: TargetState, checks: CheckRunner): Promise<string[]> {
    const works = (check: CheckName): boolean => checks.has(check) && target.brokenChecks[check] === undefined;
    try {
      if (works("lint")) {
        const { problems } = await checks.lint();
        if (problems.length > 0) return [`lint fails: ${firstLines(problems.map((problem) => problem.message), 5)}`];
      }
      if (works("types")) {
        const problems = await checks.types();
        if (problems.length > 0) return [`the type check fails: ${firstLines(problems.map((problem) => problem.message), 5)}`];
      }
      if (works("tests")) {
        const known = new Set(target.knownFailures);
        const report = await checks.testsWithRetry(undefined, known);
        const broken = brokenFiles(report).filter((file) => !known.has(file));
        if (broken.length > 0) return [`tests fail: ${firstLines(broken.map((file) => `${file}: ${report.files.get(file)?.message ?? ""}`), 5)}`];
        if (report.noisy && !target.noisyTests && known.size === 0) return ["the test run fails without naming a file"];
      }
    } catch (error) {
      if (!(error instanceof CheckError)) throw error;
      return [`the checks could not run: ${error.message}`];
    }
    return [];
  }

  #reject(target: TargetState, candidate: Candidate, reasons: string[], checksFailed: boolean): void {
    target.rejections.push({ at: new Date(this.#tools.now()).toISOString(), alarms: candidate.alarms, reasons });
    this.#log.say("Doorman", `rejected the ${candidate.kind} for ${candidate.alarms.join(", ")}: ${reasons.join("; ")}`);
    const alarms = target.alarms.filter((alarm) => candidate.alarms.includes(alarm.n));
    if (alarms.length > 1) {
      target.batchMisses += 1;
      // An exact batch that fails the checks would only fail again, so it is split at once.
      if (checksFailed || target.batchMisses >= 2) {
        target.singleRemovals = [...candidate.alarms];
        target.batchMisses = 0;
        this.#log.say("Night shift", "the batch is split into single removals");
      }
      return;
    }
    for (const alarm of alarms) {
      if (candidate.kind === "removal" && checksFailed) {
        // It was silent for its own check, but another check needs it.
        alarm.status = "ringing";
        alarm.complaint = reasons.join("\n");
        continue;
      }
      alarm.attempts += 1;
      if (alarm.attempts >= MAX_ATTEMPTS) this.#leave(alarm, `the doorman turned away ${MAX_ATTEMPTS} attempts, the last because: ${reasons[0] ?? ""}`);
    }
  }

  async #commit(target: TargetState, candidate: Candidate, intent: CommitIntent): Promise<void> {
    const cwd = this.#tools.pool(this.#configOf(target)).path("fix");
    let sha = await headOf(cwd);
    const parent = sha === intent.parent ? "" : (await git(cwd, ["log", "-1", "--format=%P"])).trim();
    // A kill after the commit but before the save leaves the commit in place. It is not made twice.
    if (parent !== intent.parent) {
      await this.#checkOut(target, candidate);
      await git(cwd, ["commit", "--message", this.#commitMessage(target, intent)]);
      sha = await headOf(cwd);
    }
    await git(cwd, ["update-ref", `refs/heads/${target.branch}`, sha]);
    for (const alarm of target.alarms) {
      if (!intent.alarms.includes(alarm.n)) continue;
      alarm.status = intent.outcome;
      alarm.commit = sha;
      if (intent.outcome === "left") alarm.reason = `the crew put ${alarm.restore?.length ?? 0} of its own removals back: ${alarm.reason ?? ""}`;
      if (intent.proof !== undefined) alarm.proof = intent.proof;
    }
    target.headSha = sha;
    target.batchMisses = 0;
    delete target.candidate;
    delete target.commitIntent;
  }

  #commitMessage(target: TargetState, intent: CommitIntent): string {
    const alarms = target.alarms.filter((alarm) => intent.alarms.includes(alarm.n));
    const [first] = alarms;
    const file = first?.file.split("/").at(-1) ?? "";
    let title = `Fix the problem behind ${first?.kind ?? "a suppression"} in ${file}`;
    if (first?.kind === "sonar-issue") title = `Fix a SonarQube issue in ${file}`;
    if (intent.outcome === "removed") title = `Remove ${alarms.length} suppression${alarms.length === 1 ? "" : "s"} nothing needs any more`;
    if (intent.outcome === "left") title = `Put suppressions back in ${file}`;
    const list = alarms.map((alarm) => `- ${alarm.file}:${alarm.line} ${alarm.kind}`).join("\n");
    return `${title}\n\n${list}\n\nEdited by Tirion, checked by unsnooze run ${this.state.runId}.`;
  }

  // Pull request and gate

  async publish(): Promise<string> {
    const target = this.#current();
    if (target === undefined) return "nothing to do";
    await this.#publish(target);
    if (target.baselineDone && target.candidate === undefined && openAlarms(target).length === 0 && target.status !== "finished") {
      target.status = "finished";
      this.#store.save();
      this.#log.say("Night shift", `${target.repo} is finished`);
    }
    return target.pullRequest?.url ?? "no pull request yet";
  }

  async #publish(target: TargetState): Promise<void> {
    const head = target.headSha;
    if (head === undefined || head === target.baseSha) return;
    const config = this.#configOf(target);
    const { github } = this.#tools;
    try {
      if (target.pushedSha !== head) {
        await this.#step("Night shift", `pushing ${head.slice(0, 9)} to ${target.repo}`, async () => {
          await github.push(target.repo, this.#tools.pool(config).path("fix"), head, target.branch);
          target.pushedSha = head;
          this.#solved(target, COULD_NOT_PUBLISH);
        });
      }
      if (target.pullRequest === undefined) {
        await this.#step("Night shift", `opening the pull request on ${target.repo}`, async () => {
          let found = await github.find(target.repo, target.branch);
          if (found === undefined) {
            await github.createDraft({
              repo: target.repo,
              branch: target.branch,
              base: config.baseBranch,
              title: "Wake up suppressed warnings",
              body: pullRequestBody(target, this.state.runId),
            });
            found = await github.find(target.repo, target.branch);
          }
          if (found === undefined) throw new Error("the pull request was created but cannot be found");
          target.pullRequest = found;
          this.#solved(target, COULD_NOT_PUBLISH);
          this.#log.say("Night shift", `draft pull request: ${found.url}`);
        });
      }
    } catch (error) {
      this.state.step = null;
      this.#problem(target, `${COULD_NOT_PUBLISH}; the commits are safe on the local branch ${target.branch}: ${messageOf(error)}`);
    }
  }

  /** The last step before the report: publish everything, read the gates, take passing pull requests out of draft. */
  async wrapUp(): Promise<string> {
    for (const target of this.state.targets) await this.#publish(target);
    const until = Math.min(this.#tools.now() + GATE_WAIT_MS, Date.parse(this.state.deadlineAt) - 2 * MINUTE);
    for (;;) {
      let waiting = false;
      // A follow-up that is done has already waited its full time.
      for (const target of this.state.targets) if (target.followedUp !== true && (await this.#readGate(target))) waiting = true;
      if (!waiting || this.#tools.now() >= until) break;
      await this.#tools.sleep(GATE_POLL_MS);
    }
    for (const target of this.state.targets) await this.#settle(target);
    return this.state.targets.map((target) => `${target.repo}: ${target.gate?.status ?? "no gate"}`).join(", ");
  }

  /** Returns true while the gate for the pushed commit is still unknown. */
  async #readGate(target: TargetState): Promise<boolean> {
    const { pullRequest, pushedSha } = target;
    if (pullRequest === undefined || pushedSha === undefined) return false;
    if (target.gate?.commit === pushedSha && (target.gate.status === "passed" || target.gate.status === "failed")) return false;
    try {
      target.gate = await this.#tools.sonar.gate(this.#configOf(target).sonarProject, pullRequest.number, pushedSha);
    } catch (error) {
      target.gate = { at: new Date(this.#tools.now()).toISOString(), commit: pushedSha, status: "unknown", detail: messageOf(error) };
    }
    this.#store.save();
    this.#log.say("Night shift", `SonarQube on ${pullRequest.url} at ${pushedSha.slice(0, 9)}: ${target.gate.detail}`);
    return target.gate.status === "unknown";
  }

  async #settle(target: TargetState): Promise<void> {
    const { pullRequest } = target;
    if (pullRequest === undefined) return;
    try {
      const body = this.state.followUp === true ? followUpBody(target, this.state.runId) : pullRequestBody(target, this.state.runId);
      await this.#tools.github.updateBody(target.repo, pullRequest.number, body);
      if (target.gate?.status === "passed" && target.pushedSha === target.headSha && target.markedReady !== true) {
        await this.#tools.github.markReady(target.repo, pullRequest.number);
        target.markedReady = true;
        this.#store.save();
        this.#log.say("Night shift", `${pullRequest.url} passed the gate and is ready for you to review`);
      }
    } catch (error) {
      this.#problem(target, `could not update the pull request: ${messageOf(error)}`);
    }
  }

  // Shared

  /** Calls Tirion. Returns undefined when it could not work now: that is logged, saved and never an attempt. */
  async #ask(target: TargetState, alarms: readonly Alarm[], request: TirionRequest): Promise<Extract<TirionOutcome, { kind: "ok" | "failed" }> | undefined> {
    const left = Date.parse(this.state.deadlineAt) - this.#tools.now();
    const outcome = await this.#tools.tirion({ ...request, timeoutMs: Math.max(MINUTE, Math.min(request.timeoutMs, left)) });
    const now = this.#tools.now();
    const waiting = this.state.limits.at(-1);
    if (waiting !== undefined && waiting.endedAt === undefined) waiting.endedAt = new Date(now).toISOString();
    delete this.state.modelRetryAt;
    if (outcome.kind === "ok" || outcome.kind === "failed") return outcome;

    const isLimit = outcome.kind === "limit";
    const fallback = now + (isLimit ? LIMIT_RETRY_MS : OUTAGE_RETRY_MS);
    const retry = isLimit && outcome.resetAt !== null && outcome.resetAt > now ? outcome.resetAt + MINUTE : fallback;
    const retryAt = new Date(retry).toISOString();
    this.state.modelRetryAt = retryAt;
    this.state.limits.push({ at: new Date(now).toISOString(), limit: isLimit ? outcome.limit : "provider", message: outcome.message, retryAt });
    this.#log.say(
      "Night shift",
      `${isLimit ? "usage limit" : "Tirion is not available"}: ${outcome.message}. Trying again at ${new Date(retry).toLocaleTimeString()}; this is not a failed fix`,
    );
    if (!isLimit) {
      for (const alarm of alarms) {
        alarm.outages = (alarm.outages ?? 0) + 1;
        if (alarm.outages < MAX_OUTAGES) continue;
        this.#leave(alarm, `Tirion could not work on it ${MAX_OUTAGES} times: ${outcome.message}`, alarm.status === "quiet" ? "quiet" : "ringing");
      }
      if (alarms.some((alarm) => alarm.status === "left")) this.#problem(target, `Tirion kept failing: ${outcome.message}`);
    }
    return undefined;
  }

  /** Runs one step: its name is on disk before it starts, and its result before the next one does. */
  async #step(role: Role, name: string, work: () => Promise<void>): Promise<void> {
    this.state.step = `${role}: ${name}`;
    this.#store.save();
    this.#log.say(role, name);
    await work();
    this.state.step = null;
    this.#store.save();
  }

  /** `retryAs` marks an alarm that was left only because Tirion failed. */
  #leave(alarm: Alarm, reason: string, retryAs?: Alarm["status"]): void {
    alarm.status = "left";
    alarm.reason = reason;
    if (retryAs !== undefined) alarm.retryAs = retryAs;
  }

  /** Drops a problem that has gone away, so the report does not ask for help with it. */
  #solved(target: TargetState, problem: string): void {
    target.problems = target.problems.filter((message) => !message.startsWith(problem));
  }

  #problem(target: TargetState, message: string): void {
    if (!target.problems.includes(message)) target.problems.push(message);
    this.#store.save();
    this.#log.say("Night shift", `problem on ${target.repo}: ${message}`);
  }

  #name(target: TargetState, alarm: Alarm): string {
    return `alarm ${alarm.n} of ${target.alarms.length}`;
  }

  #current(): TargetState | undefined {
    return this.state.targets.find((target) => target.repo === this.state.currentRepo && target.baselineDone);
  }

  #configOf(target: TargetState): TargetConfig {
    const config = this.#config.targets.find((candidate) => candidate.repo === target.repo);
    if (config === undefined) throw new Error(`${target.repo} is not in the config`);
    return config;
  }

  #head(target: TargetState): string {
    if (target.headSha === undefined) throw new Error(`${target.repo} has no commit to work from yet`);
    return target.headSha;
  }

  #sourceAt(target: TargetState, file: string): Promise<string> {
    return git(this.#tools.pool(this.#configOf(target)).path("fix"), ["show", `${this.#head(target)}:${file}`]);
  }

  #hasWork(target: TargetState): boolean {
    if (target.status === "finished") return false;
    if (!target.baselineDone || target.candidate !== undefined) return true;
    const open = openAlarms(target);
    return open.length === 0 || open.some((alarm) => alarm.status === "pending") || this.#modelReady();
  }

  #modelReady(): boolean {
    return this.state.modelRetryAt === undefined || Date.parse(this.state.modelRetryAt) <= this.#tools.now();
  }

  /** When new work stops, so the pull requests, gate and report get their time. */
  #workUntil(): number {
    const start = Date.parse(this.state.startedAt);
    const end = Date.parse(this.state.deadlineAt);
    return end - Math.min(20 * MINUTE, (end - start) * 0.2);
  }

  #outOfTime(): boolean {
    return this.#tools.now() >= this.#workUntil();
  }
}
