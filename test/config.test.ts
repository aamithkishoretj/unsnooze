import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig, parseConfig, resolveCommand } from "../src/config.ts";
import { ForbiddenRepoError } from "../src/owner-guard.ts";

const TARGET = {
  repo: "aamithkishoretj/excalidraw",
  baseBranch: "master",
  sonarProject: "p",
  install: ["npm", "ci"],
  lockfile: "package-lock.json",
};

test("the shipped config lists both forks in order", () => {
  const config = loadConfig(fileURLToPath(new URL("../unsnooze.config.json", import.meta.url)));
  assert.deepEqual(config.targets.map((target) => target.repo), ["aamithkishoretj/excalidraw", "aamithkishoretj/uptime-kuma"]);
  assert.equal(config.hours, 6);
});

test("a config cannot aim at a repo of another owner", () => {
  const text = JSON.stringify({ targets: [{ ...TARGET, repo: "excalidraw/excalidraw" }] });
  assert.throws(() => parseConfig(text, tmpdir()), ForbiddenRepoError);
});

test("commands must be argument arrays, and mistakes are named", () => {
  const parse = (value: object): unknown => parseConfig(JSON.stringify(value), tmpdir());
  assert.throws(() => parse({ targets: [{ ...TARGET, install: "npm ci" }] }), /install must be an array/);
  assert.throws(() => parse({ targets: [{ ...TARGET, lint: { command: "eslint ." } }] }), /lint\.command/);
  assert.throws(() => parse({ targets: [] }), /at least one/);
  assert.throws(() => parse({ hours: 0, targets: [TARGET] }), /hours/);
  assert.throws(() => parse({ targets: [TARGET, TARGET] }), /twice/);
});

test("folders are relative to the config file; node and npm resolve to real programs", () => {
  const config = parseConfig(JSON.stringify({ runsDir: "r", targets: [TARGET] }), tmpdir());
  assert.equal(config.runsDir, resolve(join(tmpdir(), "r")));
  assert.deepEqual(resolveCommand(["node", "-v"], {}), [process.execPath, "-v"]);
  const [node, cli, arg] = resolveCommand(["npm", "ci"], {});
  assert.equal(node, process.execPath);
  assert.ok(existsSync(cli ?? ""));
  assert.equal(arg, "ci");
});
