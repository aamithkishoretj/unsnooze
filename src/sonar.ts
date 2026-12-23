import type { GateReading } from "./state.ts";

const HOST = "https://sonarcloud.io";
const TIMEOUT_MS = 20_000;

export interface NewIssue {
  readonly key: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

/** A file of a pull request with new lines that repeat other code, and all its repeated lines. */
export interface RepeatedCode {
  readonly file: string;
  readonly lines: readonly number[];
}

export const DUPLICATION = "new_duplicated_lines_density";

interface Condition {
  readonly status?: string;
  readonly metricKey?: string;
  readonly comparator?: string;
  readonly errorThreshold?: string;
  readonly actualValue?: string;
}

/** For example "new_reliability_rating is C, needs A". */
function explain({ metricKey = "?", comparator, errorThreshold = "?", actualValue = "?" }: Condition): string {
  if (metricKey.endsWith("_rating")) {
    const letter = (value: string): string => "ABCDE".charAt(Number(value) - 1) || value;
    return `${metricKey} is ${letter(actualValue)}, needs ${letter(errorThreshold)}`;
  }
  return `${metricKey} is ${actualValue}, needs ${errorThreshold} or ${comparator === "LT" ? "more" : "less"}`;
}

export interface Sonar {
  /** Open issues in one file, as short lines. */
  issues(project: string, file: string): Promise<string[]>;
  /** Open issues SonarQube raised on a pull request. */
  newIssues(project: string, pullRequest: number): Promise<NewIssue[]>;
  /** Files of a pull request whose new lines repeat other code. SonarQube raises no issue for these. */
  repeatedCode(project: string, pullRequest: number): Promise<RepeatedCode[]>;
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

  async newIssues(project: string, pullRequest: number): Promise<NewIssue[]> {
    const body = (await this.#get("/api/issues/search", {
      componentKeys: project,
      pullRequest: String(pullRequest),
      resolved: "false",
      ps: "100",
    })) as { issues?: { key?: string; component?: string; line?: number; rule?: string; message?: string }[] };
    return (body.issues ?? []).flatMap(({ key, component, line, rule, message }) =>
      key === undefined || component === undefined || line === undefined
        ? []
        : [{ key, file: component.slice(component.indexOf(":") + 1), line, message: `${message ?? ""} (${rule ?? "?"})` }],
    );
  }

  async repeatedCode(project: string, pullRequest: number): Promise<RepeatedCode[]> {
    const tree = (await this.#get("/api/measures/component_tree", {
      component: project,
      pullRequest: String(pullRequest),
      metricKeys: "new_duplicated_lines",
      qualifiers: "FIL,UTS",
      ps: "500",
    })) as { components?: { key: string; path?: string; measures?: { periods?: { value?: string }[] }[] }[] };
    const repeated: RepeatedCode[] = [];
    for (const { key, path, measures } of tree.components ?? []) {
      if (path === undefined || !(Number(measures?.[0]?.periods?.[0]?.value ?? 0) > 0)) continue;
      const shown = (await this.#get("/api/duplications/show", { key, pullRequest: String(pullRequest) })) as {
        duplications?: { blocks: { from: number; size: number; _ref?: string }[] }[];
        files?: Record<string, { key?: string }>;
      };
      const lines = new Set<number>();
      for (const { from, size, _ref } of (shown.duplications ?? []).flatMap((entry) => entry.blocks)) {
        if (shown.files?.[_ref ?? ""]?.key !== key) continue;
        for (let line = from; line < from + size; line += 1) lines.add(line);
      }
      repeated.push({ file: path, lines: [...lines].sort((a, b) => a - b) });
    }
    return repeated;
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
    if (status === "ERROR") {
      const gate = (await this.#get("/api/qualitygates/project_status", { projectKey: project, pullRequest: String(pullRequest) })) as {
        projectStatus?: { conditions?: Condition[] };
      };
      const failing = (gate.projectStatus?.conditions ?? []).filter((condition) => condition.status === "ERROR");
      const detail = ["quality gate failed", failing.map(explain).join("; ")].filter(Boolean).join(": ");
      return { ...reading("failed", detail), failing: failing.map((condition) => condition.metricKey ?? "?") };
    }
    return reading("unknown", `quality gate status is ${status ?? "missing"}`);
  }
}
