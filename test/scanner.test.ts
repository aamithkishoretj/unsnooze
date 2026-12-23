import assert from "node:assert/strict";
import { test } from "node:test";
import { scanSource, withoutSuppressions } from "../src/scanner.ts";

function summary(source: string, file = "a.tsx"): string[] {
  return scanSource(source, file).map((item) => `${item.line} ${item.kind}`);
}

function cleaned(source: string, file = "a.tsx"): string {
  return withoutSuppressions(source, scanSource(source, file));
}

test("finds every kind of suppression", () => {
  const source = [
    "/* eslint-disable no-console */",
    "// eslint-disable-next-line no-alert -- reason",
    "const a = 1; // eslint-disable-line",
    "//@ts-ignore",
    "const b = 2;",
    "// @ts-expect-error since `.buffer` is custom prop",
    "const c = 3;",
    "const d = 4; // NOSONAR checked",
    'it.skip("x", () => {});',
    'describe.skip("y", () => {});',
    'xit("z", () => {});',
    "/** @ts-ignore */",
    "",
  ].join("\n");
  assert.deepEqual(summary(source), [
    "1 eslint-disable",
    "2 eslint-disable",
    "3 eslint-disable",
    "4 ts-ignore",
    "6 ts-expect-error",
    "8 nosonar",
    "9 skipped-test",
    "10 skipped-test",
    "11 skipped-test",
    "12 ts-ignore",
  ]);
});

test("look-alikes in strings, templates, regexes, JSX text and prose are not suppressions", () => {
  const source = [
    'const a = "// eslint-disable-next-line";',
    "const b = `/* eslint-disable */ // @ts-ignore ${a} // NOSONAR`;",
    "const c = /\\/\\/ @ts-ignore/;",
    "const d = <p>// eslint-disable-line @ts-ignore</p>;",
    "// We used @ts-ignore here once, and eslint-disable too.",
    "/* eslint-enable no-console */",
    "// eslint-disable",
    "queue.skip(1); list.todo(2); iterator.skip(3, () => {});",
    "",
  ].join("\n");
  assert.deepEqual(summary(source), []);
});

test("removal takes the whole line, a trailing comment, or a JSX comment with its braces", () => {
  assert.equal(cleaned("a();\n  // @ts-ignore\n  b();\n"), "a();\n  b();\n");
  assert.equal(cleaned("\n// @ts-ignore\nb();\n"), "\nb();\n");
  assert.equal(cleaned("a(); // eslint-disable-line\nb();\n"), "a();\nb();\n");
  assert.equal(cleaned("f(/* NOSONAR */ x);\n"), "f(x);\n");
  assert.equal(
    cleaned("const x = (\n  <a>\n    {/* @ts-expect-error - why */}\n    <b />\n  </a>\n);\n"),
    "const x = (\n  <a>\n    <b />\n  </a>\n);\n",
  );
  assert.equal(cleaned("const f = () => { /* NOSONAR */ };\n"), "const f = () => { };\n");
});

test("skips become normal tests; x-prefixes and each tables work too", () => {
  assert.equal(cleaned('it.skip("a", () => {});'), 'it("a", () => {});');
  assert.equal(cleaned('xdescribe("a", () => {});'), 'describe("a", () => {});');
  assert.equal(cleaned('test.concurrent.skip("a", async () => {});'), 'test.concurrent("a", async () => {});');
  const each = scanSource('it.skip.each([1])("a %s", () => {});', "a.ts");
  assert.equal(each.length, 1);
  assert.equal(each[0]?.leave, undefined);
  assert.equal(withoutSuppressions('it.skip.each([1])("a %s", () => {});', each), 'it.each([1])("a %s", () => {});');
});

test("todos and conditional skips are found but marked to leave", () => {
  const source = 'it.todo("later");\ntest.skip(() => exists(), "once per session");\ntest.skip(isWindows, "not here");\n';
  const found = scanSource(source, "a.ts");
  assert.equal(found.length, 3);
  for (const item of found) assert.ok(item.leave, item.text);
});

test("Windows line endings survive a removal", () => {
  const source = "a();\r\n// @ts-ignore\r\nb(); // eslint-disable-line\r\nc();\r\n";
  assert.deepEqual(summary(source), ["2 ts-ignore", "3 eslint-disable"]);
  assert.equal(cleaned(source), "a();\r\nb();\r\nc();\r\n");
});

test("Vue files: script comments and template comments, with true line numbers", () => {
  const source = [
    "<template>",
    "  <!-- eslint-disable-next-line vue/no-v-html -->",
    '  <p v-html="x">// eslint-disable-line</p>',
    "</template>",
    "<script>",
    "// eslint-disable-next-line no-undef",
    "export default foo;",
    "</script>",
    "",
  ].join("\n");
  assert.deepEqual(summary(source, "a.vue"), ["2 eslint-disable", "6 eslint-disable"]);
  assert.equal(cleaned(source, "a.vue").includes("eslint-disable-next-line"), false);
  assert.ok(cleaned(source, "a.vue").includes("// eslint-disable-line</p>"));
});
