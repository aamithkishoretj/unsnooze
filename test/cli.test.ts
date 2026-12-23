import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { newRun, RunStore } from "../src/state.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const CONFIG = JSON.stringify({
  stayOnDuty: false,
  targets: [{ repo: "aamithkishoretj/sample", baseBranch: "master", sonarProject: "sample", install: ["node", "-v"], lockfile: "package-lock.json" }],
});

/** An empty place to start unsnooze in, next to files it must not reach. */
function startFolder(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "unsnooze-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const cwd = join(root, "here");
  mkdirSync(cwd);
  mkdirSync(join(root, "here-too"));
  for (const path of ["outside.json", "here-too/config.json", "here/unsnooze.config.json"]) writeFileSync(join(root, path), CONFIG);
  return cwd;
}

/** Runs the command line. With `message`, it also plays the supervisor and sends it. */
async function cli(cwd: string, args: string[], message?: string): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd,
    stdio: message === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  if (message !== undefined) child.send(message);
  const [code] = (await once(child, "close")) as [number | null];
  return { code, output };
}

test("a config outside the start folder is refused, also by a look-alike folder or an absolute path", async (t) => {
  const cwd = startFolder(t);
  for (const path of ["../outside.json", "../here-too/config.json", join(cwd, "..", "outside.json"), "sub/../../outside.json"]) {
    const { code, output } = await cli(cwd, ["report", "--config", path]);
    assert.equal(code, 1, path);
    assert.match(output, /must be inside the folder/, path);
  }
  // The same content inside the folder is read: the command gets as far as looking for a run.
  assert.match((await cli(cwd, ["report", "--config", join(cwd, "unsnooze.config.json")])).output, /no run to report on yet/);
});

test("only an exact run id is accepted", async (t) => {
  const cwd = startFolder(t);
  for (const id of ["../20261223-040000", "20261223-040000/..", "20261223-040000x", "20261223", cwd]) {
    const { code, output } = await cli(cwd, ["report", "--run", id]);
    assert.equal(code, 1, id);
    assert.match(output, /not a run id/, id);
  }
});

test("the worker takes no folder from the command line, and only a run folder from its supervisor", async (t) => {
  const cwd = startFolder(t);
  const byHand = await cli(cwd, ["work", join(cwd, "runs", "20261223-040000")]);
  assert.equal(byHand.code, 1);
  assert.match(byHand.output, /started by unsnooze itself/);
  const wrongFolder = await cli(cwd, ["work"], join(cwd, "..", "here-too"));
  assert.equal(wrongFolder.code, 1);
  assert.match(wrongFolder.output, /not a run id/);
});

test("the worker finishes the run its supervisor names", async (t) => {
  const cwd = startFolder(t);
  const state = newRun(["aamithkishoretj/sample"], new Date(), 1);
  // Its only target is done, so all that is left is the report: no Tirion, no network.
  for (const target of state.targets) target.status = "finished";
  const store = RunStore.create(join(cwd, "runs"), state);
  writeFileSync(join(store.dir, "config.json"), CONFIG);
  const { code, output } = await cli(cwd, ["work"], store.dir);
  assert.equal(code, 0, output);
  assert.ok(existsSync(join(store.dir, "morning-report.html")));
  assert.notEqual(RunStore.open(join(cwd, "runs"), state.runId).state.finishedAt, undefined);
});
