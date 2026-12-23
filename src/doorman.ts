import ts from "typescript";
import type { FileChange } from "./git.ts";
import { SCANNED_EXTENSIONS, scanSource, withoutSuppressions, type AlarmKind, type Suppression } from "./scanner.ts";

import type { RestorableLine } from "./state.ts";

/**
 * The doorman's reading of a diff. No model is involved: each rule is a comparison of the files before
 * and after. Running the target's checks, and the new test against the old code, happens in checks.ts.
 */

export function isTestFile(path: string): boolean {
  const inTestFolder = /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\//.test(path);
  return inTestFolder || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);
}

/** Files no fix may touch: configuration, scripts, CI, lockfiles, snapshots and anything that is not source code. */
export function isProtectedFile(path: string): boolean {
  if (!SCANNED_EXTENSIONS.some((extension) => path.endsWith(extension))) return true;
  const name = path.slice(path.lastIndexOf("/") + 1);
  return (
    /(?:^|\/)(?:\.[^/]+|node_modules|scripts|__snapshots__)\//.test(path) ||
    /^\.|\.config\.|\.setup\.|^(?:setupTests|setup)\.|\.d\.[cm]?ts$/.test(name)
  );
}

/** Checks that a removal batch, or putting lines back, changed exactly the expected characters and nothing else. */
export function judgeRemovals(changes: readonly FileChange[], expected: ReadonlyMap<string, string>): string[] {
  const reasons: string[] = [];
  const byPath = new Map(changes.map((change) => [change.path, change]));
  for (const change of changes) {
    if (!expected.has(change.path)) reasons.push(`touches ${change.path}, which has nothing to remove`);
  }
  for (const [path, contents] of expected) {
    const change = byPath.get(path);
    if (change === undefined) reasons.push(`${path} is unchanged`);
    else if (change.after !== contents) reasons.push(`${path} differs from the expected text`);
  }
  return reasons;
}

/**
 * The one exception to "never add a suppression": lines where the crew itself switched one off. `pairs` maps
 * a changed line to its old number. A line only counts when the removal is all that ever changed on it.
 */
export function restorableLines(before: string, after: string, path: string, pairs: ReadonlyMap<number, number>): RestorableLine[] {
  const old = before.split("\n");
  const current = after.split("\n");
  const suppressions = scanSource(before, path);
  const found: RestorableLine[] = [];
  for (const [line, oldLine] of pairs) {
    const text = old[oldLine - 1];
    const now = current[line - 1];
    const own = suppressions.filter((item) => item.line === oldLine);
    if (text === undefined || now === undefined || own.length === 0) continue;
    if (withoutSuppressions(before, own).split("\n")[oldLine - 1] === now && text !== now) found.push({ line, now, text });
  }
  return found;
}

/** The file with exactly those lines as they were, or undefined when they have changed since. */
export function withRestored(source: string, restore: readonly RestorableLine[]): string | undefined {
  const lines = source.split("\n");
  for (const { line, now, text } of restore) {
    if (lines[line - 1] !== now) return undefined;
    lines[line - 1] = text;
  }
  return lines.join("\n");
}

export interface FixUnderReview {
  readonly changes: readonly FileChange[];
  readonly alarmFile: string;
  /** The suppression as located in the alarm's file before the fix. A SonarQube issue has none. */
  readonly target: Suppression | undefined;
  /** Other source files triage said the fix may touch. */
  readonly allowedFiles: readonly string[];
}

export interface FixReading {
  readonly reasons: string[];
  /** True when the code that runs has changed, so a test must fail without the fix. */
  readonly needsProof: boolean;
  readonly testFiles: string[];
  readonly sourceFiles: string[];
}

function count<T>(items: readonly T[]): Map<T, number> {
  const counts = new Map<T, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return counts;
}

/** Items of `left` that `right` does not have as often. */
function minus(left: readonly string[], right: readonly string[]): string[] {
  const available = count(right);
  return left.filter((item) => {
    const rest = available.get(item) ?? 0;
    if (rest > 0) available.set(item, rest - 1);
    return rest === 0;
  });
}

function parse(source: string, path: string): ts.SourceFile {
  return ts.createSourceFile(path.endsWith(".vue") ? "component.tsx" : path, source, ts.ScriptTarget.Latest, true);
}

function collect(source: string, path: string, pick: (node: ts.Node, file: ts.SourceFile) => string | undefined): string[] {
  const file = parse(source, path);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const text = pick(node, file);
    if (text !== undefined) found.push(text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function rootName(node: ts.Expression): string | undefined {
  let current = node;
  while (ts.isPropertyAccessExpression(current) || ts.isCallExpression(current)) current = current.expression;
  return ts.isIdentifier(current) ? current.text : undefined;
}

function isTestCall(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    /^x?(?:it|test)$/.test(rootName(node.expression) ?? "") &&
    node.arguments.some((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument))
  );
}

function testBodies(source: string, path: string): string[] {
  return collect(source, path, (node, file) => (isTestCall(node) ? node.getText(file) : undefined));
}

function testTitles(source: string, path: string): string[] {
  return collect(source, path, (node, file) => (isTestCall(node) ? node.arguments[0]?.getText(file) : undefined));
}

function assertions(source: string, path: string): string[] {
  return collect(source, path, (node, file) => {
    if (!ts.isExpressionStatement(node)) return undefined;
    const text = node.getText(file);
    return /^(?:await\s+)?(?:expect|assert)\b/.test(text) ? text : undefined;
  });
}

/** Ways to silence the type checker that the scanner does not count as alarms. */
function typeEscapes(source: string, path: string): string[] {
  return collect(source, path, (node, file) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) return "any";
    if (ts.isNonNullExpression(node)) return "a non-null assertion (!)";
    if (ts.isAsExpression(node) && /^(?:unknown|never)$/.test(node.type.getText(file))) return `as ${node.type.getText(file)}`;
    return undefined;
  });
}

