import assert from "node:assert/strict";
import { test } from "node:test";
import { isProtectedFile, isTestFile, judgeFix, judgeRemovals, restorableLines, withRestored, type FixReading } from "../src/doorman.ts";
import type { FileChange } from "../src/git.ts";
import { scanSource } from "../src/scanner.ts";

const SOURCE = "src/price.ts";
const SOURCE_TEST = "src/price.test.ts";
const BEFORE = "export function price(n: number) {\n  // @ts-ignore\n  return n.toFixed(2) * 1;\n}\n";
const FIXED = "export function price(n: number) {\n  return Number(n.toFixed(2));\n}\n";
const NEW_TEST = 'import { price } from "./price";\nit("rounds", () => {\n  expect(price(1.234)).toBe(1.23);\n});\n';

function change(path: string, before: string | null, after: string | null): FileChange {
  return { path, before, after };
}

/** Judges a fix of the first suppression in the first change. */
function judge(changes: FileChange[], allowedFiles: string[] = []): FixReading {
  const [first] = changes;
  assert.ok(first);
  const [target] = scanSource(first.before ?? "", first.path);
  assert.ok(target);
  return judgeFix({ changes, alarmFile: first.path, target, allowedFiles });
}

function assertRejected(reading: FixReading, reason: RegExp): void {
  assert.ok(reading.reasons.some((text) => reason.test(text)), `expected ${String(reason)} in ${JSON.stringify(reading.reasons)}`);
}

test("a removal batch must match exactly", () => {
  const expected = new Map([["a.ts", "a();\n"], ["b.ts", "b();\n"]]);
  const a = change("a.ts", "// @ts-ignore\na();\n", "a();\n");
  const b = change("b.ts", "// @ts-ignore\nb();\n", "b();\n");
  assert.deepEqual(judgeRemovals([a, b], expected), []);
  assert.match(judgeRemovals([a], expected).join(), /b\.ts is unchanged/);
  assert.match(judgeRemovals([a, { ...b, after: "b();\nextra();\n" }], expected).join(), /b\.ts differs/);
  assert.match(judgeRemovals([a, { ...b, after: "b();\r\n" }], expected).join(), /b\.ts differs/);
  assert.match(judgeRemovals([a, { ...b, after: null }], expected).join(), /b\.ts differs/);
  assert.match(judgeRemovals([a, b, change("c.ts", null, "")], expected).join(), /touches c\.ts/);
});

test("a fix with a new test passes the reading and must still prove itself", () => {
  const reading = judge([change(SOURCE, BEFORE, FIXED), change(SOURCE_TEST, null, NEW_TEST)]);
  assert.deepEqual(reading, { reasons: [], needsProof: true, testFiles: [SOURCE_TEST], sourceFiles: [SOURCE] });
});

test("changed behaviour without a test is rejected; a type-only fix needs none", () => {
  assertRejected(judge([change(SOURCE, BEFORE, FIXED)]), /without adding a test/);
  const typed = judge([change("a.ts", "// @ts-ignore\nconst a: string = one();\n", "const a: number = one();\n")]);
  assert.deepEqual([typed.reasons, typed.needsProof], [[], false]);
});

test("swapping one silencer for another is rejected", () => {
  const swaps = [
    "// @ts-expect-error\n  return n.toFixed(2) * 1;",
    "// eslint-disable-next-line\n  return Number(n);",
    "// @ts-nocheck\n  return Number(n);",
    "return (n as any) * 1;",
    "return (n as unknown as number) * 1;",
    "return n!;",
  ];
  for (const body of swaps) {
    const after = `export function price(n: number) {\n  ${body}\n}\n`;
    assertRejected(judge([change(SOURCE, BEFORE, after), change(SOURCE_TEST, null, NEW_TEST)]), /suppression|adds @ts-nocheck|silences/);
  }
  assertRejected(judge([change(SOURCE, BEFORE, BEFORE + "\n")]), /adds or keeps a suppression/);
});

test("removing a second suppression along the way is rejected", () => {
  const two = `${BEFORE}// @ts-ignore\nprice("x");\n`;
  assertRejected(judge([change(SOURCE, two, `${FIXED}price(1);\n`), change(SOURCE_TEST, null, NEW_TEST)]), /another suppression/);
});

