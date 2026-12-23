import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tapFailures } from "../src/checks.ts";
import { NightLog } from "../src/log.ts";
import { shortReason } from "../src/report.ts";
import { parseReset } from "../src/tirion.ts";

const LONG = 200_000;

test("long hostile text is read in linear time", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "unsnooze-slow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = new NightLog(dir, () => undefined);
  const spaces = " ".repeat(LONG);
  const readers: Record<string, () => unknown> = {
    "log line": () => log.say("Night shift", `a${spaces}b`),
    reason: () => shortReason(`a${spaces}b${";".repeat(LONG)}`),
    "reset digits": () => parseReset(`resets in ${"1".repeat(LONG)}`, 0),
    "reset spaces": () => parseReset(`resets in 1h${spaces}!`, 0),
    "TAP blank lines": () => tapFailures("\n".repeat(LONG)),
    "TAP without an end": () => tapFailures("not ok 1 - a\n---\n".repeat(LONG / 10)),
  };
  for (const [name, read] of Object.entries(readers)) {
    const start = performance.now();
    read();
    // Linear reading takes milliseconds. Quadratic reading of this much text takes many seconds.
    assert.ok(performance.now() - start < 2_000, name);
  }
});

test("TAP failures keep their names and details, nested or with Windows line endings", () => {
  const output = [
    "TAP version 13",
    "    not ok 1 - inner # note",
    "      ---",
    "      location: 'C:\\\\a b\\\\x.test.js:3:1'",
    "      error: |-",
    "        Expected values",
    "      ...",
    "ok 2 - fine",
    "not ok 3 - outer",
    "  ---",
    "  error: 'one line'",
    "  ...",
  ];
  const expected = [
    { name: "inner # note", details: "location: 'C:\\\\a b\\\\x.test.js:3:1'\nerror: |-\nExpected values" },
    { name: "outer", details: "error: 'one line'" },
  ];
  assert.deepEqual(tapFailures(output.join("\n")), expected);
  assert.deepEqual(tapFailures(output.join("\r\n")), expected);
});

test("reset times are read in every documented form, and nothing else is", () => {
  const minute = 60_000;
  const cases: [string, number | null][] = [
    ["resets in 2h 13m", 133 * minute],
    ["resets in 2h13m (04:10)", 133 * minute],
    ["Resets in 3 days, and 4 hours.", 76 * 60 * minute],
    ["resets in a while; resets in 5 mins", 5 * minute],
    ["resets in 5 parsecs", null],
    ["resets in 1234567 h", null],
    ["resets soon", null],
  ];
  for (const [message, expected] of cases) assert.equal(parseReset(message, 0), expected, message);
});

test("a blank line in a message leaves no gap in the log", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "unsnooze-slow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = new NightLog(dir, () => undefined);
  log.say("Doorman", "one\r\n\r\n  two  \n");
  assert.match(readFileSync(log.path, "utf8"), /Doorman: one \| two\n$/);
});
