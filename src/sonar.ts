import type { GateReading } from "./state.ts";

const HOST = "https://sonarcloud.io";
const TIMEOUT_MS = 20_000;

export interface Sonar {
  /** Open issues in one file, as short lines. */
  issues(project: string, file: string): Promise<string[]>;
  /** The quality gate of a pull request, but only when it was computed for exactly this commit. */
  gate(project: string, pullRequest: number, commit: string): Promise<GateReading>;
}

type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Reads SonarQube Cloud's public API. No token, and nothing here can change a project or its gate. */
export class PublicSonar implements Sonar {
  readonly #fetch: Fetch;

  constructor(fetcher: Fetch = fetch) {
    this.#fetch = fetcher;
  }

  async #get(path: string, query: Readonly<Record<string, string>>): Promise<unknown> {
    const url = new URL(path, HOST);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const response = await this.#fetch(url.href, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(`SonarQube Cloud answered ${response.status} for ${path}`);
    return response.json();
  }

  async issues(project: string, file: string): Promise<string[]> {
    const body = (await this.#get("/api/issues/search", {
      componentKeys: `${project}:${file}`,
      resolved: "false",
      ps: "50",
    })) as { issues?: { line?: number; rule?: string; severity?: string; message?: string }[] };
    return (body.issues ?? []).map(
      (issue) => `line ${issue.line ?? "?"}: ${issue.message ?? ""} (${issue.rule ?? "?"}, ${issue.severity ?? "?"})`,
    );
  }

  async gate(project: string, pullRequest: number, commit: string): Promise<GateReading> {
    const body = (await this.#get("/api/project_pull_requests/list", { project })) as {
      pullRequests?: { key?: string; status?: { qualityGateStatus?: string }; commit?: { sha?: string } }[];
    };
    const found = body.pullRequests?.find((entry) => entry.key === String(pullRequest));
    const status = found?.status?.qualityGateStatus;
    const reading = (result: GateReading["status"], detail: string): GateReading => ({
      at: new Date().toISOString(),
      commit,
      status: result,
      detail,
    });
    if (found === undefined) {
      const history = (await this.#get("/api/project_analyses/search", { project, ps: "1" })) as { paging?: { total?: number } };
      return history.paging?.total === 0
        ? reading("not-analyzed", "SonarQube has not analyzed this: the project has no analysis at all")
        : reading("unknown", "SonarQube has not analyzed this pull request yet");
    }
    if (found.commit?.sha !== commit) return reading("unknown", "the newest commit has not been analysed yet");
    if (status === "OK") return reading("passed", "quality gate passed");
    if (status === "ERROR") return reading("failed", "quality gate failed");
    return reading("unknown", `quality gate status is ${status ?? "missing"}`);
  }
}
