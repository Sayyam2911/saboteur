/**
 * Plain code-unit order for strings: the order `Array.prototype.sort()` uses with no compare
 * function, written out so the intent is explicit (file paths and package names sort the same
 * way on every machine, whatever its locale).
 */
export function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}
