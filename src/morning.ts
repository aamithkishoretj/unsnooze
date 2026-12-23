import { join } from "node:path";
import { writeFileAtomic } from "./atomic-file.ts";
import { hideHome } from "./log.ts";
import { openAlarms } from "./night.ts";
import { inline, isBugFix, isIssueFix, isTypeFix, shortReason } from "./report.ts";
import type { Alarm, RunState, RunStore, TargetState } from "./state.ts";

/**
 * The morning caller. Every number and name comes from saved state, and every joke is fixed text:
 * no model has a say in this report.
 */

interface Item {
  readonly text: string;
  readonly href?: string;
  /** Smaller lines under the item. */
  readonly notes?: readonly string[];
}

interface Section {
  readonly title: string;
  readonly count: number;
  /** Said when there is nothing to list. */
  readonly empty: string;
  readonly items: readonly Item[];
}

export interface Morning {
  readonly clock: string;
  readonly greeting: string;
  readonly summary: string;
  readonly sections: readonly Section[];
}

function time(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "?" : `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function duration(fromIso: string, toIso: string): string {
  const minutes = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function where(target: TargetState, alarm: Alarm): Item {
  const path = alarm.file.split("/").map(encodeURIComponent).join("/");
  // SonarQube reads the crew's own commits. Everything else was numbered on the untouched code.
  const commit = alarm.kind === "sonar-issue" ? target.headSha : target.baseSha;
  return {
    text: `${target.repo.split("/")[1] ?? target.repo}: ${alarm.file}:${alarm.line} (${alarm.kind})`,
    ...(commit === undefined ? {} : { href: `https://github.com/${target.repo}/blob/${commit}/${path}#L${alarm.line}` }),
  };
}

function each(state: RunState, pick: (target: TargetState) => readonly Item[]): Item[] {
  return state.targets.flatMap((target) => pick(target));
}

/** One line per reason, with the alarms it covers underneath. */
function byReason(target: TargetState, alarms: readonly Alarm[]): Item[] {
  const groups = new Map<string, Alarm[]>();
  for (const alarm of alarms) {
    const reason = shortReason(alarm.reason ?? "no reason was saved");
    groups.set(reason, [...(groups.get(reason) ?? []), alarm]);
  }
  return [...groups]
    .sort(([, a], [, b]) => b.length - a.length)
    .map(([reason, group]) => ({
      text: `${target.repo.split("/")[1] ?? target.repo}: ${plural(group.length, "alarm")}: ${reason}`,
      notes: group.map((alarm) => `${alarm.file}:${alarm.line} (${alarm.kind})`),
    }));
}

/** Which conditions fail, and what the crew could not solve about them. */
function gateNotes(target: TargetState, status: string | undefined): string[] {
  const detail = target.gate?.detail ?? "the gate was never read";
  if (status === "passed") return [];
  if (status !== "failed") return [`Last answer: ${detail}`];
  const left = target.alarms.filter((alarm) => alarm.kind === "sonar-issue" && alarm.status === "left" && alarm.commit === undefined);
  return [detail, ...left.map((alarm) => `${alarm.file}:${alarm.line} ${alarm.text}. Left because: ${shortReason(alarm.reason ?? "")}`)];
}

function needsYou(state: RunState, target: TargetState): Item[] {
  const items: Item[] = [];
  const { pullRequest, gate } = target;
  if (pullRequest !== undefined) {
    const current = gate !== undefined && gate.commit === target.headSha ? gate : undefined;
    const text =
      current?.status === "passed"
        ? "The quality gate passed. Review this pull request and merge it if you agree"
        : current?.status === "failed"
          ? "The quality gate failed. Do not merge this one yet; see what SonarQube found"
          : `SonarQube has not analyzed this, so the quality gate has not passed. It stays a draft. Do not merge until it passes`;
    items.push({
      text: `${text}: ${target.repo} #${pullRequest.number}`,
      href: pullRequest.url,
      notes: gateNotes(target, current?.status),
    });
  }
  if (target.headSha !== undefined && target.headSha !== target.baseSha && target.headSha !== target.pushedSha) {
    items.push({ text: `${target.repo} has commits that never reached GitHub. They are on the local branch ${target.branch}` });
  }
  for (const problem of target.problems) items.push({ text: `${target.repo}: ${problem}` });
  if (state.finishedAt === undefined) return items;
  const open = openAlarms(target).length;
  if (open > 0) items.push({ text: `${target.repo}: ${plural(open, "alarm")} not finished. Another night will have to deal with them` });
  return items;
}

