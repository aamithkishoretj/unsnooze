import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runProcess } from "./process.ts";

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

/** Runs git and returns stdout. Anything but exit code 0 is an error. */
export async function git(cwd: string, args: readonly string[], timeoutMs = 120_000): Promise<string> {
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
