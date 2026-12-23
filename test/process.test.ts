import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runProcess, subprocessEnv } from "../src/process.ts";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(what: string, condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return;
    await sleep(100);
  }
  assert.fail(`gave up waiting: ${what}`);
}

// Starts a grandchild that never ends, and writes the grandchild's pid to the file given as argument.
const HANGING_TREE = `
  const { spawn } = require("node:child_process");
  const { writeFileSync } = require("node:fs");
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(process.argv[1], String(grandchild.pid));
  setInterval(() => {}, 1000);
`;

test("arguments and input arrive untouched by any shell", async () => {
  const tricky = ['a "quoted" word', "$HOME %PATH% `id`", "x && y | z", ""];
  const script = "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.stringify([process.argv.slice(1),s])))";
  const result = await runProcess([process.execPath, "-e", script, ...tricky], {
    cwd: tmpdir(),
    timeoutMs: 20_000,
    input: "line one\nline two — ok",
  });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), [tricky, "line one\nline two — ok"]);
});

test("exit codes are reported, and a missing command is a start error", async () => {
  const failed = await runProcess([process.execPath, "-e", "process.exit(75)"], { cwd: tmpdir(), timeoutMs: 20_000 });
  assert.equal(failed.code, 75);
  const missing = await runProcess(["unsnooze-no-such-command"], { cwd: tmpdir(), timeoutMs: 20_000 });
  assert.match(missing.startError ?? "", /ENOENT/);
  assert.equal(missing.code, null);
});

test("a timeout stops the whole process tree", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "unsnooze-process-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "pid");
  const result = await runProcess([process.execPath, "-e", HANGING_TREE, pidFile], { cwd: tmpdir(), timeoutMs: 2_500 });
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
  const pid = Number(readFileSync(pidFile, "utf8"));
  await waitUntil("the grandchild stops", () => !isAlive(pid));
});

test("killing unsnooze takes its running command down too", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "unsnooze-process-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "pid");
  const caller = join(dir, "caller.mjs");
  const module = new URL("../src/process.ts", import.meta.url).href;
  writeFileSync(
    caller,
    `import { runProcess } from ${JSON.stringify(module)};\n` +
      `await runProcess([process.execPath, "-e", ${JSON.stringify(HANGING_TREE)}, ${JSON.stringify(pidFile)}], { cwd: ${JSON.stringify(tmpdir())}, timeoutMs: 600000 });\n`,
  );
  const parent = spawn(process.execPath, [caller], { stdio: "ignore" });
  await waitUntil("the grandchild starts", () => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.equal(isAlive(pid), true);
  parent.kill("SIGKILL");
  await waitUntil("the grandchild stops", () => !isAlive(pid));
});

test("a folder can be put first on PATH, on Windows and Linux", () => {
  assert.deepEqual(subprocessEnv({}, { Path: "C:\\a;C:\\b" }, "C:\\node", true), { PATH: "C:\\node;C:\\a;C:\\b" });
  assert.deepEqual(subprocessEnv({ PATH: "C:\\c" }, { Path: "C:\\a" }, "C:\\node", true), { PATH: "C:\\node;C:\\c" });
  assert.deepEqual(subprocessEnv({}, { PATH: "/usr/bin:/bin" }, "/opt/node/bin", false), { PATH: "/opt/node/bin:/usr/bin:/bin" });
  assert.deepEqual(subprocessEnv({}, {}, "/opt/node/bin", false), { PATH: "/opt/node/bin" });
});

test("tokens and API keys never reach a subprocess", () => {
  const source = { PATH: "/bin", Path: "C:\\bin", SONAR_TOKEN: "s", GH_TOKEN: "g", ANTHROPIC_API_KEY: "a", NODE_OPTIONS: "--require x" };
  const env = subprocessEnv({ CI: "true", SONAR_TOKEN: "s", Anthropic_Api_Key: "a" }, source);
  assert.deepEqual(env, { PATH: "/bin", Path: "C:\\bin", CI: "true" });
});
