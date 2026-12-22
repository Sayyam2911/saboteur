// A planted bug as a small diff. Bugs can span several lines and keep the deep indentation of the
// file they come from, so the shared indentation goes and lines that did not change are shown once.

export interface DiffLine {
  kind: "same" | "removed" | "added";
  text: string;
}

const indentOf = (line: string) => line.length - line.trimStart().length;
const linesOf = (code: string) => (code.trim() ? code.replace(/\r/g, "").replace(/\t/g, "  ").split("\n") : []);

/** The first line often starts mid-line in the file, so the other lines say how deep the code sits. */
function sharedIndent(sides: string[][]): number {
  const rest = sides.flatMap((lines) => lines.slice(1)).filter((l) => l.trim());
  return rest.length ? Math.min(...rest.map(indentOf)) : 0;
}

function dedent(lines: string[], by: number): string[] {
  return lines.map((l) => l.slice(Math.min(by, indentOf(l))).trimEnd());
}

/** Lines of the change, or null when both sides are one line and read best as `before → after`. */
export function bugDiff(original: string, replacement: string): DiffLine[] | null {
  const sides = [linesOf(original), linesOf(replacement)];
  if (sides.every((s) => s.length <= 1)) return null;
  const by = sharedIndent(sides);
  const [before = [], after = []] = sides.map((s) => dedent(s, by));

  const shortest = Math.min(before.length, after.length);
  let head = 0;
  while (head < shortest && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < shortest - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;

  const as = (kind: DiffLine["kind"], lines: string[]) => lines.map((text) => ({ kind, text }));
  return [
    ...as("same", before.slice(0, head)),
    ...as("removed", before.slice(head, before.length - tail)),
    ...as("added", after.slice(head, after.length - tail)),
    ...as("same", before.slice(before.length - tail)),
  ];
}