const OTHER_SILENCERS =
  /@ts-nocheck|biome-ignore|oxlint-disable|prettier-ignore|stylelint-disable|(?:istanbul|c8|v8) ignore|\b(?:it|test|describe)(?:\.\w+)*\.(?:only|fails|skipIf|runIf)\b/g;

function otherSilencers(source: string): string[] {
  return [...source.matchAll(OTHER_SILENCERS)].map((match) => match[0]);
}

function keyOf(item: { kind: AlarmKind; text: string }): string {
  return `${item.kind}: ${item.text}`;
}

/** True when every line of `before` is still there, in order. */
function onlyAdds(before: string, after: string): boolean {
  const lines = after.split(/\r?\n/);
  let at = 0;
  for (const line of before.split(/\r?\n/)) {
    while (at < lines.length && lines[at] !== line) at += 1;
    if (at === lines.length) return false;
    at += 1;
  }
  return true;
}

/** What is left once types, comments and formatting are gone. */
function compiled(source: string, path: string): string {
  if (path.endsWith(".vue")) return source;
  return ts.transpileModule(source, {
    fileName: path,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.Preserve,
      removeComments: true,
    },
  }).outputText;
}

function judgeTestFile(path: string, clean: string, after: string, fix: FixUnderReview): string[] {
  const holdsAlarm = path === fix.alarmFile;
  const mayEdit = holdsAlarm && fix.target?.kind !== "skipped-test";
  if (!mayEdit) {
    const intact = onlyAdds(clean, after) && minus(testBodies(clean, path), testBodies(after, path)).length === 0;
    return intact ? [] : [`changes existing tests in ${path}`];
  }
  const reasons: string[] = [];
  const lostTitles = minus(testTitles(clean, path), testTitles(after, path));
  if (lostTitles.length > 0) reasons.push(`deletes or renames the test ${lostTitles[0] ?? ""} in ${path}`);
  const lostAssertions = minus(assertions(clean, path), assertions(after, path));
  if (lostAssertions.length > 0) reasons.push(`removes or changes an assertion in ${path}: ${lostAssertions[0] ?? ""}`);
  return reasons;
}

/** Reads a fix's diff. An empty `reasons` means the diff itself is acceptable; the checks still have to pass. */
export function judgeFix(fix: FixUnderReview): FixReading {
  const reasons: string[] = [];
  const testFiles: string[] = [];
  const sourceFiles: string[] = [];
  let needsProof = false;

  if (!fix.changes.some((change) => change.path === fix.alarmFile)) reasons.push(`leaves ${fix.alarmFile} as it was`);

  for (const { path, before, after } of fix.changes) {
    if (after === null) {
      reasons.push(`deletes ${path}`);
      continue;
    }
    if (isProtectedFile(path)) {
      reasons.push(`touches ${path}, which is not source code a fix may change`);
      continue;
    }
    const isTest = isTestFile(path);
    const holdsAlarm = path === fix.alarmFile;
    if (!isTest && !holdsAlarm && !fix.allowedFiles.includes(path)) {
      reasons.push(`touches the unrelated file ${path}`);
      continue;
    }
    (isTest ? testFiles : sourceFiles).push(path);

    const clean = holdsAlarm && fix.target !== undefined ? withoutSuppressions(before ?? "", [fix.target]) : (before ?? "");
    const wanted = scanSource(clean, path).map(keyOf);
    const present = scanSource(after, path).map(keyOf);
    for (const extra of minus(present, wanted)) reasons.push(`adds or keeps a suppression in ${path}: ${extra}`);
    for (const gone of minus(wanted, present)) reasons.push(`also removes another suppression in ${path}: ${gone}`);
    for (const extra of minus(otherSilencers(after), otherSilencers(clean))) reasons.push(`adds ${extra} in ${path}`);
    if (!isTest) {
      for (const extra of new Set(minus(typeEscapes(after, path), typeEscapes(clean, path)))) {
        reasons.push(`silences the type checker in ${path} with ${extra}`);
      }
      if (before === null || compiled(before, path) !== compiled(after, path)) needsProof = true;
    } else if (before !== null) {
      reasons.push(...judgeTestFile(path, clean, after, fix));
    }
  }

  if (fix.target?.kind === "skipped-test" && !needsProof) {
    reasons.push("wakes a failing test without changing the code it tests");
  }
  if (needsProof && testFiles.length === 0) reasons.push("changes how the code behaves without adding a test");
  return { reasons, needsProof, testFiles, sourceFiles };
}
