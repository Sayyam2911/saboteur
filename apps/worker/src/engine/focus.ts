import ts from "typescript";
import type { LineRange } from "../git/git.ts";
import { enclosingFunctionName, isNoiseMutant, parse, type NoiseContext } from "../mutants/analyze.ts";
import type { ScannedMutant } from "../mutants/stryker-report.ts";

/**
 * A place in a file where the code makes a decision: a condition, a comparison, a logical operator.
 * Only these are worth a planted bug: a night that plants every possible bug never gets past the
 * first files (docs/03-engine.md 3.1).
 */
export interface Spot {
  start: number;
  end: number;
  startLine: number;
  /** StrykerJS counts columns in a `--mutate` range from zero; the end is exclusive. */
  startColumn: number;
  endLine: number;
  endColumn: number;
  functionName: string | null;
  /** How much of the behaviour hangs on it: 3 decides an `if`, 2 a true/false value, 1 a fallback. */
  weight: number;
}

const COMPARISONS = new Set([
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

const isLogical = (kind: ts.SyntaxKind) => kind === ts.SyntaxKind.AmpersandAmpersandToken || kind === ts.SyntaxKind.BarBarToken;

function weightOf(node: ts.Node): number {
  if (ts.isIfStatement(node.parent) && node.parent.expression === node) return 3;
  if (!ts.isBinaryExpression(node)) return 0;
  const op = node.operatorToken.kind;
  if (COMPARISONS.has(op)) return 2;
  if (isLogical(op)) return ts.isConditionalExpression(node.parent) || ts.isReturnStatement(node.parent) ? 2 : 1;
  return op === ts.SyntaxKind.QuestionQuestionToken ? 1 : 0;
}

/** The end condition of a loop: a bug there mostly runs forever or changes nothing. */
function isLoopTest(node: ts.Node): boolean {
  const p: ts.Node | undefined = node.parent;
  if (!p) return false; // the file itself
  if (ts.isForStatement(p)) return p.condition === node;
  return (ts.isWhileStatement(p) || ts.isDoStatement(p)) && p.expression === node;
}

/** Every decision a file makes while it runs. Code that only runs once, at import, is left out. */
export function findSpots(path: string, source: string, noise: NoiseContext, changed: readonly LineRange[] | null = null): Spot[] {
  const sf = parse(path, source);
  const spots: Spot[] = [];
  const visit = (node: ts.Node, inFunction: boolean) => {
    if (isLoopTest(node)) return;
    const weight = inFunction ? weightOf(node) : 0;
    if (weight > 0) {
      const start = node.getStart(sf);
      const from = sf.getLineAndCharacterOfPosition(start);
      const to = sf.getLineAndCharacterOfPosition(node.end);
      const touched = !changed || changed.some((r) => from.line + 1 <= r.end && to.line + 1 >= r.start);
      if (touched && !isNoiseMutant(sf, start, node.end, "ConditionalExpression", noise)) {
        spots.push({
          start,
          end: node.end,
          startLine: from.line + 1,
          startColumn: from.character,
          endLine: to.line + 1,
          endColumn: to.character,
          functionName: enclosingFunctionName(sf, start, node.end),
          weight,
        });
        return; // its parts belong to the same decision
      }
    }
    ts.forEachChild(node, (c) => visit(c, inFunction || ts.isFunctionLike(node)));
  };
  visit(sf, false);
  return spots;
}

/**
 * Take the best from each group in turn, so the choice is spread over the whole file instead of
 * sitting in its first function. Groups with the most to choose from go first.
 */
function spread<T>(items: readonly T[], groupOf: (item: T) => string, compare: (a: T, b: T) => number, max: number): T[] {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(groupOf(item), [...(groups.get(groupOf(item)) ?? []), item]);
  const queues = [...groups.values()].map((g) => [...g].sort(compare));
  queues.sort((a, b) => compare(a[0] as T, b[0] as T) || b.length - a.length);
  const out: T[] = [];
  for (let depth = 0; out.length < max && queues.some((q) => q.length > depth); depth++) {
    for (const q of queues) {
      const item = q[depth];
      if (item !== undefined && out.length < max) out.push(item);
    }
  }
  return out;
}

const functionOf = (x: { functionName: string | null }) => x.functionName ?? "";

/** The spots of one pass over a file: the most important ones first, later passes go deeper. */
export function spotsOfPass(spots: readonly Spot[], pass: number, size: number): Spot[] {
  const ranked = spread(spots, functionOf, (a, b) => b.weight - a.weight || a.start - b.start, spots.length);
  return ranked.slice(pass * size, (pass + 1) * size).sort((a, b) => a.start - b.start);
}

/** StrykerJS `--mutate` values. */
export function mutatePatterns(path: string, spots: readonly Spot[]): string[] {
  return spots.map((s) => `${path}:${s.startLine}:${s.startColumn}-${s.endLine}:${s.endColumn}`);
}

/**
 * Of the bugs one spot allows, the clearest first: a decision that is always true or false, or
 * turned around, changes far more than a boundary moved by one.
 */
function clarity(m: ScannedMutant): number {
  if (m.mutator === "ConditionalExpression") return 0;
  if (m.mutator === "LogicalOperator") return 1;
  if (m.mutator === "EqualityOperator") return /[<>]/.test(m.original) ? 3 : 2;
  return 4;
}

/** Only bugs that replace a whole decision count. StrykerJS also plants some inside it, such as strings. */
export function atSpot(m: Pick<ScannedMutant, "start" | "end" | "mutator">, spots: readonly Spot[]): Spot | undefined {
  if (!["ConditionalExpression", "LogicalOperator", "EqualityOperator", "BooleanLiteral"].includes(m.mutator)) return undefined;
  return spots.find((s) => m.start >= s.start && m.end <= s.end);
}

/** The missed bugs worth a test: at most `max`, one per decision and line, spread over the functions. */
export function chooseBugs<T extends ScannedMutant>(missed: readonly T[], spots: readonly Spot[], max: number): T[] {
  const best = new Map<number, { mutant: T; weight: number; functionName: string | null; rank: number }>();
  for (const m of missed) {
    const spot = atSpot(m, spots);
    if (!spot) continue;
    // The whole decision before a part of it, then the clearest change.
    const rank = (spot.end - spot.start - (m.end - m.start)) * 10 + clarity(m);
    const current = best.get(spot.startLine);
    if (!current || rank < current.rank) best.set(spot.startLine, { mutant: m, weight: spot.weight, functionName: spot.functionName, rank });
  }
  return spread([...best.values()], functionOf, (a, b) => b.weight - a.weight || a.mutant.start - b.mutant.start, max).map((b) => b.mutant);
}
