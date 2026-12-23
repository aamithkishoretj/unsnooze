import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { writeFileAtomic } from "./atomic-file.ts";
import { nodeFolder, resolveCommand, type TargetConfig } from "./config.ts";
import { git } from "./git.ts";
import { assertOwnedRepo, pushUrl } from "./owner-guard.ts";
import { runProcess } from "./process.ts";

export type Slot = "trial" | "fix";
const SLOTS: readonly Slot[] = ["trial", "fix"];
const INSTALL_TIMEOUT_MS = 30 * 60_000;

/** Two long-lived worktrees per target, each with its own installed dependencies. */
export class WorktreePool {
  readonly dir: string;
  readonly #target: TargetConfig;
  readonly #cloneUrl: string;

  constructor(workDir: string, target: TargetConfig, cloneUrl: string = pushUrl(target.repo)) {
    const { owner, name } = assertOwnedRepo(target.repo);
    this.dir = join(workDir, "targets", `${owner}__${name}`);
    this.#target = target;
    this.#cloneUrl = cloneUrl;
  }

  path(slot: Slot): string {
    return join(this.dir, slot);
  }

  get #repo(): string {
    return join(this.dir, "repo");
  }

  /** Clones the fork if needed and returns the newest commit of its base branch. */
  async fetchBase(): Promise<string> {
    mkdirSync(this.dir, { recursive: true });
    if (!existsSync(join(this.#repo, ".git"))) {
      // A clone cut short by a crash is incomplete. Start it again.
      rmSync(this.#repo, { recursive: true, force: true });
      await git(
        this.dir,
        [
          "clone", "--depth", "1", "--no-tags", "--no-checkout", "--branch", this.#target.baseBranch,
          "-c", "core.autocrlf=false", "-c", "core.longpaths=true", this.#cloneUrl, "repo",
        ],
        INSTALL_TIMEOUT_MS,
      );
    }
    await git(this.#repo, ["fetch", "--depth", "1", "--no-tags", this.#cloneUrl, this.#target.baseBranch], INSTALL_TIMEOUT_MS);
    return (await git(this.#repo, ["rev-parse", "FETCH_HEAD"])).trim();
  }

  /** Makes sure the clone has one commit of the fork. */
  async fetchCommit(sha: string): Promise<void> {
    try {
      await git(this.#repo, ["cat-file", "-e", `${sha}^{commit}`]);
    } catch {
      await git(this.#repo, ["fetch", "--depth", "1", "--no-tags", this.#cloneUrl, sha], INSTALL_TIMEOUT_MS);
    }
  }

  /** Makes both worktrees exist at `sha` with their dependencies installed. */
  async prepare(sha: string, say: (message: string) => void): Promise<void> {
    await git(this.#repo, ["worktree", "prune"]);
    for (const slot of SLOTS) {
      if (!existsSync(join(this.path(slot), ".git"))) {
        rmSync(this.path(slot), { recursive: true, force: true });
        await git(this.#repo, ["worktree", "add", "--force", "--detach", this.path(slot), sha], INSTALL_TIMEOUT_MS);
      }
      await this.reset(slot, sha);
      await this.#install(slot, say);
    }
  }

  /** Puts a worktree back to a clean checkout. Ignored files, node_modules among them, stay. */
  async reset(slot: Slot, sha: string): Promise<void> {
    const cwd = this.path(slot);
    const lock = (await git(cwd, ["rev-parse", "--git-path", "index.lock"])).trim();
    // Only one unsnooze runs at a time, so a lock here was left by a killed git.
    rmSync(isAbsolute(lock) ? lock : join(cwd, lock), { force: true });
    await git(cwd, ["checkout", "--force", "--detach", sha]);
    await git(cwd, ["reset", "--hard", sha]);
    await git(cwd, ["clean", "-fd"]);
  }

  async #install(slot: Slot, say: (message: string) => void): Promise<void> {
    const cwd = this.path(slot);
    const marker = join(this.dir, `${slot}.installed`);
    const { install, node } = this.#target;
    // Installs from before the target's own Node.js came first on PATH may hold modules built for another
    // version. The extra entry makes their marker outdated, so they are done again.
    const recipe = node === undefined ? [install, ""] : [install, node, "node first on PATH"];
    const wanted = createHash("sha256")
      .update(JSON.stringify(recipe))
      .update(readFileSync(join(cwd, this.#target.lockfile)))
      .digest("hex");
    if (existsSync(marker) && readFileSync(marker, "utf8") === wanted) return;
    say(`installing dependencies in the ${slot} worktree`);
    const result = await runProcess(resolveCommand(this.#target.install, this.#target), {
      cwd,
      timeoutMs: INSTALL_TIMEOUT_MS,
      env: { CI: "true", HUSKY: "0" },
      firstOnPath: nodeFolder(this.#target),
    });
    if (result.code !== 0) {
      const output = `${result.stdout}\n${result.stderr}`.trim().slice(-800);
      throw new Error(`installing ${this.#target.repo} failed: ${result.startError ?? output}`);
    }
    writeFileAtomic(marker, wanted);
  }
}
