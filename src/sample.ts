import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Config, TargetConfig } from "./config.ts";
import { git } from "./git.ts";
import type { GitHub } from "./github.ts";
import type { Sonar } from "./sonar.ts";

/**
 * A tiny repository for trying the whole night with the real Tirion in a few minutes. Nothing leaves
 * this computer: pushes, pull requests and SonarQube are played by the stand-ins below.
 */

export const SAMPLE_REPO = "aamithkishoretj/unsnooze-sample";

const require = createRequire(import.meta.url);
const eslintDir = (): string => dirname(require.resolve("eslint/package.json"));

function files(): Record<string, string> {
  const eslintJs = pathToFileURL(require.resolve("@eslint/js")).href;
  return {
    "package.json": '{ "name": "unsnooze-sample", "private": true, "type": "module" }\n',
    "package-lock.json": "{}\n",
    "eslint.config.js": `import js from ${JSON.stringify(eslintJs)};\nexport default [js.configs.recommended, { linterOptions: { reportUnusedDisableDirectives: "off" } }];\n`,
    "src/greet.js": "// eslint-disable-next-line no-unused-vars\nexport function greet(name) {\n  return `Hello, ${name}`; // eslint-disable-line no-undef\n}\n",
    "src/grade.js":
      'export function grade(score) {\n  switch (score) {\n    case 1:\n      return "low";\n    case 2:\n      return "middle";\n    // eslint-disable-next-line no-duplicate-case\n    case 2:\n      return "high";\n    default:\n      return "unknown";\n  }\n}\n',
    "test/greet.test.js":
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { greet } from "../src/greet.js";\n\ntest("greets", () => {\n  assert.equal(greet("Ada"), "Hello, Ada");\n});\n\ntest.skip("greets nobody", () => {\n  assert.equal(greet(""), "Hello, ");\n});\n',
    "test/grade.test.js":
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { grade } from "../src/grade.js";\n\n// Scores run from 1 (low) through 2 (middle) to 3 (high).\ntest("grades a low score", () => {\n  assert.equal(grade(1), "low");\n});\n',
  };
}

/** Creates the sample's stand-in for GitHub, a local repository, and returns its path. */
export async function createSampleOrigin(workDir: string): Promise<string> {
  const origin = join(workDir, "sample", "origin");
  if (existsSync(join(origin, ".git", "unsnooze-ready"))) return origin;
  rmSync(origin, { recursive: true, force: true });
  for (const [path, contents] of Object.entries(files())) {
    mkdirSync(dirname(join(origin, path)), { recursive: true });
    writeFileSync(join(origin, path), contents);
  }
  await git(origin, ["init", "--quiet", "--initial-branch=master"]);
  await git(origin, ["-c", "core.autocrlf=false", "add", "--all"]);
  await git(origin, ["commit", "--quiet", "--message", "Sample with four snoozed alarms"]);
  writeFileSync(join(origin, ".git", "unsnooze-ready"), "");
  return origin;
}

export function sampleConfig(config: Config): Config {
  const target: TargetConfig = {
    repo: SAMPLE_REPO,
    baseBranch: "master",
    sonarProject: "sample",
    install: ["node", "-e", ""],
    lockfile: "package-lock.json",
    lint: { command: ["node", join(eslintDir(), "bin", "eslint.js"), "--max-warnings=0"] },
    tests: { runner: "node", command: ["node", "--test"], files: ["test/**/*.test.js"] },
  };
  return { hours: 1, stayOnDuty: false, workDir: join(config.workDir, "sample"), runsDir: join(config.runsDir, "sample"), targets: [target] };
}

/** Remembers nothing and sends nothing: the pull request of the sample is a made-up address. */
export function sampleGitHub(): GitHub {
  let created = false;
  return {
    push: () => Promise.resolve(),
    find: () => Promise.resolve(created ? { number: 1, url: "https://example.invalid/sample/pull/1" } : undefined),
    newestOpen: () => Promise.resolve(undefined),
    createDraft: () => Promise.resolve(void (created = true)),
    updateBody: () => Promise.resolve(),
    markReady: () => Promise.resolve(),
  };
}

export const sampleSonar: Sonar = {
  issues: () => Promise.resolve([]),
  newIssues: () => Promise.resolve([]),
  repeatedCode: () => Promise.resolve([]),
  gate: (_project, _pullRequest, commit) =>
    Promise.resolve({ at: new Date().toISOString(), commit, status: "not-analyzed", detail: "SonarQube has not analyzed this: the sample never leaves this computer" }),
};
