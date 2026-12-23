import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-file.ts";
import type { CheckName } from "./checks.ts";
import type { AlarmKind } from "./scanner.ts";
import type { LimitKind } from "./tirion.ts";

/** What the scanner finds, plus issues SonarQube raises on lines the crew itself changed. */
export type AnyKind = AlarmKind | "sonar-issue";

export type AlarmStatus =
  /** Not tried yet. */
  | "pending"
  /** Nothing complained without it. Waiting for the fixer to remove it. */
  | "quiet"
  /** Something complained. Waiting for triage. */
  | "ringing"
  /** Triage said fix. Waiting for the fixer. */
  | "to-fix"
  /** Final: the removal is committed. */
  | "removed"
  /** Final: the real problem is fixed and committed. */
  | "fixed"
  /** Final: left as it was, with a reason. */
  | "left";

/** A line the crew itself changed by switching a suppression off, and how it read before. */
export interface RestorableLine {
  readonly line: number;
  readonly now: string;
  readonly text: string;
}

export interface Alarm {
  /** Position in the target, from 1. */
  readonly n: number;
  readonly kind: AnyKind;
  /** SonarQube's key, for a sonar-issue. */
  readonly issueKey?: string;
  readonly file: string;
  readonly line: number;
  readonly text: string;
  status: AlarmStatus;
  /** What the checks said once the suppression was gone. */
  complaint?: string;
  /** Why it was left, or why triage chose to fix it. */
  reason?: string;
  /** For a sonar-issue: the crew's own removals behind it, which may be put back. */
  readonly restore?: readonly RestorableLine[];
  /** Triage chose to put them back. */
  putBack?: boolean;
  /** Other source files triage lets the fix touch. */
  files?: string[];
  /** Real fix attempts. Usage limits and provider failures never add to it. */
  attempts: number;
  /** Times Tirion or its provider did not work on this alarm. */
  outages?: number;
  /** Set when it was left only because Tirion failed: where to pick it up again on duty. */
  retryAs?: AlarmStatus;
  /** How often it was picked up again on duty. */
  retries?: number;
  commit?: string;
  /** How a fix was proven, in the doorman's words. */
  proof?: string;
}

export interface Rejection {
  readonly at: string;
  readonly alarms: readonly number[];
  readonly reasons: readonly string[];
}

export interface PullRequest {
  readonly number: number;
  readonly url: string;
}

export interface GateReading {
  readonly at: string;
  readonly commit: string;
  /** "not-analyzed": SonarQube has never analysed the project, so waiting for a result is pointless. */
  readonly status: "passed" | "failed" | "unknown" | "not-analyzed";
  readonly detail: string;
  /** The metrics of the conditions that fail. */
  readonly failing?: readonly string[];
}

/** The fixer's finished work, kept as a git tree so a crash cannot lose or change it before the doorman rules. */
export interface Candidate {
  readonly kind: "removal" | "fix" | "restore";
  readonly alarms: readonly number[];
  readonly head: string;
  readonly tree: string;
}

/** Saved before a commit is made, so a resumed run can tell whether that commit happened. */
export interface CommitIntent {
  readonly parent: string;
  readonly alarms: readonly number[];
  /** "left" when a suppression was put back. */
  readonly outcome: "removed" | "fixed" | "left";
  readonly proof?: string;
}

export interface TargetState {
  readonly repo: string;
  branch: string;
  status: "waiting" | "working" | "finished";
  baseSha?: string;
  /** The last accepted commit, or the base when there is none. */
  headSha?: string;
  /** The last commit known to be on GitHub. */
  pushedSha?: string;
  scanned: boolean;
  alarms: Alarm[];
  /** Checks already run on untouched code. */
  baseline: CheckName[];
  /** Checks that already failed on untouched code, with what they said. */
  brokenChecks: Partial<Record<CheckName, string>>;
  /** Test files that already failed on untouched code, even when run alone. */
  knownFailures: string[];
  /** The untouched test run failed without any file failing. */
  noisyTests: boolean;
  baselineDone: boolean;
  /** How often a target that could not start was tried again. */
  startRetries?: number;
  /** Mismatched batches so far for the current batch. Two of them split it into single removals. */
  batchMisses: number;
  singleRemovals: number[];
  candidate?: Candidate;
  commitIntent?: CommitIntent;
  rejections: Rejection[];
  pullRequest?: PullRequest;
  gate?: GateReading;
  /** True once the pull request was taken out of draft. */
  markedReady?: boolean;
  /** Follow-up: the pull request's text before this run. */
  body?: string;
  /** Follow-up: rounds of fixes started on this pull request. */
  rounds?: number;
  /** Follow-up: nothing more to do on this pull request. */
  followedUp?: boolean;
  /** Anything a person has to look at. */
  problems: string[];
}

