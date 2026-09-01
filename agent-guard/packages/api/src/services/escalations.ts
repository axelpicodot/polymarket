/**
 * Escalation lifecycle: a decision a human has to answer, with a deadline and a
 * default that is chosen by the policy rather than by whoever is on call.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { and, eq, lt, sql } from 'drizzle-orm';
import type { Decision, Policy } from '@agent-guard/core';
import type { Database } from '../db/client.js';
import { escalations, type EscalationStatus } from '../db/schema.js';

export interface EscalationRow {
  id: string;
  decisionId: string;
  status: EscalationStatus;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  expiresAt: Date;
  onTimeout: 'block' | 'allow';
  createdAt: Date;
}

export interface CreateEscalationInput {
  decisionId: string;
  policy: Policy;
  now: Date;
}

export async function createEscalation(db: Database, input: CreateEscalationInput): Promise<EscalationRow> {
  const { policy, now } = input;
  const row = {
    id: randomUUID(),
    decisionId: input.decisionId,
    status: 'pending' as const,
    expiresAt: new Date(now.getTime() + policy.escalation.timeout_seconds * 1_000),
    onTimeout: policy.escalation.on_timeout,
    createdAt: now,
  };
  await db.insert(escalations).values(row);
  const [inserted] = await db.select().from(escalations).where(eq(escalations.id, row.id)).limit(1);
  return inserted as EscalationRow;
}

export async function getEscalation(db: Database, id: string): Promise<EscalationRow | null> {
  const [row] = await db.select().from(escalations).where(eq(escalations.id, id)).limit(1);
  return (row as EscalationRow) ?? null;
}

export async function getEscalationForDecision(db: Database, decisionId: string): Promise<EscalationRow | null> {
  const [row] = await db.select().from(escalations).where(eq(escalations.decisionId, decisionId)).limit(1);
  return (row as EscalationRow) ?? null;
}

export type ResolveOutcome =
  | { ok: true; escalation: EscalationRow }
  | { ok: false; reason: 'not-found' | 'already-resolved' | 'expired' };

/**
 * Resolve a pending escalation.
 *
 * The update is conditional on the row still being pending, so two reviewers
 * answering at the same time cannot both win, and an answer that arrives after
 * the deadline is refused rather than quietly applied.
 */
export async function resolveEscalation(
  db: Database,
  id: string,
  status: 'approved' | 'rejected',
  resolvedBy: string,
  now: Date,
): Promise<ResolveOutcome> {
  const existing = await getEscalation(db, id);
  if (!existing) return { ok: false, reason: 'not-found' };
  if (existing.status !== 'pending') return { ok: false, reason: 'already-resolved' };
  if (existing.expiresAt.getTime() <= now.getTime()) {
    await expire(db, now);
    return { ok: false, reason: 'expired' };
  }

  const updated = await db
    .update(escalations)
    .set({ status, resolvedBy, resolvedAt: now })
    .where(and(eq(escalations.id, id), eq(escalations.status, 'pending')))
    .returning();

  const row = updated[0] as EscalationRow | undefined;
  return row ? { ok: true, escalation: row } : { ok: false, reason: 'already-resolved' };
}

/** Mark every overdue escalation expired. Idempotent; safe to run on a timer. */
export async function expire(db: Database, now: Date): Promise<EscalationRow[]> {
  const rows = await db
    .update(escalations)
    .set({ status: 'expired', resolvedAt: now, resolvedBy: 'timeout' })
    .where(and(eq(escalations.status, 'pending'), lt(escalations.expiresAt, now)))
    .returning();
  return rows as EscalationRow[];
}

/**
 * The verdict an escalation ends up carrying.
 *
 * An unanswered escalation resolves to whatever the policy said should happen
 * on timeout — the default being `block`. Silence is never consent.
 */
export function effectiveVerdict(row: EscalationRow): 'allow' | 'block' | 'pending' {
  switch (row.status) {
    case 'approved':
      return 'allow';
    case 'rejected':
      return 'block';
    case 'expired':
      return row.onTimeout;
    default:
      return 'pending';
  }
}

export interface WebhookPayload {
  escalation_id: string;
  decision_id: string;
  agent_id: string;
  verdict: Decision['verdict'];
  violations: Decision['violations'];
  declared_intent: string | null;
  expires_at: string;
}

export interface WebhookDispatchOptions {
  url: string;
  payload: WebhookPayload;
  secret?: string | undefined;
  timeoutMs?: number;
  attempts?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Notify the owner. Signed with HMAC-SHA256 over the exact body so the receiver
 * can tell a real escalation from anyone who guessed the URL.
 */
export async function dispatchWebhook(options: WebhookDispatchOptions): Promise<boolean> {
  const { url, payload, secret, timeoutMs = 5_000, attempts = 3, fetchImpl = fetch } = options;
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000).toString();

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-guard-timestamp': timestamp,
  };
  if (secret) {
    headers['x-guard-signature'] = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
  }

  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { method: 'POST', headers, body, signal: controller.signal });
      if (res.ok) return true;
    } catch {
      // fall through to the retry
    } finally {
      clearTimeout(timer);
    }
    if (attempt < attempts - 1) await new Promise((r) => setTimeout(r, 2 ** attempt * 250));
  }
  return false;
}

export interface PendingEscalation extends EscalationRow {
  agentId: string;
  verdictSoFar: string;
  declaredIntent: string | null;
  usdValue: string | null;
  violations: Decision['violations'];
}

/**
 * The queue a reviewer works from: open escalations, oldest deadline first,
 * with enough of the decision attached to answer without a second round trip.
 */
export async function listEscalations(
  db: Database,
  accountId: string,
  status: EscalationStatus | 'all' = 'pending',
  limit = 50,
): Promise<PendingEscalation[]> {
  const rows = await db.execute<{
    id: string;
    decision_id: string;
    status: EscalationStatus;
    resolved_by: string | null;
    resolved_at: string | null;
    expires_at: string;
    on_timeout: 'block' | 'allow';
    created_at: string;
    agent_id: string;
    verdict: string;
    declared_intent: string | null;
    usd_value: string | null;
    violations: Decision['violations'];
  }>(sql`
    SELECT e.*, a.agent_id, d.verdict, d.declared_intent, d.usd_value, d.violations
      FROM escalations e
      JOIN decisions d ON d.id = e.decision_id
      JOIN agents a ON a.id = d.agent_id
     WHERE a.account_id = ${accountId}::uuid
       AND (${status === 'all'} OR e.status = ${status})
     ORDER BY e.expires_at ASC
     LIMIT ${limit}
  `);

  return rows.map((r) => ({
    id: r.id,
    decisionId: r.decision_id,
    status: r.status,
    resolvedBy: r.resolved_by,
    resolvedAt: r.resolved_at ? new Date(r.resolved_at) : null,
    expiresAt: new Date(r.expires_at),
    onTimeout: r.on_timeout,
    createdAt: new Date(r.created_at),
    agentId: r.agent_id,
    verdictSoFar: r.verdict,
    declaredIntent: r.declared_intent,
    usdValue: r.usd_value,
    violations: r.violations ?? [],
  }));
}
