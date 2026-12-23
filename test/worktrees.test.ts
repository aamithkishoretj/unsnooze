import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { TargetConfig } from "../src/config.ts";
import { WorktreePool } from "../src/worktrees.ts";

const LOCKFILE = "{}\n";
// Stands in for npm: notes which folder an install script would find "node" in first.
const NOTE_PATH = 'require("node:fs").appendFileSync(process.argv[1], process.env.PATH.split(require("node:path").delimiter)[0] + "\\n")';

interface Setup {
  readonly target: TargetConfig;
  readonly pool: WorktreePool;
  /** The first PATH folder of every install so far. */
  readonly installs: () => string[];
}

function setup(t: TestContext, node?: string): Setup {
  const dir = mkdtempSync(join(tmpdir(), "unsnooze-worktrees-"));
  const oldPath = process.env.PATH ?? "";
  t.after(() => {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  // Another Node.js, such as the system's, comes first on the user's PATH.
  process.env.PATH = join(dir, "system-node") + delimiter + oldPath;

  const origin = join(dir, "origin");
  mkdirSync(origin);
  writeFileSync(join(origin, "package-lock.json"), LOCKFILE);
  const git = (...args: string[]): void => void execFileSync("git", args, { cwd: origin, stdio: "ignore" });
  git("init", "--quiet", "--initial-branch=master");
  git("-c", "core.autocrlf=false", "add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "base");

  const notes = join(dir, "installs.txt");
  const target: TargetConfig = {
    repo: "aamithkishoretj/sample",
    baseBranch: "master",
    sonarProject: "sample",
    install: ["node", "-e", NOTE_PATH, notes],
    lockfile: "package-lock.json",
    ...(node === undefined ? {} : { node }),
  };
  return {
    target,
    pool: new WorktreePool(join(dir, "work"), target, origin),
    installs: () => (existsSync(notes) ? readFileSync(notes, "utf8").trim().split("\n") : []),
  };
}

/** The marker unsnooze wrote before a target's own Node.js came first on PATH. */
function oldMarker(target: TargetConfig): string {
  return createHash("sha256")
    .update(JSON.stringify([target.install, target.node ?? ""]))
    .update(LOCKFILE)
    .digest("hex");
}

test("install scripts find the target's own Node.js first, and old installs are done again", async (t) => {
  const { target, pool, installs } = setup(t, process.execPath);
  const own = dirname(process.execPath);
  const base = await pool.fetchBase();
  await pool.prepare(base, () => undefined);
  assert.deepEqual(installs(), [own, own], "one install per worktree");

  for (const slot of ["trial", "fix"]) writeFileSync(join(pool.dir, `${slot}.installed`), oldMarker(target));
  await pool.prepare(base, () => undefined);
  assert.equal(installs().length, 4, "both old installs are replaced");
  await pool.prepare(base, () => undefined);
  assert.equal(installs().length, 4, "a current install is kept");
});

test("a target without its own Node.js keeps the user's PATH and its installs", async (t) => {
  const { target, pool, installs } = setup(t);
  const base = await pool.fetchBase();
  await pool.prepare(base, () => undefined);
  assert.match(installs()[0] ?? "", /system-node$/);
  for (const slot of ["trial", "fix"]) writeFileSync(join(pool.dir, `${slot}.installed`), oldMarker(target));
  await pool.prepare(base, () => undefined);
  assert.equal(installs().length, 2);
});
