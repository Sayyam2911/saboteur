import ts from "typescript";
import type { LineRange } from "../git/git.ts";
import { enclosingFunctionName, parse } from "./analyze.ts";
import { patchSource, syntaxErrors } from "./plant.ts";
import { fingerprintOf, type ScannedMutant } from "./stryker-report.ts";

/**
 * Bugs invented by the AI (ADR-0014): what it proposes is only a proposal. Plain code decides
 * here whether each one is a real change to behaviour that can be planted, and turns it into the
 * same shape as a StrykerJS mutant, so everything after this works on both.
 */
export interface ProposedBug {
  /** Roughly where, to tell equal snippets apart. */
  line: number;
  original: string;
  replacement: string;
  kind: string;
  /** Finishes the sentence "With this bug, ...". */
  effect: string;
  /** An input, what it should give, and what it gives with the bug. */
  example: string;
}

export type RealisticBug = ScannedMutant & { description: string; example: string };

/** A bug that rewrites more than this is a different program, not a slip. */
const MAX_LINES = 20;

const FLIPS = new Set(["<", "<=", ">", ">=", "==", "===", "!=", "!==", "&&", "||", "!", "true", "false"]);

function tokens(code: string): string[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, code);
  const out: string[] = [];
  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) out.push(scanner.getTokenText());
  return out;
}

/** The parts of two pieces of code that differ, without comments and layout. */
function difference(a: string, b: string): { before: string[]; after: string[] } {
  const x = tokens(a);
  const y = tokens(b);
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  return { before: x.slice(head, x.length - tail), after: y.slice(head, y.length - tail) };
}

/** Why a change is not worth planting, or null. Flipped operators are StrykerJS's kind of bug. */
export function tooCheap(original: string, replacement: string): string | null {
  const { before, after } = difference(original, replacement);
  if (before.length + after.length === 0) return "it changes nothing but comments or layout";
  if ([...before, ...after].every((t) => FLIPS.has(t))) return "it only flips an operator or a true/false";
  if (after.length === 1 && (after[0] === "true" || after[0] === "false")) return "it only fixes a condition to true or false";
  return null;
}

/** Every place `snippet` occurs; when it occurs nowhere, again with its layout ignored. */
function occurrences(source: string, snippet: string): { start: number; end: number }[] {
  const exact: { start: number; end: number }[] = [];
  for (let at = source.indexOf(snippet); at !== -1; at = source.indexOf(snippet, at + 1)) exact.push({ start: at, end: at + snippet.length });
  if (exact.length > 0) return exact;
  const words = snippet.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return [...source.matchAll(new RegExp(words.join("\\s+"), "g"))].map((m) => ({ start: m.index, end: m.index + m[0].length }));
}