/** One look around after the planned work was done. */
export interface DutyRound {
  readonly at: string;
  readonly found: string;
}

export interface LimitWait {
  readonly at: string;
  /** "provider" when Tirion or its provider did not work, which is not a usage limit. */
  readonly limit: LimitKind | "provider";
  readonly message: string;
  readonly retryAt: string;
  endedAt?: string;
}

export interface Interruption {
  readonly at: string;
  /** The step that was running when the process stopped. */
  readonly step: string;
  readonly resumedAt: string;
}

export interface RunState {
  readonly version: 1;
  readonly runId: string;
  readonly startedAt: string;
  readonly deadlineAt: string;
  finishedAt?: string;
  /** The step in progress, or null between steps. */
  step: string | null;
  savedAt: string;
  /** The target the current round works on. */
  currentRepo?: string;
  targets: TargetState[];
  limits: LimitWait[];
  interruptions: Interruption[];
  duty?: DutyRound[];
  /** True when this run goes back to open pull requests instead of scanning for alarms. */
  followUp?: boolean;
  /** Set while model calls wait for a usage limit or a provider problem to pass. */
  modelRetryAt?: string;
}

export const RUN_ID = /^\d{8}-\d{6}$/;

export function newRunId(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

export function newTarget(repo: string, runId: string): TargetState {
  return {
    repo,
    branch: `unsnooze/${runId}`,
    status: "waiting",
    scanned: false,
    alarms: [],
    baseline: [],
    brokenChecks: {},
    knownFailures: [],
    noisyTests: false,
    baselineDone: false,
    batchMisses: 0,
    singleRemovals: [],
    rejections: [],
    problems: [],
  };
}

export function newRun(repos: readonly string[], now: Date, hours: number): RunState {
  const runId = newRunId(now);
  return {
    version: 1,
    runId,
    startedAt: now.toISOString(),
    deadlineAt: new Date(now.getTime() + hours * 3_600_000).toISOString(),
    step: null,
    savedAt: now.toISOString(),
    targets: repos.map((repo) => newTarget(repo, runId)),
    limits: [],
    interruptions: [],
  };
}

function isRunState(value: unknown): value is RunState {
  if (typeof value !== "object" || value === null) return false;
  const run = value as Partial<RunState>;
  return run.version === 1 && typeof run.runId === "string" && RUN_ID.test(run.runId) && Array.isArray(run.targets);
}

/** One run's saved state. Every change goes to disk before the next step starts. */
export class RunStore {
  readonly dir: string;
  readonly state: RunState;

  private constructor(dir: string, state: RunState) {
    this.dir = dir;
    this.state = state;
  }

  static create(runsDir: string, state: RunState): RunStore {
    const store = new RunStore(join(runsDir, state.runId), state);
    if (existsSync(join(store.dir, "state.json"))) throw new Error(`run ${state.runId} already exists`);
    store.save();
    return store;
  }

  static open(runsDir: string, runId: string): RunStore {
    if (!RUN_ID.test(runId)) throw new Error(`not a run id: ${runId}`);
    const dir = join(runsDir, runId);
    const parsed: unknown = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    if (!isRunState(parsed)) throw new Error(`${join(dir, "state.json")} is not a run this version can read`);
    return new RunStore(dir, parsed);
  }

  /** Run ids that have a saved state, newest first. */
  static list(runsDir: string): string[] {
    if (!existsSync(runsDir)) return [];
    return readdirSync(runsDir)
      .filter((name) => RUN_ID.test(name) && existsSync(join(runsDir, name, "state.json")))
      .sort()
      .reverse();
  }

  /** The newest run, when it never finished. */
  static unfinished(runsDir: string): RunStore | undefined {
    const newest = RunStore.list(runsDir)[0];
    if (newest === undefined) return undefined;
    const store = RunStore.open(runsDir, newest);
    return store.state.finishedAt === undefined ? store : undefined;
  }

  save(): void {
    this.state.savedAt = new Date().toISOString();
    writeFileAtomic(join(this.dir, "state.json"), `${JSON.stringify(this.state, null, 2)}\n`);
  }
}
