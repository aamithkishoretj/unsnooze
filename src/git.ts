import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runProcess, subprocessEnv } from "./process.ts";

const GIT_ENV = {
  // Nobody is awake to answer a prompt.
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
};

/** The target's own hooks stay off: the doorman runs its checks, and a hook could change the commit. */
const GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.quotePath=false"];

export class GitError extends Error {
  override readonly name = "GitError";
}

/** Commands that talk to a server can hang, so they run under the supervisor that kills whole process trees. */
const REMOTE = new Set(["clone", "fetch", "push"]);

function localGit(cwd: string, args: readonly string[], timeoutMs: number): Promise<string> {
  const [program = "git", ...fixed] = GIT;
  const options = { cwd, timeout: timeoutMs, env: subprocessEnv(GIT_ENV), maxBuffer: 256 * 1024 * 1024, windowsHide: true };
  return new Promise((resolve, reject) => {
    execFile(program, [...fixed, ...args], options, (error, stdout, stderr) => {
      if (error === null) resolve(stdout);
      else reject(new GitError(`git ${args[0] ?? ""} failed: ${stderr.trim() || error.message}`));
    });
  });
}

/** Runs git and returns stdout. Anything but exit code 0 is an error. */
export async function git(cwd: string, args: readonly string[], timeoutMs = 120_000): Promise<string> {
  if (!REMOTE.has(args[0] ?? "")) return localGit(cwd, args, timeoutMs);
  const result = await runProcess([...GIT, ...args], { cwd, timeoutMs, env: GIT_ENV });
  if (result.code !== 0) {
    const why = result.startError ?? (result.timedOut ? "timed out" : result.stderr.trim() || `exit code ${String(result.code)}`);
    throw new GitError(`git ${args[0] ?? ""} failed: ${why}`);
  }
  return result.stdout;
}

export async function headOf(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}

/** One changed file, with its full text before and after. Null means the file does not exist on that side. */
export interface FileChange {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
}

/**
 * The lines of each file that `head` added or changed since `base`, by their number in `head`. Each comes
 * with its number in `base`, or 0 when no single old line stands behind it.
 */
export async function changedLines(cwd: string, base: string, head: string): Promise<Map<string, Map<number, number>>> {
  const diff = await git(cwd, ["diff", "--unified=0", "--no-color", "--no-ext-diff", "--dst-prefix=b/", base, head]);
  const changed = new Map<string, Map<number, number>>();
  let lines = new Map<number, number>();
  for (const text of diff.split("\n")) {
    const file = /^\+\+\+ b\/(.*?)\t?$/.exec(text)?.[1];
    if (file !== undefined) {
      lines = new Map<number, number>();
      changed.set(file, lines);
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk === null) continue;
    const count = Number(hunk[4] ?? 1);
    const sameSize = Number(hunk[2] ?? 1) === count;
    for (let i = 0; i < count; i += 1) lines.set(Number(hunk[3]) + i, sameSize ? Number(hunk[1]) + i : 0);
  }
  return changed;
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EISDIR") return null;
    throw error;
  }
}

/** Everything that differs from HEAD in a worktree, new files included. */
export async function changesIn(worktree: string): Promise<FileChange[]> {
  const status = await git(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  const changes: FileChange[] = [];
  for (const entry of status.split("\0")) {
    if (entry === "") continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    const isNew = code === "??" || code.startsWith("A");
    changes.push({
      path,
      before: isNew ? null : await git(worktree, ["show", `HEAD:${path}`]),
      after: readOrNull(join(worktree, path)),
    });
  }
  return changes;
}
