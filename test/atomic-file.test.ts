import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeFileAtomic } from "../src/atomic-file.ts";

test("writeFileAtomic creates folders, replaces contents and leaves no temp file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "unsnooze-atomic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "runs", "state.json");
  writeFileAtomic(path, "one");
  writeFileAtomic(path, "two");
  assert.equal(readFileSync(path, "utf8"), "two");
  assert.deepEqual(readdirSync(join(dir, "runs")), ["state.json"]);
});

test("writeFileAtomic reports a failed rename and cleans up its temp file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "unsnooze-atomic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "taken");
  mkdirSync(join(path, "child"), { recursive: true });
  assert.throws(() => writeFileAtomic(path, "x"));
  assert.deepEqual(readdirSync(dir), ["taken"]);
});
