/**
 * API key issuance and verification.
 *
 * The database stores an Argon2id hash and a short public prefix. The prefix is
 * only an index: it narrows the lookup to one row so verification is a single
 * hash comparison. The secret half never leaves the caller.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { apiKeys } from './db/schema.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const PREFIX_LENGTH = 12;
const SECRET_LENGTH = 40;

function randomString(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += ALPHABET[(bytes[i] as number) % ALPHABET.length];
  return out;
}

export interface IssuedKey {
  id: string;
  /** shown once, never stored */
  key: string;
  prefix: string;
}

export interface AuthenticatedKey {
  keyId: string;
  accountId: string;
}

export function parseKey(key: string): { prefix: string } | null {
  const match = /^agk_([A-Za-z0-9]{12})_[A-Za-z0-9]{40}$/.exec(key.trim());
  return match ? { prefix: match[1] as string } : null;
}

export async function issueApiKey(db: Database, accountId: string, label?: string): Promise<IssuedKey> {
  const prefix = randomString(PREFIX_LENGTH);
  const secret = randomString(SECRET_LENGTH);
  const key = `agk_${prefix}_${secret}`;
  const id = randomUUID();

  await db.insert(apiKeys).values({
    id,
    accountId,
    keyHash: await argonHash(key),
    keyPrefix: prefix,
    label: label ?? null,
  });

  return { id, key, prefix };
}

export async function verifyApiKey(db: Database, presented: string): Promise<AuthenticatedKey | null> {
  const parsed = parseKey(presented);
  if (!parsed) return null;

  const [row] = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.keyPrefix, parsed.prefix), isNull(apiKeys.revokedAt)))
    .limit(1);
  if (!row) return null;

  try {
    if (!(await argonVerify(row.keyHash, presented.trim()))) return null;
  } catch {
    return null;
  }

  return { keyId: row.id, accountId: row.accountId };
}

export async function revokeApiKey(db: Database, keyId: string): Promise<void> {
  await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, keyId));
}

export interface ApiKeySummary {
  id: string;
  keyPrefix: string;
  label: string | null;
  revokedAt: Date | null;
  createdAt: Date;
}

/** Never returns anything that could be used to authenticate. */
export async function listApiKeys(db: Database, accountId: string): Promise<ApiKeySummary[]> {
  const rows = await db
    .select({
      id: apiKeys.id,
      keyPrefix: apiKeys.keyPrefix,
      label: apiKeys.label,
      revokedAt: apiKeys.revokedAt,
      createdAt: apiKeys.createdAt,
    })
    .from(apiKeys)
    .where(eq(apiKeys.accountId, accountId))
    .orderBy(desc(apiKeys.createdAt));
  return rows;
}

/** Revoke, scoped to the owning account so one tenant cannot revoke another's. */
export async function revokeAccountApiKey(
  db: Database,
  accountId: string,
  keyId: string,
): Promise<boolean> {
  const rows = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.accountId, accountId), isNull(apiKeys.revokedAt)))
    .returning({ id: apiKeys.id });
  return rows.length > 0;
}
