import ts from "typescript";

export type AlarmKind = "eslint-disable" | "ts-ignore" | "ts-expect-error" | "nosonar" | "skipped-test";

export interface Suppression {
  readonly kind: AlarmKind;
  /** 1-based line of the suppression itself. */
  readonly line: number;
  /** The suppression as written, on one line. */
  readonly text: string;
  /** The characters to delete to switch it off: [start, end). */
  readonly start: number;
  readonly end: number;
  /** Set when removing it makes no sense, with the reason. */
  readonly leave?: string;
}

export const SCANNED_EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".vue"] as const;

const MIGHT_MATCH = /eslint-disable|@ts-ignore|@ts-expect-error|nosonar|\bskip\b|\btodo\b|\bx(?:it|test|describe)\b/i;
const TEST_FUNCTIONS = new Set(["it", "test", "describe", "suite"]);
const X_FUNCTIONS = new Set(["xit", "xtest", "xdescribe"]);

function commentKind(comment: string): AlarmKind | undefined {
  const block = !comment.startsWith("//");
  const body = comment.replace(/^(?:\/\/|\/\*|<!--)/, "").replace(/(?:\*\/|-->)$/, "");
  const eslint = /^\s*eslint-disable(-next-line|-line)?(?![\w-])/.exec(body);
  // ESLint ignores a bare "// eslint-disable": only the block form switches rules off.
  if (eslint && (block || eslint[1] !== undefined)) return "eslint-disable";
  // TypeScript reads a directive at the start of a line comment, or of a block comment's last line.
  const lastLine = body.trimEnd().split(/\r?\n/).at(-1) ?? "";
  const typescript = /^[\s/*]*@ts-(ignore|expect-error)(?![\w-])/.exec(lastLine);
  if (typescript) return typescript[1] === "ignore" ? "ts-ignore" : "ts-expect-error";
  return /\bNOSONAR\b/i.test(body) ? "nosonar" : undefined;
}

/** Widens a comment to what should disappear with it: its JSX braces, its indentation, its line. */
function removalRange(source: string, from: number, to: number): { start: number; end: number } {
  let start = from;
  let end = to;
  const before = /\{[^\S\r\n]*$/.exec(source.slice(0, start));
  const after = /^[^\S\r\n]*\}/.exec(source.slice(end));
  if (before && after && source.startsWith("/*", from)) {
    const lineStart = source.lastIndexOf("\n", before.index) + 1;
    // Only a brace that starts its line is a JSX comment. "() => { /* x */ }" keeps its braces.
    if (source.slice(lineStart, before.index).trim() === "") {
      start = before.index;
      end += after[0].length;
    }
  }
  const lineStart = start === 0 ? 0 : source.lastIndexOf("\n", start - 1) + 1;
  const newline = source.indexOf("\n", end);
  const lineEnd = newline === -1 ? source.length : newline + 1;
  const aloneBefore = source.slice(lineStart, start).trim() === "";
  const aloneAfter = source.slice(end, lineEnd).trim() === "";
  if (aloneBefore && aloneAfter) return { start: lineStart, end: lineEnd };
  if (aloneAfter) while (start > lineStart && /[ \t]/.test(source.charAt(start - 1))) start -= 1;
  else if (/[ \t]/.test(source.charAt(end))) end += 1;
  return { start, end };
}

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = source.indexOf("\n"); i !== -1 && i < offset; i = source.indexOf("\n", i + 1)) line += 1;
  return line;
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 200)}...` : line;
}

function fromComment(source: string, start: number, comment: string): Suppression | undefined {
  const kind = commentKind(comment);
  if (kind === undefined) return undefined;
  return {
    kind,
    line: lineAt(source, start),
    text: oneLine(comment),
    ...removalRange(source, start, start + comment.length),
  };
}

function isFunction(node: ts.Node | undefined): boolean {
  return node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

/** The identifier a chain such as it.concurrent.skip starts from. */
function chainRoot(node: ts.Expression): string | undefined {
  let current = node;
  while (ts.isPropertyAccessExpression(current)) current = current.expression;
  return ts.isIdentifier(current) ? current.text : undefined;
}

function whyNotRunnable(call: ts.CallExpression, member: string): string | undefined {
  if (member === "todo") return "a todo has no test body to run";
  // it.skip.each(table)(name, fn) carries its body in the outer call.
  const outer = ts.isCallExpression(call.parent) && call.parent.expression === call ? call.parent : call;
  if (isFunction(outer.arguments[0])) return "a conditional skip, decided while the tests run";
  return outer.arguments.slice(1).some(isFunction) ? undefined : "a conditional skip or a test without a body";
}

function fromCall(source: string, file: ts.SourceFile, call: ts.CallExpression): Suppression | undefined {
  let callee: ts.Expression = call.expression;
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "each") callee = callee.expression;

  let start: number;
  let end: number;
  let member: string;
  if (ts.isIdentifier(callee) && X_FUNCTIONS.has(callee.text)) {
    start = callee.getStart(file);
    end = start + 1;
    member = "skip";
  } else if (
    ts.isPropertyAccessExpression(callee) &&
    (callee.name.text === "skip" || callee.name.text === "todo") &&
    TEST_FUNCTIONS.has(chainRoot(callee) ?? "")
  ) {
    start = callee.expression.getEnd();
    end = callee.name.getEnd();
    member = callee.name.text;
  } else {
    return undefined;
  }
  const leave = whyNotRunnable(call, member);
  const from = call.getStart(file);
  const firstLine = source.slice(from, call.getEnd()).split(/\r?\n/, 1)[0] ?? "";
  return {
    kind: "skipped-test",
    line: lineAt(source, callee.getEnd() - 1),
    text: oneLine(firstLine),
    start,
    end,
    ...(leave === undefined ? {} : { leave }),
  };
}

function scanScript(source: string, fileName: string): Suppression[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const found: Suppression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) return;
    if (ts.isCallExpression(node)) {
      const skipped = fromCall(source, file, node);
      if (skipped) found.push(skipped);
    }
    // Doc comments are also in the gap before the next token, which is read below.
    const children = node.getChildren(file).filter((child) => !ts.isJSDoc(child));
    if (children.length > 0) {
      children.forEach(visit);
      return;
    }
    // The gap before a token holds only whitespace and comments, so nothing in a string can match.
    const trivia = source.slice(node.pos, node.getStart(file));
    for (const match of trivia.matchAll(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g)) {
      const suppression = fromComment(source, node.pos + match.index, match[0]);
      if (suppression) found.push(suppression);
    }
  };
  visit(file);
  return found;
}

function blank(text: string): string {
  return text.replace(/[^\r\n]/g, " ");
}

function scanVue(source: string): Suppression[] {
  const found: Suppression[] = [];
  let markup = source;
  for (const match of source.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script>/gi)) {
    const [, open = "", body = ""] = match;
    const start = match.index + open.length;
    const end = start + body.length;
    // Everything around the script becomes spaces, so offsets and line numbers stay true.
    const script = blank(source.slice(0, start)) + body + blank(source.slice(end));
    found.push(...scanScript(script, "component.tsx"));
    markup = markup.slice(0, start) + blank(body) + markup.slice(end);
  }
  for (const match of markup.matchAll(/<!--[\s\S]*?-->/g)) {
    const suppression = fromComment(source, match.index, match[0]);
    if (suppression) found.push(suppression);
  }
  return found;
}

/** Finds every suppression in one file, in file order. */
export function scanSource(source: string, fileName: string): Suppression[] {
  if (!MIGHT_MATCH.test(source)) return [];
  const found = fileName.endsWith(".vue") ? scanVue(source) : scanScript(source, fileName);
  return found.sort((a, b) => a.start - b.start);
}

/** The file as it must look once exactly these suppressions are gone, and nothing else has changed. */
export function withoutSuppressions(source: string, remove: readonly Suppression[]): string {
  let result = source;
  for (const { start, end } of [...remove].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, start) + result.slice(end);
  }
  return result;
}
