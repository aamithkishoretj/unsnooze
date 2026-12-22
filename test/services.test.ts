import assert from "node:assert/strict";
import { test } from "node:test";
import { GhCli } from "../src/github.ts";
import { ForbiddenRepoError } from "../src/owner-guard.ts";
import type { RunResult } from "../src/process.ts";
import { PublicSonar } from "../src/sonar.ts";

function ok(stdout = ""): RunResult {
  return { code: 0, stdout, stderr: "", timedOut: false, durationMs: 1 };
}

test("GitHub writes to upstream repos are refused before any command starts", async () => {
  const calls: string[][] = [];
  const github = new GhCli((argv) => {
    calls.push([...argv]);
    return Promise.resolve(ok("[]"));
  });
  const upstream = "excalidraw/excalidraw";
  await assert.rejects(github.push(upstream, ".", "abc", "unsnooze/1"), ForbiddenRepoError);
  await assert.rejects(github.createDraft({ repo: upstream, branch: "unsnooze/1", base: "master", title: "t", body: "b" }), ForbiddenRepoError);
  await assert.rejects(github.updateBody(upstream, 1, "b"), ForbiddenRepoError);
  await assert.rejects(github.markReady(upstream, 1), ForbiddenRepoError);
  await assert.rejects(github.find(upstream, "unsnooze/1"), ForbiddenRepoError);
  await assert.rejects(github.push("aamithkishoretj/excalidraw", ".", "abc", "master"), /refused to push/);
  assert.deepEqual(calls, []);
});

test("a pull request names the fork as its repo and as its head", async () => {
  let seen: readonly string[] = [];
  const github = new GhCli((argv) => {
    seen = argv;
    return Promise.resolve(ok());
  });
  await github.createDraft({ repo: "aamithkishoretj/excalidraw", branch: "unsnooze/1", base: "master", title: "t", body: "b" });
  assert.equal(seen[seen.indexOf("--repo") + 1], "aamithkishoretj/excalidraw");
  assert.equal(seen[seen.indexOf("--head") + 1], "aamithkishoretj:unsnooze/1");
  assert.ok(seen.includes("--draft"));
});

test("the gate only counts for the exact commit", async () => {
  const pullRequests = [
    { key: "7", status: { qualityGateStatus: "OK" }, commit: { sha: "new" } },
    { key: "8", status: { qualityGateStatus: "ERROR" }, commit: { sha: "new" } },
  ];
  const sonar = new PublicSonar(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ pullRequests }) }));
  assert.equal((await sonar.gate("p", 7, "new")).status, "passed");
  assert.equal((await sonar.gate("p", 7, "newer")).status, "unknown");
  assert.equal((await sonar.gate("p", 8, "new")).status, "failed");
  assert.equal((await sonar.gate("p", 9, "new")).status, "unknown");
});

test("a project SonarQube never analyzed is told apart from a slow analysis", async () => {
  const answer = (total: number): PublicSonar =>
    new PublicSonar((url) => {
      const body = url.includes("project_analyses") ? { paging: { total } } : { pullRequests: [] };
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    });
  const never = await answer(0).gate("p", 1, "new");
  assert.equal(never.status, "not-analyzed");
  assert.match(never.detail, /SonarQube has not analyzed this/);
  assert.equal((await answer(3).gate("p", 1, "new")).status, "unknown");
});

test("open issues are read for one file, without a token", async () => {
  let url = "";
  const sonar = new PublicSonar((address) => {
    url = address;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ issues: [{ line: 3, rule: "ts:S1", severity: "MAJOR", message: "Fix me" }] }) });
  });
  assert.deepEqual(await sonar.issues("proj", "src/a b.ts"), ["line 3: Fix me (ts:S1, MAJOR)"]);
  assert.equal(new URL(url).searchParams.get("componentKeys"), "proj:src/a b.ts");
});
