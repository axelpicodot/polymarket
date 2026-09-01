import type { Database } from '../db/client.js';
import { expire } from './escalations.js';

export interface Sweeper {
  stop(): void;
  /** run one pass now; returns how many escalations timed out */
  runOnce(): Promise<number>;
}

/**
 * Expires overdue escalations on a timer.
 *
 * Expiry has to happen even if nobody asks: an escalation left pending for ever
 * is an agent left waiting for ever, and the policy already said what silence
 * means.
 */
export function startEscalationSweeper(
  db: Database,
  intervalMs: number,
  onError?: (err: unknown) => void,
): Sweeper {
  const runOnce = async (): Promise<number> => (await expire(db, new Date())).length;

  const timer = setInterval(() => {
    void runOnce().catch((err) => onError?.(err));
  }, intervalMs);
  timer.unref?.();

  return { stop: () => clearInterval(timer), runOnce };
}
