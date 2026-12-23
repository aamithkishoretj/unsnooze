import { globSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { nodeFolder, resolveCommand, type TargetConfig } from "./config.ts";
import { runProcess, type RunResult } from "./process.ts";
import type { AnyKind } from "./state.ts";
import type { ProcessRunner } from "./tirion.ts";

export type CheckName = "lint" | "types" | "tests";

/** The check that can hear each kind of alarm. SonarQube's own findings have no local check. */
export const CHECK_FOR: Readonly<Record<AnyKind, CheckName | undefined>> = {
  "sonar-issue": undefined,
  "eslint-disable": "lint",
  "ts-ignore": "types",
  "ts-expect-error": "types",
  "skipped-test": "tests",
  nosonar: undefined,
};

/** The check could not run, which says nothing about the code. */
export class CheckError extends Error {
  override readonly name = "CheckError";
}

export interface Problem {
  readonly file: string;
  readonly message: string;
}

export interface FileTests {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  /** True when the file failed, including when it could not be loaded. */
  readonly broken: boolean;
  readonly message: string;
}

export interface TestReport {
  readonly files: ReadonlyMap<string, FileTests>;
  /** The run failed although no file did, for example on an unhandled error. */
  readonly noisy: boolean;
}

const MINUTE = 60_000;

function tail(result: RunResult): string {
  if (result.startError !== undefined) return result.startError;
  if (result.timedOut) return "timed out";
  return `${result.stdout}\n${result.stderr}`.trim().slice(-600);
}

/** The failures in node:test's TAP output, each with its indented details. Reads line by line. */
export function tapFailures(output: string): { name: string; details: string }[] {
  const failures: { name: string; details: string }[] = [];
  const lines = output.split("\n").map((line) => line.trim());
  let at = 0;
  while (at < lines.length) {
    const name = /^not ok \d+ - (.*)$/.exec(lines[at] ?? "")?.[1];
    if (name === undefined || lines[at + 1] !== "---") {
      at += 1;
      continue;
    }
    const end = lines.indexOf("...", at + 2);
    if (end === -1) break;
    failures.push({ name, details: lines.slice(at + 2, end).join("\n") });
    at = end + 1;
  }
  return failures;
}

export function brokenFiles(report: TestReport): string[] {
  return [...report.files].filter(([, tests]) => tests.broken).map(([file]) => file);
}

interface EslintFile {
  readonly filePath: string;
  readonly messages: readonly { readonly ruleId: string | null; readonly line?: number; readonly message: string }[];
}

interface VitestJson {
  readonly testResults: readonly {
    readonly name: string;
    readonly status: string;
    readonly message?: string;
    readonly assertionResults: readonly { readonly status: string; readonly fullName: string; readonly failureMessages?: readonly string[] }[];
  }[];
}

/** Runs one target's own checks in one worktree and reads their results. */
export class Checks {
  readonly #target: TargetConfig;
  readonly #worktree: string;
  readonly #scratch: string;
  readonly #run: ProcessRunner;

  constructor(target: TargetConfig, worktree: string, scratch: string, run: ProcessRunner = runProcess) {
    this.#target = target;
    this.#worktree = resolve(worktree);
    this.#scratch = resolve(scratch);
    this.#run = run;
    mkdirSync(this.#scratch, { recursive: true });
  }

  has(check: CheckName): boolean {
    return this.#target[check] !== undefined;
  }

  #relative(path: string): string {
    return relative(this.#worktree, resolve(this.#worktree, path)).replaceAll("\\", "/");
  }

  #command(check: CheckName): readonly string[] {
    const command = this.#target[check]?.command;
    if (command === undefined) throw new CheckError(`${this.#target.repo} has no ${check} check`);
    return command;
  }

  #exec(command: readonly string[], timeoutMs: number): Promise<RunResult> {
    const env: Record<string, string> = { CI: "true", NO_COLOR: "1" };
    for (const [key, value] of Object.entries(this.#target.env ?? {})) {
      env[key] = value.replaceAll("{worktree}", this.#worktree);
    }
    return this.#run(resolveCommand(command, this.#target), {
      cwd: this.#worktree,
      timeoutMs,
      env,
      firstOnPath: nodeFolder(this.#target),
    });
  }

  /** Lints the given files, or everything. `covered` lists the files ESLint really looked at. */
  async lint(files: readonly string[] = ["."]): Promise<{ problems: Problem[]; covered: Set<string> }> {
    // A full lint of a big repo takes minutes. The cache, keyed by content, keeps repeats to the changed files.
    const cache = ["--cache", "--cache-strategy", "content", "--cache-location", join(this.#scratch, "eslintcache")];
    const result = await this.#exec([...this.#command("lint"), ...cache, "--format", "json", ...files], 20 * MINUTE);
    let parsed: EslintFile[];
    try {
      parsed = JSON.parse(result.stdout) as EslintFile[];
    } catch {
      throw new CheckError(`lint could not run: ${tail(result)}`);
    }
    const problems: Problem[] = [];
    const covered = new Set<string>();
    for (const { filePath, messages } of parsed) {
      const file = this.#relative(filePath);
      if (messages.some((message) => message.ruleId === null && message.message.startsWith("File ignored"))) continue;
      covered.add(file);
      for (const { ruleId, line, message } of messages) {
        problems.push({ file, message: `${file}:${line ?? 0} ${message}${ruleId === null ? "" : ` (${ruleId})`}` });
      }
    }
    if (result.code !== 0 && problems.length === 0 && covered.size === parsed.length) {
      throw new CheckError(`lint failed without naming a problem: ${tail(result)}`);
    }
    return { problems, covered };
  }

  async types(): Promise<Problem[]> {
    const cache = join(this.#scratch, "types.tsbuildinfo");
    const result = await this.#exec(
      [...this.#command("types"), "--pretty", "false", "--incremental", "--tsBuildInfoFile", cache],
      15 * MINUTE,
    );
    const problems: Problem[] = [];
    for (const match of result.stdout.matchAll(/^(\S.*?)\((\d+),\d+\): (error TS\d+: .*)$/gm)) {
      const file = this.#relative(match[1] ?? "");
      problems.push({ file, message: `${file}:${match[2] ?? ""} ${match[3]?.trim() ?? ""}` });
    }
    if (result.code !== 0 && problems.length === 0) throw new CheckError(`the type check could not run: ${tail(result)}`);
    return problems;
  }

  /** The files the type check covers. */
  async typedFiles(): Promise<Set<string>> {
    const result = await this.#exec([...this.#command("types"), "--listFilesOnly"], 5 * MINUTE);
    if (result.code !== 0) throw new CheckError(`the type check could not list its files: ${tail(result)}`);
    return new Set(result.stdout.split(/\r?\n/).filter(Boolean).map((path) => this.#relative(path)));
  }

  /** Runs the given test files, or the whole suite. */
  async tests(files?: readonly string[]): Promise<TestReport> {
    const check = this.#target.tests;
    if (check === undefined) throw new CheckError(`${this.#target.repo} has no tests check`);
    return check.runner === "vitest" ? this.#vitest(files) : this.#nodeTest(files);
  }

  /** Runs the suite, then gives failing files a second chance on their own, away from the load. */
  async testsWithRetry(files?: readonly string[], ignore: ReadonlySet<string> = new Set()): Promise<TestReport> {
    const first = await this.tests(files);
    const failed = brokenFiles(first).filter((file) => !ignore.has(file));
    if (failed.length === 0) return first;
    const second = await this.tests(failed);
    return { files: new Map([...first.files, ...second.files]), noisy: second.noisy };
  }

  async #vitest(files: readonly string[] | undefined): Promise<TestReport> {
    const output = join(this.#scratch, "vitest.json");
    rmSync(output, { force: true });
    const result = await this.#exec(
      [...this.#command("tests"), "--reporter=json", `--outputFile=${output}`, ...(files ?? [])],
      (files === undefined ? 30 : 10) * MINUTE,
    );
    let parsed: VitestJson;
    try {
      parsed = JSON.parse(readFileSync(output, "utf8")) as VitestJson;
    } catch {
      throw new CheckError(`the tests could not run: ${tail(result)}`);
    }
    const reports = new Map<string, FileTests>();
    for (const { name, status, message, assertionResults } of parsed.testResults) {
      const file = this.#relative(name);
      // Vitest matches file names by substring, so a filter can bring in a neighbour.
      if (files !== undefined && !files.includes(file)) continue;
      const of = (wanted: string): number => assertionResults.filter((test) => test.status === wanted).length;
      const failures = assertionResults.filter((test) => test.status === "failed");
      const texts = failures.map((test) => `${test.fullName}: ${(test.failureMessages ?? []).join(" ").split("\n")[0] ?? ""}`);
      const passed = of("passed");
      reports.set(file, {
        passed,
        failed: failures.length,
        skipped: assertionResults.length - passed - failures.length,
        broken: status === "failed",
        // Colour codes make saved messages unreadable.
        message: stripVTControlCharacters(texts.join("\n") || (message ?? "")).slice(0, 2_000),
      });
    }
    return { files: reports, noisy: result.code !== 0 && ![...reports.values()].some((tests) => tests.broken) };
  }

  #suite(): string[] {
    const check = this.#target.tests;
    const skip = check?.skipFilesContaining;
    const all = (check?.files ?? []).flatMap((pattern) => globSync(pattern, { cwd: this.#worktree }));
    return [...new Set(all.map((file) => file.replaceAll("\\", "/")))]
      .filter((file) => skip === undefined || !readFileSync(join(this.#worktree, file), "utf8").includes(skip))
      .sort((a, b) => a.localeCompare(b));
  }

  async #nodeTest(files: readonly string[] | undefined): Promise<TestReport> {
    const wanted = files ?? this.#suite();
    const result = await this.#exec(
      [...this.#command("tests"), "--test-reporter=tap", ...wanted],
      (files === undefined ? 30 : 10) * MINUTE,
    );
    const total = (name: string): number | undefined => {
      const found = new RegExp(`^# ${name} (\\d+)\\s*$`, "m").exec(result.stdout)?.[1];
      return found === undefined ? undefined : Number(found);
    };
    const passed = total("pass");
    if (passed === undefined) throw new CheckError(`the tests could not run: ${tail(result)}`);
    const messages = new Map<string, string[]>();
    for (const { name, details } of tapFailures(result.stdout)) {
      const location = /^location: '(.*):\d+:\d+'$/m.exec(details)?.[1];
      if (location === undefined) continue;
      const file = this.#relative(location.replaceAll("\\\\", "\\"));
      const error = /^error: (?:\|-\n)?(.*)$/m.exec(details)?.[1] ?? "";
      messages.set(file, [...(messages.get(file) ?? []), `${name}: ${error}`]);
    }
    const single = wanted.length === 1;
    const reports = new Map<string, FileTests>();
    for (const file of new Set([...wanted, ...messages.keys()])) {
      const failures = messages.get(file) ?? [];
      reports.set(file, {
        // Totals can only be told apart when one file ran.
        passed: single ? passed : 0,
        failed: single ? (total("fail") ?? 0) : failures.length,
        skipped: single ? (total("skipped") ?? 0) : 0,
        broken: failures.length > 0 || (single && result.code !== 0),
        message: failures.join("\n").slice(0, 2_000),
      });
    }
    return { files: reports, noisy: result.code !== 0 && ![...reports.values()].some((tests) => tests.broken) };
  }
}