export function composeMorning(state: RunState): Morning {
  const all = state.targets.flatMap((target) => target.alarms);
  const withStatus = (status: Alarm["status"]): number => all.filter((alarm) => alarm.status === status).length;
  const removed = withStatus("removed");
  const bugs = all.filter(isBugFix).length;
  const types = all.filter(isTypeFix).length;
  const left = withStatus("left");
  const issues = all.filter(isIssueFix).length;
  const open = all.length - removed - bugs - types - issues - left;
  const duty = state.duty ?? [];
  const end = state.finishedAt ?? state.savedAt;
  const waits = state.limits.filter((limit) => limit.limit !== "provider");
  const outages = state.limits.filter((limit) => limit.limit === "provider");
  const rejections = state.targets.reduce((sum, target) => sum + target.rejections.length, 0);

  const greeting =
    state.finishedAt === undefined
      ? "The night shift stopped before the end. This is what it had saved."
      : removed + bugs + types + issues === 0
        ? "Good morning. Nobody switched anything off, but everybody was very busy."
        : "Good morning. Some of these alarms had been ringing for nobody.";
  const sections: Section[] = [
    {
      title: "Silent alarms switched off",
      count: removed,
      empty: "None. Every alarm still had an opinion, or never got its turn.",
      items: each(state, (target) => target.alarms.filter((alarm) => alarm.status === "removed").map((alarm) => where(target, alarm))),
    },
    {
      title: "Bugs fixed",
      count: bugs,
      empty: "None. Nobody caught a real burglar tonight.",
      items: each(state, (target) =>
        target.alarms.filter(isBugFix).map((alarm) => ({ ...where(target, alarm), notes: [shortReason(alarm.reason ?? ""), `Proof: ${alarm.proof ?? ""}`].filter(Boolean) })),
      ),
    },
    {
      title: "Suppressions replaced by proper types",
      count: types,
      empty: "None.",
      items: each(state, (target) =>
        target.alarms.filter(isTypeFix).map((alarm) => ({
          ...where(target, alarm),
          notes: [shortReason(alarm.reason ?? ""), "Not a bug: the compiled code is unchanged. The repo's working checks pass without the suppression."].filter(Boolean),
        })),
      ),
    },
    ...(issues === 0
      ? []
      : [
          {
            title: "SonarQube issues fixed",
            count: issues,
            empty: "",
            items: each(state, (target) =>
              target.alarms.filter(isIssueFix).map((alarm) => ({ ...where(target, alarm), notes: [alarm.text, shortReason(alarm.reason ?? ""), `Proof: ${alarm.proof ?? ""}`] })),
            ),
          },
        ]),
    {
      title: "Turned away by the doorman",
      count: rejections,
      empty: "Nobody. Either everyone behaved or nobody came.",
      items: each(state, (target) =>
        target.rejections.map((rejection) => ({
          text: `${time(rejection.at)} ${target.repo.split("/")[1] ?? target.repo}, alarm ${rejection.alarms.join(", ")}`,
          notes: rejection.reasons.map(shortReason),
        })),
      ),
    },
    {
      title: "Left snoozed",
      count: left,
      empty: "None.",
      items: each(state, (target) => byReason(target, target.alarms.filter((alarm) => alarm.status === "left"))),
    },
    {
      title: "Never finished",
      count: open,
      empty: "None. Every alarm got an answer.",
      items: each(state, (target) => {
        const waiting = openAlarms(target);
        const words = { pending: "never tried", quiet: "silent, but not removed yet", ringing: "ringing, waiting for triage", "to-fix": "waiting for a fix" } as const;
        return (Object.keys(words) as (keyof typeof words)[]).flatMap((status) => {
          const alarms = waiting.filter((alarm) => alarm.status === status);
          if (alarms.length === 0) return [];
          return [{ text: `${target.repo.split("/")[1] ?? target.repo}: ${plural(alarms.length, "alarm")} ${words[status]}`, notes: alarms.map((alarm) => `${alarm.file}:${alarm.line} (${alarm.kind})`) }];
        });
      }),
    },
    {
      title: "Crashes and resumes",
      count: state.interruptions.length,
      empty: "None. The night shift stayed on its feet.",
      items: state.interruptions.map((stop) => ({ text: `Last saved ${time(stop.at)}, back at ${time(stop.resumedAt)}, during: ${stop.step}` })),
    },
    {
      title: "Usage-limit waits",
      count: waits.length,
      empty: "None. The plan lasted all night.",
      items: waits.map((limit) => ({
        text: `${time(limit.at)} ${limit.limit.replaceAll("_", " ")}: ${limit.endedAt === undefined ? "still waiting at the end" : `tried again after ${duration(limit.at, limit.endedAt)}`}`,
        notes: [limit.message],
      })),
    },
    ...(duty.length === 0
      ? []
      : [
          {
            title: state.followUp === true ? "Follow-up rounds" : "Duty rounds after the work was done",
            count: duty.length,
            empty: "",
            items: [{ text: state.followUp === true ? "SonarQube's answer, and what the crew did with it" : "One look at SonarQube and at failed calls every 15 minutes", notes: duty.map((round) => `${time(round.at)} ${round.found}`) }],
          },
        ]),
    ...(outages.length === 0
      ? []
      : [
          {
            title: "Times Tirion did not answer",
            count: outages.length,
            empty: "",
            items: outages.map((outage) => ({ text: time(outage.at), notes: [outage.message] })),
          },
        ]),
  ];
  const requests = each(state, (target) => needsYou(state, target));
  if (state.finishedAt === undefined) {
    requests.unshift({ text: `The run stopped at "${state.step ?? "between steps"}". Start unsnooze again to resume it` });
  }
  sections.unshift({ title: "Needs you", count: requests.length, empty: "Nothing. Go back to sleep.", items: requests });
  return {
    clock: time(end),
    greeting,
    summary: `Run ${state.runId}, ${duration(state.startedAt, end)}. ${plural(all.length, "alarm")} found: ${removed} switched off, ${plural(bugs, "bug")} fixed, ${types} replaced by proper types, ${issues === 0 ? "" : `${plural(issues, "SonarQube issue")} fixed, `}${left} left snoozed, ${open} not finished.`,
    sections,
  };
}

