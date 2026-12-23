import assert from "node:assert/strict";
import { test } from "node:test";
import { composeMorning, toHtml, toMarkdown } from "../src/morning.ts";
import { pullRequestBody } from "../src/report.ts";
import { newRun, type Alarm, type RunState } from "../src/state.ts";

function alarm(n: number, status: Alarm["status"], extra: Partial<Alarm> = {}): Alarm {
  return { n, kind: "ts-ignore", file: `src/${n}.ts`, line: n, text: "// @ts-ignore", status, attempts: 0, ...extra };
}

function night(): RunState {
  const state = newRun(["aamithkishoretj/excalidraw"], new Date(2026, 11, 23, 4, 0, 0), 6);
  const [target] = state.targets;
  assert.ok(target);
  target.baseSha = "base";
  target.headSha = "head";
  target.pushedSha = "head";
  target.alarms = [
    alarm(1, "removed"),
    alarm(2, "removed"),
    alarm(3, "fixed", { reason: "wrong type", proof: "x.test.ts fails on the old code" }),
    alarm(4, "left", { reason: "<script>alert(1)</script> is deliberate. A second sentence." }),
    alarm(5, "pending"),
    alarm(6, "fixed", { reason: "A cast in `app-jotai.ts` solves it with no run-time change; I have not run the type checker on this.", proof: "types or comments only: the compiled code is unchanged, and all checks pass" }),
  ];
  target.rejections = [{ at: state.startedAt, alarms: [3], reasons: ["no test fails on the old code"] }];
  target.pullRequest = { number: 7, url: "https://github.com/aamithkishoretj/excalidraw/pull/7" };
  target.gate = { at: "", commit: "head", status: "failed", detail: "quality gate failed" };
  state.limits = [{ at: state.startedAt, limit: "five_hour", message: "5-hour limit reached", retryAt: state.startedAt, endedAt: new Date(2026, 11, 23, 5, 30, 0).toISOString() }];
  state.interruptions = [{ at: state.startedAt, step: "Fixer: removing", resumedAt: state.startedAt }];
  state.finishedAt = new Date(2026, 11, 23, 10, 4, 0).toISOString();
  return state;
}

test("every count in the report matches saved state", () => {
  const morning = composeMorning(night());
  const counts = Object.fromEntries(morning.sections.map((section) => [section.title, section.count]));
  assert.deepEqual(counts, {
    "Silent alarms switched off": 2,
    "Bugs fixed": 1,
    "Suppressions replaced by proper types": 1,
    "Turned away by the doorman": 1,
    "Left snoozed": 1,
    "Never finished": 1,
    "Crashes and resumes": 1,
    "Usage-limit waits": 1,
    "Needs you": 2,
  });
  assert.equal(morning.sections[0]?.title, "Needs you");
  assert.equal(morning.clock, "10:04");
  assert.match(morning.summary, /6 h 4 min\. 6 alarms found: 2 switched off, 1 bug fixed, 1 replaced by proper types, 1 left snoozed, 1 not finished/);
});

test("both formats are honest about the gate and safe to open", () => {
  const morning = composeMorning(night());
  const html = toHtml(morning);
  const markdown = toMarkdown(morning);
  for (const text of [html, markdown]) {
    assert.match(text, /quality gate failed\. Do not merge/i);
    assert.match(text, /excalidraw\/pull\/7/);
    assert.match(text, /tried again after 1 h 30 min/);
    assert.doesNotMatch(text, /(?<!\\)<script/);
  }
  assert.doesNotMatch(html, /<link|<img|src=/);
});

test("reasons are one sentence, without a model's remarks on checks it skipped", () => {
  const markdown = toMarkdown(composeMorning(night()));
  assert.match(markdown, /solves it with no run-time change\./);
  assert.doesNotMatch(markdown, /I have not run|second sentence/i);
  assert.match(markdown, /Not a bug: the compiled code is unchanged/);
  const body = pullRequestBody(night().targets[0] ?? assert.fail(), "r");
  assert.match(body, /## Bugs fixed \(1\)[\s\S]*## Suppressions replaced by proper types \(1\)/);
  assert.doesNotMatch(body, /I have not run/);
});

test("a gate result for an older commit is not reported as a pass", () => {
  const state = night();
  const [target] = state.targets;
  assert.ok(target);
  target.gate = { at: "", commit: "older", status: "passed", detail: "quality gate passed" };
  assert.match(toMarkdown(composeMorning(state)), /Do not merge until it passes/);
});

test("a run that died says so", () => {
  const state = night();
  delete state.finishedAt;
  state.step = "Doorman: checking";
  const markdown = toMarkdown(composeMorning(state));
  assert.match(markdown, /stopped before the end/);
  assert.match(markdown, /Doorman: checking/);
});
