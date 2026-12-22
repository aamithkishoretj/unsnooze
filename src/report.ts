import type { Alarm, TargetState } from "./state.ts";

function having(target: TargetState, status: Alarm["status"]): Alarm[] {
  return target.alarms.filter((alarm) => alarm.status === status);
}

/** Text from a repository or a tool, made safe to show inside Markdown. */
export function inline(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/[\\`*_{}[\]<>|#@]/g, (character) => `\\${character}`);
}

/** The doorman's words for a fix that leaves the compiled code exactly as it was. */
export const TYPES_ONLY = "types or comments only";

/** True when the running code changed and a test proved it. Everything else is a cleanup, not a bug fix. */
export function isBugFix(alarm: Alarm): boolean {
  return alarm.status === "fixed" && alarm.proof !== undefined && !alarm.proof.startsWith(TYPES_ONLY);
}

export function isTypeFix(alarm: Alarm): boolean {
  return alarm.status === "fixed" && !isBugFix(alarm);
}

/** The first sentence of a reason, without a model's remarks on checks it did not run: the doorman ran them. */
export function shortReason(text: string): string {
  const line = text
    .replace(/\s+/g, " ")
    .replace(/[;,]?\s*(?:(?:but|and|though|although) )?I (?:have not|haven't|did not|didn't|could not|couldn't) (?:run|verif|check)[^.;]*/gi, "")
    .trim();
  const first = /^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
  return first.length > 300 ? `${first.slice(0, 300)}...` : first;
}

export function pullRequestBody(target: TargetState, runId: string): string {
  const removed = having(target, "removed");
  const bugs = target.alarms.filter(isBugFix);
  const types = target.alarms.filter(isTypeFix);
  const list = (alarms: readonly Alarm[], extra: (alarm: Alarm) => string): string =>
    alarms.length === 0 ? "None." : alarms.map((alarm) => `- ${inline(`${alarm.file}:${alarm.line}`)} (${alarm.kind})${extra(alarm)}`).join("\n");
  const broken = Object.keys(target.brokenChecks);
  const caveats = [
    ...(broken.length > 0 ? [`These checks already fail on untouched code and judged nothing: ${broken.join(", ")}.`] : []),
    ...(target.knownFailures.length > 0 ? [`${target.knownFailures.length} test files already fail on untouched code on this machine and were not counted.`] : []),
  ];
  return `Suppressed warnings that nothing needs any more, and proper fixes for some that did. Every edit was made by Tirion and checked by unsnooze without a model.

## Suppressions removed (${removed.length})

${list(removed, () => "")}

## Bugs fixed (${bugs.length})

${list(bugs, (alarm) => `: ${inline(shortReason(alarm.reason ?? ""))}\n  - Proof: ${inline(alarm.proof ?? "")}`)}

## Suppressions replaced by proper types (${types.length})

The compiled code is unchanged.

${list(types, (alarm) => `: ${inline(shortReason(alarm.reason ?? ""))}`)}
${caveats.length === 0 ? "" : `\n## Good to know\n\n${caveats.map((caveat) => `- ${caveat}`).join("\n")}\n`}
Please merge only after the SonarQube quality gate has passed on the last commit. unsnooze never merges.

Run ${runId}.
`;
}
