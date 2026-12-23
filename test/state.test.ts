import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AlreadyRunningError, takeLock } from "../src/lock.ts";
import { hideHome, localTimestamp, NightLog } from "../src/log.ts";
import { newRun, RunStore } from "../src/state.ts";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "unsnooze-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("an unfinished run is found again with everything that was saved", (t) => {
  const dir = tempDir(t);
  const store = RunStore.create(dir, newRun(["aamithkishoretj/excalidraw"], new Date(2026, 11, 23, 4, 0, 0), 6));
  assert.equal(store.state.runId, "20261223-040000");
  store.state.step = "trial 3";
  store.save();
  assert.deepEqual(RunStore.unfinished(dir)?.state, store.state);
  store.state.finishedAt = new Date().toISOString();
  store.save();
  assert.equal(RunStore.unfinished(dir), undefined);
  assert.deepEqual(RunStore.list(dir), ["20261223-040000"]);
});

test("a state file from another version is refused, not guessed at", (t) => {
  const dir = tempDir(t);
  const store = RunStore.create(dir, newRun([], new Date(2026, 0, 1), 1));
  writeFileSync(join(store.dir, "state.json"), JSON.stringify({ ...store.state, version: 2 }));
  assert.throws(() => RunStore.open(dir, store.state.runId), /not a run this version can read/);
  assert.throws(() => RunStore.open(dir, "../elsewhere"), /not a run id/);
});

test("log entries are single timestamped lines", (t) => {
  const log = new NightLog(tempDir(t), () => undefined);
  log.handoff("Listener", "Triage", "alarm 37 of 126 is ringing");
  log.say("Doorman", "rejected:\n  tests fail\r\n  twice");
  const [first, second, rest] = readFileSync(log.path, "utf8").split("\n");
  assert.match(first ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d {2}Listener -> Triage: alarm 37 of 126 is ringing$/);
  assert.match(second ?? "", /Doorman: rejected: \| tests fail \| twice$/);
  assert.equal(rest, "");
  const now = new Date(2026, 11, 23, 4, 0, 0);
  assert.equal(new Date(localTimestamp(now)).getTime(), now.getTime());
});

test("the home folder never reaches a log or report", () => {
  const home = "C:\\Users\\ada";
  assert.equal(hideHome("at C:\\Users\\ada\\x, C:/Users/ada/x and C:\\\\Users\\\\ada\\\\x", home), "at ~\\x, ~/x and ~\\\\x");
});

test("a second instance is refused until the first lets go", async (t) => {
  const name = tempDir(t);
  const lock = await takeLock(name);
  await assert.rejects(takeLock(name), AlreadyRunningError);
  await lock.release();
  await (await takeLock(name)).release();
});

test("a killed process leaves no stale lock", async (t) => {
  const name = tempDir(t);
  const module = new URL("../src/lock.ts", import.meta.url).href;
  const code = `import { takeLock } from ${JSON.stringify(module)}; await takeLock(${JSON.stringify(name)}); console.log("held"); setInterval(() => {}, 1000);`;
  const holder = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "ignore"] });
  await once(holder.stdout, "data");
  await assert.rejects(takeLock(name), AlreadyRunningError);
  holder.kill("SIGKILL");
  await once(holder, "exit");
  await (await takeLock(name)).release();
});
