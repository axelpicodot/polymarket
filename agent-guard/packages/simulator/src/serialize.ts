/**
 * Runs tasks one at a time, in the order they were requested.
 *
 * `evm_snapshot` and `evm_revert` are node-wide, not per-connection: two
 * simulations running at once against the same fork would see each other's
 * state, and one's revert would erase the other's transaction. The API happily
 * serves concurrent requests, so the simulator has to impose the ordering the
 * node cannot.
 */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    // Chain onto the tail, but never let a rejection break the chain for the
    // callers queued behind.
    const result = this.tail.then(task, task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