export function toMarkdown(morning: Morning): string {
  const sections = morning.sections.map((section) => {
    const items = section.items.map((item) => {
      const text = item.href === undefined ? inline(item.text) : `[${inline(item.text)}](${item.href})`;
      return [`- ${text}`, ...(item.notes ?? []).map((note) => `  - ${inline(note)}`)].join("\n");
    });
    return `## ${section.title} (${section.count})\n\n${items.length === 0 ? section.empty : items.join("\n")}`;
  });
  return `# ${morning.clock} Wake up\n\n${morning.greeting}\n\n${inline(morning.summary)}\n\n${sections.join("\n\n")}\n`;
}

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

const STYLE = `
:root { color-scheme: dark; --glow: #ffb454; --ink: #f4ead8; --dim: #b9a98f; --case: #2b2119; --line: #4a3a2b; }
* { box-sizing: border-box; }
body { margin: 0; background: linear-gradient(#0d1222, #3a2540 45rem, #7a3f3a 90rem) no-repeat #7a3f3a; background-size: 100% 100%; color: var(--ink); font: 1rem/1.55 system-ui, sans-serif; }
main { max-width: 46rem; margin: 0 auto; padding: 4.5rem 1rem 3rem; }
.clock { position: relative; background: var(--case); border: 0.4rem solid #5b4632; border-radius: 2rem; padding: 1.5rem; text-align: center; box-shadow: 0 1rem 3rem #0008; }
.clock::before, .clock::after { content: ""; position: absolute; top: -2.6rem; width: 5rem; height: 2.4rem; background: #c98a3b; border-radius: 5rem 5rem 0 0; }
.clock::before { left: 14%; transform: rotate(-12deg); }
.clock::after { right: 14%; transform: rotate(12deg); }
h1 { margin: 0; font: 700 clamp(4rem, 20vw, 8rem)/1 ui-monospace, Consolas, monospace; color: var(--glow); text-shadow: 0 0 1.5rem #ff9d2a99; }
.clock p { margin: 0.75rem 0 0; }
.summary { color: var(--dim); }
section { margin-top: 1rem; padding: 1rem 1.25rem; background: #1b1512e6; border: 1px solid var(--line); border-radius: 0.9rem; }
section.you { border-color: var(--glow); }
h2 { display: flex; justify-content: space-between; gap: 1rem; margin: 0 0 0.5rem; font-size: 1.1rem; }
h2 span { color: var(--glow); font-family: ui-monospace, Consolas, monospace; }
ul { margin: 0; padding-left: 1.2rem; }
li { overflow-wrap: anywhere; }
li ul, section > p { color: var(--dim); }
section > p { margin: 0; }
a { color: var(--glow); }
summary { cursor: pointer; }
`;

export function toHtml(morning: Morning): string {
  const sections = morning.sections.map((section) => {
    const items = section.items.map((item) => {
      const text = item.href === undefined ? escape(item.text) : `<a href="${escape(item.href)}">${escape(item.text)}</a>`;
      const notes = (item.notes ?? []).map((note) => `<li>${escape(note)}</li>`).join("");
      if (notes === "") return `<li>${text}</li>`;
      // Long lists stay folded so the page stays short.
      return (item.notes?.length ?? 0) > 3 ? `<li><details><summary>${text}</summary><ul>${notes}</ul></details></li>` : `<li>${text}<ul>${notes}</ul></li>`;
    });
    const body = items.length === 0 ? `<p>${escape(section.empty)}</p>` : `<ul>${items.join("\n")}</ul>`;
    return `<section${section.title === "Needs you" ? ' class="you"' : ""}><h2>${escape(section.title)} <span>${section.count}</span></h2>${body}</section>`;
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(morning.clock)} Wake up: unsnooze</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header class="clock"><h1>${escape(morning.clock)}</h1><p>${escape(morning.greeting)}</p><p class="summary">${escape(morning.summary)}</p></header>
${sections.join("\n")}
</main>
</body>
</html>
`;
}

/** Writes both reports next to the run's state and returns the HTML file's path. */
export function writeMorningReport(store: Pick<RunStore, "dir" | "state">): string {
  const morning = composeMorning(store.state);
  const path = join(store.dir, "morning-report.html");
  writeFileAtomic(join(store.dir, "morning-report.md"), hideHome(toMarkdown(morning)));
  writeFileAtomic(path, hideHome(toHtml(morning)));
  return path;
}
