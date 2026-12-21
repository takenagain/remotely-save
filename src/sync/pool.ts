/**
 * Small concurrency helpers for probes and transfers (DESIGN.md 9.2). No I/O of their own.
 */

/**
 * In-flight byte budget. Requests are served in order. A request larger than the budget waits
 * for an empty pipeline and then runs alone.
 */
export class BytePool {
  private inFlight = 0;
  private readonly queue: { size: number; resolve: () => void }[] = [];

  constructor(private readonly budget: number) {}

  acquire(size: number): Promise<void> {
    return new Promise((resolve) => {
      this.queue.push({ size: Math.max(0, size), resolve });
      this.pump();
    });
  }

  release(size: number): void {
    this.inFlight -= Math.max(0, size);
    this.pump();
  }

  private pump() {
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (this.inFlight === 0 || this.inFlight + head.size <= this.budget) {
        this.inFlight += head.size;
        this.queue.shift();
        head.resolve();
      } else {
        break;
      }
    }
  }
}

/**
 * Runs fn over items in order with at most `concurrency` calls in flight. When shouldStop()
 * returns true, no new call starts; running calls finish.
 */
export const runPool = async <T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  shouldStop: () => boolean = () => false
): Promise<void> => {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !shouldStop()) {
      const item = items[next++];
      await fn(item);
    }
  };
  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: n }, worker));
};
