import ts from "typescript";
import type { RepoSettings } from "@saboteur/shared";

/** Receivers whose calls only log, count or trace (docs/03-engine.md 3.1 step 5). */
const DEFAULT_NOISE_CALLEES = ["console", "logger", "log", "metrics", "tracer", "span", "statsd", "telemetry"];
const TIMING_NAME = /(timeout|delay|retry|retries|backoff|interval|sleep|debounce|throttle)/i;
const TIMING_CALLS = new Set(["setTimeout", "setInterval", "sleep", "delay", "wait"]);

export interface SourceMap {
  source: string;
  /** Offset of the first character of each (1-based) line; index 0 unused. */
  lineStarts: number[];
}

export function buildSourceMap(source: string): SourceMap {
  const lineStarts = [0, 0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") lineStarts.push(i + 1);
  }
  return { source, lineStarts };
}

/** Stryker locations are 1-based lines and 1-based columns. */
export function toOffset(map: SourceMap, line: number, column: number): number {
  const start = map.lineStarts[line];
  if (start === undefined) throw new Error(`line ${line} is outside the file`);
  return start + column - 1;
}

export function parse(fileName: string, source: string): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function innermostNode(sf: ts.SourceFile, start: number, end: number): ts.Node {
  let best: ts.Node = sf;
  const visit = (node: ts.Node) => {
    if (node.getStart(sf) <= start && node.getEnd() >= end) {
      best = node;
      ts.forEachChild(node, visit);
    }
  };
  ts.forEachChild(sf, visit);
  return best;
}

function* ancestors(node: ts.Node): Generator<ts.Node> {
  for (let n: ts.Node | undefined = node; n; n = n.parent) yield n;
}

function nameOfFunction(node: ts.Node): string | null {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return node.name ? node.name.getText() : null;
  }
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const p = node.parent;
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
    if (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) return p.name.getText();
  }
  return null;
}

/** The nearest named function around an offset, qualified by its class (`Class.method`). */
export function enclosingFunctionName(sf: ts.SourceFile, start: number, end: number): string | null {
  const node = innermostNode(sf, start, end);
  for (const a of ancestors(node)) {
    const name = nameOfFunction(a);
    if (name) {
      for (const outer of ancestors(a.parent)) {
        if (ts.isClassDeclaration(outer) && outer.name) return `${outer.name.text}.${name}`;
      }
      return name;
    }
  }
  return null;
}

function rootIdentifier(expr: ts.Expression): string | null {
  let e: ts.Expression = expr;
  for (;;) {
    if (ts.isIdentifier(e)) return e.text;
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) e = e.expression;
    else if (ts.isCallExpression(e) || ts.isNonNullExpression(e)) e = e.expression;
    else if (e.kind === ts.SyntaxKind.ThisKeyword) return "this";
    else return null;
  }
}

function lastNamePart(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

export interface NoiseContext {
  noiseCallees: readonly string[];
  noisePatterns: readonly RegExp[];
}

export function noiseContext(settings: Pick<RepoSettings, "noiseCallees" | "noisePatterns">): NoiseContext {
  return {
    noiseCallees: [...DEFAULT_NOISE_CALLEES, ...settings.noiseCallees].map((c) => c.toLowerCase()),
    noisePatterns: settings.noisePatterns.map((p) => new RegExp(p)),
  };
}

/**
 * True when no sensible test should check this mutant: it sits inside a logging, metrics or
 * tracing call, a timeout / retry / delay value, or a string that only feeds an error message.
 */
export function isNoiseMutant(
  sf: ts.SourceFile,
  start: number,
  end: number,
  mutator: string,
  ctx: NoiseContext,
): boolean {
  const node = innermostNode(sf, start, end);
  const lineText = sf.text.slice(
    sf.text.lastIndexOf("\n", start - 1) + 1,
    (() => {
      const i = sf.text.indexOf("\n", end);
      return i === -1 ? sf.text.length : i;
    })(),
  );
  if (ctx.noisePatterns.some((re) => re.test(lineText))) return true;

  for (const a of ancestors(node)) {
    if (ts.isCallExpression(a)) {
      const root = rootIdentifier(a.expression)?.toLowerCase();
      if (root && ctx.noiseCallees.includes(root)) return true;
      const callee = lastNamePart(a.expression);
      if (callee && TIMING_CALLS.has(callee) && !ts.isCallExpression(node)) {
        // The delay argument of setTimeout(fn, 500), not the callback body.
        const insideCallback = a.arguments.some(
          (arg) =>
            (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) &&
            arg.getStart(sf) <= start &&
            arg.getEnd() >= end,
        );
        if (!insideCallback) return true;
      }
    }
    if (
      (ts.isPropertyAssignment(a) || ts.isVariableDeclaration(a) || ts.isPropertyDeclaration(a) || ts.isParameter(a)) &&
      a.name &&
      TIMING_NAME.test(a.name.getText()) &&
      a.initializer &&
      a.initializer.getStart(sf) <= start &&
      a.initializer.getEnd() >= end &&
      !ts.isFunctionLike(a.initializer)
    ) {
      return true;
    }
    if (mutator === "StringLiteral" && ts.isNewExpression(a)) {
      const name = lastNamePart(a.expression);
      if (name && /Error$|Exception$/.test(name)) return true;
    }
    if (ts.isFunctionLike(a)) break; // never look outside the enclosing function
  }
  return false;
}
