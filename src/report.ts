import type { Alarm, TargetState } from "./state.ts";

function having(target: TargetState, status: Alarm["status"]): Alarm[] {
  return target.alarms.filter((alarm) => alarm.status === status);
}

/** Text from a repository or a tool, made safe to show inside Markdown. */
export function inline(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/[\\`*_{}[\]<>|#@]/g, (character) => `\\${character}`);
}

export function pullRequestBody(target: TargetState, runId: string): string {
  const removed = having(target, "removed");
  const fixed = having(target, "fixed");
  const list = (alarms: readonly Alarm[], extra: (alarm: Alarm) => string): string =>
    alarms.length === 0 ? "None." : alarms.map((alarm) => `- ${inline(`${alarm.file}:${alarm.line}`)} (${alarm.kind})${extra(alarm)}`).join("\n");
  const broken = Object.keys(target.brokenChecks);
  const caveats = [
    ...(broken.length > 0 ? [`These checks already fail on untouched code and judged nothing: ${broken.join(", ")}.`] : []),
    ...(target.knownFailures.length > 0 ? [`${target.knownFailures.length} test files already fail on untouched code on this machine and were not counted.`] : []),
  ];
  return `Suppressed warnings that nothing needs any more, and real problems fixed behind the ones that did. Every edit was made by Tirion and checked by unsnooze without a model.

## Suppressions removed (${removed.length})

${list(removed, () => "")}

## Real problems fixed (${fixed.length})

${list(fixed, (alarm) => `: ${inline(alarm.reason ?? "")}\n  - Proof: ${inline(alarm.proof ?? "")}`)}
${caveats.length === 0 ? "" : `\n## Good to know\n\n${caveats.map((caveat) => `- ${caveat}`).join("\n")}\n`}
Please merge only after the SonarQube quality gate has passed on the last commit. unsnooze never merges.

Run ${runId}.
`;
}
