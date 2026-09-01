import { describe, expect, it } from 'vitest';
import { Mutex } from '../src/index.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Mutex', () => {
  it('never lets two tasks overlap', async () => {
    const mutex = new Mutex();
    let running = 0;
    let maxConcurrent = 0;

    const task = async () => {
      running++;
      maxConcurrent = Math.max(maxConcurrent, running);
      await wait(10);
      running--;
    };

    await Promise.all([mutex.run(task), mutex.run(task), mutex.run(task), mutex.run(task)]);
    expect(maxConcurrent).toBe(1);
  });

  it('keeps requests in the order they arrived', async () => {
    const mutex = new Mutex();
    const order: number[] = [];

    await Promise.all(
      [30, 20, 10, 0].map((delay, i) =>
        mutex.run(async () => {
          await wait(delay);
          order.push(i);
        }),
      ),
    );

    expect(order).toEqual([0, 1, 2, 3]);
  });

  it('returns each task its own result', async () => {
    const mutex = new Mutex();
    const results = await Promise.all([1, 2, 3].map((n) => mutex.run(async () => n * 2)));
    expect(results).toEqual([2, 4, 6]);
  });

  it('does not let a failed task poison the queue', async () => {
    const mutex = new Mutex();
    const failure = mutex.run(async () => {
      throw new Error('simulation blew up');
    });

    await expect(failure).rejects.toThrow('simulation blew up');
    // A snapshot left dangling by a failure must not stop the next caller.
    await expect(mutex.run(async () => 'still working')).resolves.toBe('still working');
  });

  it('serialises even when a task rejects mid-queue', async () => {
    const mutex = new Mutex();
    const seen: string[] = [];

    const results = await Promise.allSettled([
      mutex.run(async () => {
        await wait(10);
        seen.push('first');
      }),
      mutex.run(async () => {
        seen.push('second');
        throw new Error('boom');
      }),
      mutex.run(async () => {
        seen.push('third');
      }),
    ]);

    expect(seen).toEqual(['first', 'second', 'third']);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });
});
