/**
 * A fixed number of pieces of work at once, shared by everything in a run that needs a machine:
 * pull requests and main's lanes. Whoever asked first goes first.
 */
export class Slots {
  private free: number;
  private readonly waiting: (() => void)[] = [];
  constructor(count: number) {
    this.free = count;
  }

  async use<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await fn();
    } finally {
      // Handed straight to the next in line, so nobody can jump the queue.
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    }
  }
}
