import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { assertOwnedRepo } from "./owner-guard.ts";

export interface TestCheck {
  /** Which output format the command understands. */
  readonly runner: "vitest" | "node";
  readonly command: readonly string[];
  /** For runner "node": which files make up the full suite. */
  readonly files?: readonly string[];
  /** For runner "node": files containing this text are left out, such as tests that need Docker. */
  readonly skipFilesContaining?: string;
}

export interface TargetConfig {
  readonly repo: string;
  readonly baseBranch: string;
  /** SonarQube Cloud project key. */
  readonly sonarProject: string;
  /** Path to the Node.js this target needs, when it is not the one running unsnooze. */
  readonly node?: string;
  readonly install: readonly string[];
  readonly lockfile: string;
  /** Extra environment for the checks. {worktree} becomes the worktree's path. */
  readonly env?: Readonly<Record<string, string>>;
  readonly lint?: { readonly command: readonly string[] };
  readonly types?: { readonly command: readonly string[] };
  readonly tests?: TestCheck;
}

export interface Config {
  readonly hours: number;
  /** Where clones and worktrees live. */
  readonly workDir: string;
  readonly runsDir: string;
  /** Try at most this many alarms per target. Left out for a real night. */
  readonly maxAlarms?: number;
  /** Keep watching the pull requests until the hours are over, even when every alarm has its answer. */
  readonly stayOnDuty: boolean;
  readonly targets: readonly TargetConfig[];
}

function fail(message: string): never {
  throw new Error(`config: ${message}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCommand(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string");
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

function readTarget(value: unknown, index: number, baseDir: string): TargetConfig {
  const at = `targets[${index}]`;
  if (!isObject(value)) return fail(`${at} must be an object`);
  for (const key of ["repo", "baseBranch", "sonarProject", "lockfile"]) {
    if (typeof value[key] !== "string" || value[key] === "") fail(`${at}.${key} must be a non-empty string`);
  }
  if (!isCommand(value.install)) fail(`${at}.install must be an array of arguments`);
  for (const key of ["lint", "types", "tests"]) {
    const check = value[key];
    if (check !== undefined && (!isObject(check) || !isCommand(check.command))) {
      fail(`${at}.${key}.command must be an array of arguments`);
    }
  }
  const target = value as unknown as TargetConfig;
  assertOwnedRepo(target.repo);
  return target.node === undefined ? target : { ...target, node: resolve(baseDir, expandHome(target.node)) };
}

export function parseConfig(text: string, baseDir: string): Config {
  const value: unknown = JSON.parse(text);
  if (!isObject(value)) return fail("must be an object");
  if (!Array.isArray(value.targets) || value.targets.length === 0) return fail("targets must list at least one repo");
  const hours = value.hours ?? 6;
  if (typeof hours !== "number" || !(hours > 0 && hours <= 24)) return fail("hours must be between 0 and 24");
  const maxAlarms = value.maxAlarms;
  if (maxAlarms !== undefined && (!Number.isInteger(maxAlarms) || (maxAlarms as number) < 1)) return fail("maxAlarms must be a whole number");
  const targets = value.targets.map((target, index) => readTarget(target, index, baseDir));
  if (new Set(targets.map((target) => target.repo)).size !== targets.length) return fail("a repo is listed twice");
  const folder = (key: string, fallback: string): string =>
    resolve(baseDir, expandHome(typeof value[key] === "string" ? value[key] : fallback));
  return {
    hours,
    workDir: folder("workDir", "~/.unsnooze"),
    runsDir: folder("runsDir", "runs"),
    stayOnDuty: value.stayOnDuty !== false,
    ...(maxAlarms === undefined ? {} : { maxAlarms: maxAlarms as number }),
    targets,
  };
}

/** Reads a config file, but only from the folder unsnooze was started in or a folder below it. */
export function loadConfig(path: string): Config {
  const allowed = process.cwd() + sep;
  const full = resolve(allowed, path);
  if (!full.startsWith(allowed)) return fail(`refused ${JSON.stringify(path)}: the file must be inside the folder unsnooze is started from`);
  return parseConfig(readFileSync(full, "utf8"), dirname(full));
}

function npmCli(node: string): string {
  const dir = dirname(node);
  const candidates = [
    join(dir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  return candidates.find((path) => existsSync(path)) ?? fail(`npm was not found next to ${node}`);
}

/**
 * The folder of a target's own Node.js. It goes first on PATH for everything the target runs: npm's
 * install scripts and tools started by name look up "node" there, and must not find another version.
 */
export function nodeFolder(target: Pick<TargetConfig, "node">): string | undefined {
  return target.node === undefined ? undefined : dirname(target.node);
}

/** "node" and "npm" become real programs, so no .cmd file and no shell is ever needed. */
export function resolveCommand(command: readonly string[], target: Pick<TargetConfig, "node">): string[] {
  const node = target.node ?? process.execPath;
  const [program = "", ...args] = command;
  if (program === "node") return [node, ...args];
  if (program === "npm") return [node, npmCli(node), ...args];
  return [program, ...args];
}