test("unrelated files, config, CI, lockfiles and snapshots are off limits", () => {
  const fix = [change(SOURCE, BEFORE, FIXED), change(SOURCE_TEST, null, NEW_TEST)];
  const helper = change("src/helper.ts", "a();\n", "b();\n");
  assertRejected(judge([...fix, helper]), /unrelated file src\/helper\.ts/);
  assert.deepEqual(judge([...fix, helper], ["src/helper.ts"]).reasons, []);
  for (const path of ["package.json", "pnpm-lock.yaml", ".github/workflows/ci.yml", ".eslintrc.js", "vitest.config.mts", "setupTests.ts", "src/__snapshots__/a.test.ts.snap", "scripts/a.js"]) {
    assert.equal(isProtectedFile(path), true, path);
    assertRejected(judge([...fix, change(path, "a", "b")], [path]), /not source code/);
  }
  assertRejected(judge([...fix, change("src/helper.ts", "a();\n", null)], ["src/helper.ts"]), /deletes/);
});

test("existing tests may be added to, never changed, skipped or deleted", () => {
  const existing = 'it("a", () => {\n  expect(price(1)).toBe(1);\n});\n';
  const withTest = (after: string | null): FixReading => judge([change(SOURCE, BEFORE, FIXED), change(SOURCE_TEST, existing, after)]);
  assert.deepEqual(withTest(existing + NEW_TEST).reasons, []);
  assertRejected(withTest(existing.replace("toBe(1)", "toBeTruthy()")), /changes existing tests/);
  assertRejected(withTest(existing.replace("  expect", "  return;\n  expect")), /changes existing tests/);
  assertRejected(withTest(existing.replace("it(", "it.skip(")), /suppression/);
  assertRejected(withTest(`${existing}it.only("b", () => {});\n`), /adds it\.only/);
  assertRejected(withTest(NEW_TEST), /changes existing tests/);
  assertRejected(withTest(null), /deletes/);
});

test("a woken test must pass because the code changed, not the test", () => {
  const skipped = 'it.skip("rounds", () => {\n  expect(price(1.234)).toBe(1.23);\n});\n';
  const awake = skipped.replace(".skip", "");
  const code = change(SOURCE, "export const price = (n: number) => n;\n", "export const price = (n: number) => Number(n.toFixed(2));\n");
  assert.deepEqual(judge([change(SOURCE_TEST, skipped, awake), code], [SOURCE]).reasons, []);
  assertRejected(judge([change(SOURCE_TEST, skipped, awake)]), /without changing the code/);
  assertRejected(judge([change(SOURCE_TEST, skipped, awake.replace("1.23)", "1.234)")), code], [SOURCE]), /changes existing tests/);
});

test("a type suppression inside a test can be fixed, keeping its assertions", () => {
  const before = 'it("a", () => {\n  // @ts-ignore\n  const x: string = one();\n  expect(x).toBe(1);\n});\n';
  const after = 'it("a", () => {\n  const x: number = one();\n  expect(x).toBe(1);\n});\n';
  assert.deepEqual(judge([change(SOURCE_TEST, before, after)]).reasons, []);
  assertRejected(judge([change(SOURCE_TEST, before, after.replace("  expect(x).toBe(1);\n", ""))]), /assertion/);
  assertRejected(judge([change(SOURCE_TEST, before, after.replace('"a"', '"b"'))]), /deletes or renames/);
});

test("only a line the crew changed by removing a suppression may be put back, exactly", () => {
  const before = 'it.skip("a", f);\nit.skip("b", () => {});\nit.skip("c", () => {});\nplain();\n';
  const after = 'it("a", f);\nit("b", () => {});\nit("renamed", () => {});\nother();\n';
  const pairs = new Map([[2, 2], [3, 3], [4, 4], [9, 0]]);
  const restore = restorableLines(before, after, "a.test.ts", pairs);
  assert.deepEqual(restore, [{ line: 2, now: 'it("b", () => {});', text: 'it.skip("b", () => {});' }]);
  assert.equal(withRestored(after, restore), after.replace('it("b"', 'it.skip("b"'));
  assert.equal(withRestored(after.replace("b", "changed"), restore), undefined);
});

test("test files are recognised by folder or name", () => {
  for (const path of ["packages/a/tests/x.tsx", "src/a.test.ts", "test/backend-test/a.js", "a.spec.mjs"]) assert.equal(isTestFile(path), true, path);
  for (const path of ["src/testing.ts", "src/contest/a.ts", "src/latest.ts"]) assert.equal(isTestFile(path), false, path);
});