/** Leave the lines both versions share at the top and bottom out of the change. */
function shrink(source: string, start: number, end: number, replacement: string): { start: number; end: number; replacement: string } {
  const before = source.slice(start, end).split("\n");
  const after = replacement.split("\n");
  let head = 0;
  while (head < before.length - 1 && head < after.length - 1 && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head - 1 && tail < after.length - head - 1 && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const lengthOf = (lines: string[]) => lines.reduce((n, l) => n + l.length + 1, 0);
  return {
    start: start + lengthOf(before.slice(0, head)),
    end: end - lengthOf(before.slice(before.length - tail)),
    replacement: after.slice(head, after.length - tail).join("\n"),
  };
}

const oneLine = (text: string): string => text.split(/\s+/).filter(Boolean).join(" ");

/** One plain sentence part, ready to follow "a bug where". */
function sentencePart(text: string): string {
  let flat = oneLine(text).replace(/^with this bug,? ?/i, "");
  while (flat.endsWith(".") || flat.endsWith(" ")) flat = flat.slice(0, -1);
  return /^[A-Z][a-z]/.test(flat) ? flat.charAt(0).toLowerCase() + flat.slice(1) : flat;
}

export interface AcceptOptions {
  /** A PR's bugs must touch a changed line. Null: anywhere. */
  changed: readonly LineRange[] | null;
  /** Offsets of bugs planted in this file before; a new one must be somewhere else. */
  taken: readonly { start: number; end: number }[];
  idPrefix: string;
}

/** Keep the proposals that can be planted, in the order the AI ranked them. */
export function acceptBugs(path: string, source: string, proposed: readonly ProposedBug[], o: AcceptOptions): { bugs: RealisticBug[]; refused: string[] } {
  const sf = parse(path, source);
  const lines = source.split("\n");
  const bugs: RealisticBug[] = [];
  const refused: string[] = [];
  for (const p of proposed) {
    const refuse = (why: string) => {
      refused.push(`line ${p.line}: ${why}`);
    };
    if (!p.original.trim() || !p.effect.trim()) {
      refuse("it has no original code or no effect");
      continue;
    }
    const lineOf = (offset: number) => sf.getLineAndCharacterOfPosition(offset).line + 1;
    const [place] = occurrences(source, p.original).sort((a, b) => Math.abs(lineOf(a.start) - p.line) - Math.abs(lineOf(b.start) - p.line));
    if (!place) {
      refuse("its original code is not in the file");
      continue;
    }
    const { start, end, replacement } = shrink(source, place.start, place.end, p.replacement);
    const original = source.slice(start, end);
    const from = sf.getLineAndCharacterOfPosition(start);
    const to = sf.getLineAndCharacterOfPosition(end);
    const cheap = tooCheap(original, replacement);
    if (cheap) refuse(cheap);
    else if (Math.max(original.split("\n").length, replacement.split("\n").length) > MAX_LINES) refuse("it rewrites too much");
    else if (o.changed && !o.changed.some((r) => from.line + 1 <= r.end && to.line + 1 >= r.start)) refuse("it is outside the changed lines");
    else if ([...o.taken, ...bugs].some((b) => start < b.end && end > b.start)) refuse("another bug is already planted there");
    else if (syntaxErrors(path, patchSource(source, { start, end, original, replacement })).length > 0) refuse("the file does not parse with it");
    else {
      const surrounding = lines.slice(Math.max(0, from.line - 1), to.line + 2).map((l) => l.trim()).join("\n");
      bugs.push({
        path,
        strykerId: `${o.idPrefix}${bugs.length + 1}`,
        mutator: p.kind,
        line: from.line + 1,
        column: from.character + 1,
        endLine: to.line + 1,
        endColumn: to.character + 1,
        start,
        end,
        original,
        replacement,
        status: "no_coverage",
        priority: bugs.length,
        coveredBy: [],
        functionName: enclosingFunctionName(sf, start, end),
        noise: false,
        fingerprint: fingerprintOf(path, p.kind, original, replacement, surrounding),
        description: sentencePart(p.effect),
        example: oneLine(p.example),
      });
    }
  }
  return { bugs, refused };
}

const LOGIC = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.CallExpression,
  ts.SyntaxKind.BinaryExpression,
  ts.SyntaxKind.TemplateExpression,
  ts.SyntaxKind.SpreadAssignment,
]);

/** How much a file does while it runs: calls, calculations, branches and loops inside functions. */
export function amountOfLogic(path: string, source: string, changed: readonly LineRange[] | null = null): number {
  const sf = parse(path, source);
  let n = 0;
  const visit = (node: ts.Node, inFunction: boolean) => {
    if (inFunction && LOGIC.has(node.kind)) {
      const from = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const to = sf.getLineAndCharacterOfPosition(node.end).line + 1;
      if (!changed || changed.some((r) => from <= r.end && to >= r.start)) n++;
    }
    ts.forEachChild(node, (c) => visit(c, inFunction || ts.isFunctionLike(node)));
  };
  visit(sf, false);
  return n;
}

/** A planted bug in words, for reports and commits. */
export function describeBug(m: { original: string; replacement: string; description?: string | null; line?: number }, code: (text: string) => string = (t) => t): string {
  const change = m.description ? `a bug where ${m.description}` : `${code(m.original)} to ${code(m.replacement)}`;
  return m.line === undefined ? change : `${change} (line ${m.line})`;
}
