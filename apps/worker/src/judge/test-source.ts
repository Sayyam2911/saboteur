import ts from "typescript";

export interface ExtractedTest {
  /** The test title, from the first string argument of `it(...)` / `test(...)`. */
  name: string;
  /** Exact source text of the whole call, used to prove earlier tests stayed intact. */
  text: string;
  /** Normalised token list of the body (see `normalisedTokens`), used for near-copy detection. */
  tokens: string[];
  start: number;
  end: number;
}

const TEST_FUNCTIONS = new Set(["it", "test"]);

function isTestCall(node: ts.CallExpression): boolean {
  let callee: ts.Expression = node.expression;
  // it.only / test.skip / it.concurrent(...)
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) callee = callee.expression;
  return ts.isIdentifier(callee) && TEST_FUNCTIONS.has(callee.text);
}

/** Tokens of a node with strings, numbers and the test title replaced by placeholders. */
export function normalisedTokens(node: ts.Node, sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const text = node.getText(sf);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  for (let k = scanner.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = scanner.scan()) {
    switch (k) {
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      case ts.SyntaxKind.TemplateHead:
      case ts.SyntaxKind.TemplateMiddle:
      case ts.SyntaxKind.TemplateTail:
        out.push("S");
        break;
      case ts.SyntaxKind.NumericLiteral:
      case ts.SyntaxKind.BigIntLiteral:
        out.push("N");
        break;
      default:
        out.push(scanner.getTokenText());
    }
  }
  return out;
}

export function extractTests(fileName: string, source: string): ExtractedTest[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const tests: ExtractedTest[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && isTestCall(node)) {
      const first = node.arguments[0];
      if (first && ts.isStringLiteralLike(first)) {
        // Drop the title (first argument) so two copies with different names still match.
        const rest = node.arguments.slice(1);
        const tokens = rest.flatMap((a) => normalisedTokens(a, sf));
        tests.push({
          name: first.text,
          text: node.getText(sf),
          tokens,
          start: node.getStart(sf),
          end: node.getEnd(),
        });
      }
      return; // tests do not nest
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return tests;
}

/** Dice coefficient over token bigrams: 1 means identical, 0 means nothing shared. */
export function similarity(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const grams = (t: readonly string[]) => {
    const m = new Map<string, number>();
    for (let i = 0; i < t.length - 1; i++) {
      const g = `${t[i]}\u0001${t[i + 1]}`;
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const ga = grams(a);
  const gb = grams(b);
  let overlap = 0;
  let total = 0;
  for (const [g, n] of ga) {
    overlap += Math.min(n, gb.get(g) ?? 0);
    total += n;
  }
  for (const n of gb.values()) total += n;
  return total === 0 ? 0 : (2 * overlap) / total;
}
