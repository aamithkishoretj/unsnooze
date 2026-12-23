import { git } from "./git.ts";
import { assertOwnedRepo, pushUrl } from "./owner-guard.ts";
import { runProcess } from "./process.ts";
import type { PullRequest } from "./state.ts";
import type { ProcessRunner } from "./tirion.ts";

export interface NewPullRequest {
  readonly repo: string;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
}

export interface GitHub {
  push(repo: string, worktree: string, sha: string, branch: string): Promise<void>;
  /** The pull request for a branch, whatever its state. */
  find(repo: string, branch: string): Promise<PullRequest | undefined>;
  createDraft(request: NewPullRequest): Promise<void>;
  updateBody(repo: string, number: number, body: string): Promise<void>;
  markReady(repo: string, number: number): Promise<void>;
}

/** GitHub through git and gh. Every method that writes passes the owner guard first. There is no merge. */
export class GhCli implements GitHub {
  readonly #run: ProcessRunner;

  constructor(run: ProcessRunner = runProcess) {
    this.#run = run;
  }

  async #gh(args: readonly string[], input?: string): Promise<string> {
    const result = await this.#run(["gh", ...args], {
      cwd: process.cwd(),
      timeoutMs: 120_000,
      env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
      ...(input === undefined ? {} : { input }),
    });
    if (result.code !== 0) {
      throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${result.startError ?? (result.stderr.trim() || "no message")}`);
    }
    return result.stdout;
  }

  async push(repo: string, worktree: string, sha: string, branch: string): Promise<void> {
    const url = pushUrl(repo);
    if (!/^unsnooze\/[\w-]+$/.test(branch)) throw new Error(`refused to push to the branch ${branch}`);
    await git(worktree, ["push", url, `${sha}:refs/heads/${branch}`], 10 * 60_000);
  }

  async find(repo: string, branch: string): Promise<PullRequest | undefined> {
    const { fullName } = assertOwnedRepo(repo);
    const output = await this.#gh(["pr", "list", "--repo", fullName, "--head", branch, "--state", "all", "--json", "number,url"]);
    const [first] = JSON.parse(output) as PullRequest[];
    return first === undefined ? undefined : { number: first.number, url: first.url };
  }

  async createDraft(request: NewPullRequest): Promise<void> {
    const { fullName, owner } = assertOwnedRepo(request.repo);
    await this.#gh(
      [
        "pr", "create", "--repo", fullName, "--base", request.base, "--head", `${owner}:${request.branch}`,
        "--draft", "--title", request.title, "--body-file", "-",
      ],
      request.body,
    );
  }

  async updateBody(repo: string, number: number, body: string): Promise<void> {
    // Not "gh pr edit": it also reads classic project boards, and fails where GitHub has retired them.
    const path = `repos/${assertOwnedRepo(repo).fullName}/pulls/${number}`;
    await this.#gh(["api", "--method", "PATCH", path, "--field", "body=@-", "--silent"], body);
  }

  async markReady(repo: string, number: number): Promise<void> {
    await this.#gh(["pr", "ready", String(number), "--repo", assertOwnedRepo(repo).fullName]);
  }
}
