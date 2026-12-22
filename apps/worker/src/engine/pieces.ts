import ts from "typescript";
import type { LineRange } from "../git/git.ts";
import { parse } from "../mutants/analyze.ts";

/**
 * A part of one source file that is scanned in one go. StrykerJS only keeps mutants that lie fully
 * inside a line range, so a piece never cuts through a statement (or a class member).
 */
export interface Piece {
  path: string;
  /** Stable for the same source, so a resumed run knows which pieces it already scanned. */
  key: string;
  /** Null means the whole file. */
  ranges: LineRange[] | null;
  lines: number;
}

/** A file is cut once a piece holds this many lines. One long function stays in one piece. */
export const PIECE_LINES = 120;
/** Pieces are scanned together, sharing StrykerJS's first test run, up to this many lines. */
export const BATCH_LINES = 150;

/** First and last line of every place a file can be cut at: statements, and members of a class. */
function units(sf: ts.SourceFile): LineRange[] {
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const span = (n: ts.Node): LineRange => ({ start: lineOf(n.getStart(sf)), end: lineOf(n.end) });
  return sf.statements.flatMap((s) => (ts.isClassDeclaration(s) && s.members.length > 0 ? s.members.map(span) : [span(s)]));
}

export function splitSource(path: string, source: string, maxLines = PIECE_LINES): Piece[] {
  const total = source.split("\n").length;
  const cuts: number[] = []; // first line of every piece after the first
  let start = 1;
  let previousEnd = 0;
  for (const u of units(parse(path, source))) {
    if (previousEnd >= start && u.start > previousEnd && u.end - start + 1 > maxLines) {
      cuts.push(previousEnd + 1);
      start = previousEnd + 1;
    }
    previousEnd = Math.max(previousEnd, u.end);
  }
  if (cuts.length === 0) return [{ path, key: "all", ranges: null, lines: total }];
  return [1, ...cuts].map((s, i) => {
    const end = (cuts[i] ?? total + 1) - 1;
    return { path, key: `${s}-${end}`, ranges: [{ start: s, end }], lines: end - s + 1 };
  });
}

/** The changed lines of one file are one piece: a PR's diff is small. */
export function changedPiece(path: string, ranges: LineRange[]): Piece {
  return { path, key: "changed", ranges, lines: ranges.reduce((n, r) => n + r.end - r.start + 1, 0) };
}

/**
 * What to scan next: the first open piece of every file, then the second of every file, and so on,
 * until the batch is big enough. Every service gets its turn before any gets a second one.
 */
export function nextBatch(open: readonly (readonly Piece[])[], maxLines = BATCH_LINES): Piece[] {
  const batch: Piece[] = [];
  let lines = 0;
  const depth = Math.max(0, ...open.map((p) => p.length));
  for (let i = 0; i < depth; i++) {
    for (const pieces of open) {
      const p = pieces[i];
      if (!p) continue;
      if (batch.length > 0 && lines + p.lines > maxLines) return batch;
      batch.push(p);
      lines += p.lines;
    }
  }
  return batch;
}

/** StrykerJS `--mutate` values for a batch. */
export function mutatePatterns(batch: readonly Piece[]): string[] {
  return batch.flatMap((p) => (p.ranges ? p.ranges.map((r) => `${p.path}:${r.start}-${r.end}`) : [p.path]));
}
