import { runProcess, type RunOptions, type RunResult } from "./process.ts";

export type TirionRole = "triage" | "fixer";

export interface TirionRequest {
  readonly role: TirionRole;
  readonly prompt: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  /** Low for removal batches. Left out, Tirion uses its default. */
  readonly effort?: "low";
}

export type LimitKind = "five_hour" | "weekly" | "extra_usage" | "billed_past_plan" | "unknown";

export type TirionOutcome =
  | { readonly kind: "ok"; readonly text: string }
  /** The plan is used up. Never counts as an attempt. `resetAt` is epoch milliseconds, or null when not given. */
  | { readonly kind: "limit"; readonly limit: LimitKind; readonly resetAt: number | null; readonly message: string }
  /** Tirion or its provider did not work. Retried later, and never counts as an attempt. */
  | { readonly kind: "unavailable"; readonly message: string }
  /** Tirion worked but did not finish the job. Counts as an attempt. */
  | { readonly kind: "failed"; readonly reason: string; readonly message: string };

export type ProcessRunner = (argv: readonly string[], options: RunOptions) => Promise<RunResult>;

/** Time for Tirion to stop by itself at its own --timeout before the process tree is killed. */
const STOP_GRACE_MS = 30_000;

export function tirionArgs(request: Omit<TirionRequest, "prompt" | "cwd">): string[] {
  const role =
    request.role === "triage"
      ? ["--mode", "ask"]
      : ["--mode", "build", "--access", "workspace", "--deny-tool", "shell"];
  return [
    ...role,
    "--prompt-permission-mode", "fail-on-ask",
    "--allow-network=deny",
    "--no-subagents",
    "--no-memory-auto-save",
    ...(request.effort === undefined ? [] : ["--reasoning-effort", request.effort]),
    "--timeout", String(Math.max(1, Math.ceil(request.timeoutMs / 1000))),
    "--format", "result-json",
    "--prompt", "-",
  ];
}

type Json = Readonly<Record<string, unknown>>;

function asObject(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function parseResult(stdout: string): Json | undefined {
  try {
    return asObject(JSON.parse(stdout));
  } catch {
    return undefined;
  }
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(strings);
  return [];
}

const UNIT_MS: Readonly<Record<string, number>> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

const UNIT = /^(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])$/;
/** A reset time is short. Whatever follows it is not read. */
const RESET_LENGTH = 80;

/** Adds up a time span at the start of a text, such as "2h 13m" or "3 days and 4 hours". */
function leadingSpanMs(text: string): number {
  const words = (text.slice(0, RESET_LENGTH).toLowerCase().match(/\d{1,6}|[a-z]{1,10}|[^\s,]/g) ?? []).filter((word) => word !== "and");
  let total = 0;
  for (let i = 0; i + 1 < words.length; i += 2) {
    const [amount = "", unit = ""] = words.slice(i, i + 2);
    if (!/^\d+$/.test(amount) || !UNIT.test(unit)) break;
    total += Number(amount) * (UNIT_MS[unit.charAt(0)] ?? 0);
  }
  return total;
}

/** Reads "resets in 2h 13m" or "resets in 3 days 4 hours". */
export function parseReset(message: string, now: number): number | null {
  const total = message.split(/resets in /i).slice(1).map(leadingSpanMs).find((ms) => ms > 0);
  return total === undefined ? null : now + total;
}

export function detectLimit(message: string): LimitKind | undefined {
  if (/billed past your plan/i.test(message)) return "billed_past_plan";
  if (/extra usage limit (?:is )?reached/i.test(message)) return "extra_usage";
  if (/weekly limit (?:is )?reached/i.test(message)) return "weekly";
  if (/(?:5|five)[- ]hour limit (?:is )?reached/i.test(message)) return "five_hour";
  if (/quota exhausted|out of quota|usage limit (?:is )?reached|plan's limit is reached/i.test(message)) return "unknown";
  return undefined;
}

/** True when any of the session's estimated cost was not covered by the plan. */
function billedPastPlan(result: Json): boolean {
  const session = asObject(asObject(result.usage)?.session);
  const estimated = session?.estimated_usd_micros;
  const covered = session?.subscription_covered_usd_micros;
  if (typeof estimated !== "number" && typeof covered !== "number") return false;
  return (typeof estimated === "number" ? estimated : 0) !== (typeof covered === "number" ? covered : 0);
}

function shorten(message: string): string {
  const line = message.replace(/\s+/g, " ").trim();
  return line.length > 500 ? `${line.slice(0, 500)}...` : line;
}

/** Judges a finished run by exit_classification, never by the exit code alone. */
export function interpretTirion(run: RunResult, now: number): TirionOutcome {
  if (run.startError !== undefined) return { kind: "unavailable", message: `could not start tirion: ${run.startError}` };
  const result = parseResult(run.stdout);
  const classification = result?.exit_classification;

  if (result !== undefined && billedPastPlan(result)) {
    return { kind: "limit", limit: "billed_past_plan", resetAt: null, message: "a response was billed past the plan" };
  }

  const text = typeof result?.final_text === "string" ? result.final_text : "";
  if (classification === "success") {
    // Tirion's own notices only: the model's answer may quote any words it likes.
    if (detectLimit(run.stderr) === "billed_past_plan") {
      return { kind: "limit", limit: "billed_past_plan", resetAt: null, message: "a response was billed past the plan" };
    }
    const status = asObject(result?.outcome)?.status;
    if (status === undefined || status === "completed") return { kind: "ok", text };
    return { kind: "failed", reason: "incomplete", message: `outcome ${shorten(strings(status).join(" "))}` };
  }

  const notices = [
    ...strings(result === undefined ? run.stdout : { ...result, final_text: undefined }),
    run.stderr,
  ].join("\n");
  const limit = detectLimit(notices);
  if (limit !== undefined) {
    const line = notices.split("\n").find((candidate) => detectLimit(candidate) !== undefined) ?? notices;
    return { kind: "limit", limit, resetAt: parseReset(notices, now), message: shorten(line) };
  }
  if (run.timedOut) return { kind: "failed", reason: "timeout", message: "stopped at the time limit" };

  const error = result?.error;
  const detail = shorten(strings(error).join(" ") || run.stderr || `exit code ${String(run.code)}`);
  switch (classification) {
    case "permission_fail":
    case "incomplete":
    case "structured_output_invalid":
      return { kind: "failed", reason: classification, message: detail };
    case "cancelled":
      // Exit 143 is Tirion's own --timeout; anything else is an interruption from outside.
      return run.code === 143
        ? { kind: "failed", reason: "timeout", message: "stopped at the time limit" }
        : { kind: "unavailable", message: detail };
    case "budget_cap":
      return { kind: "limit", limit: "billed_past_plan", resetAt: null, message: "the spend cap stopped the run" };
    default:
      return { kind: "unavailable", message: detail };
  }
}

export async function runTirion(
  request: TirionRequest,
  run: ProcessRunner = runProcess,
  command: readonly string[] = ["tirion"],
): Promise<TirionOutcome> {
  const result = await run([...command, ...tirionArgs(request)], {
    cwd: request.cwd,
    timeoutMs: request.timeoutMs + STOP_GRACE_MS,
    input: request.prompt,
    // Work the plan covers ignores the cap. Anything billed beyond it hits the cap at once.
    env: { TIRION_SESSION_COST_CAP_USD: "0.01" },
  });
  return interpretTirion(result, Date.now());
}
