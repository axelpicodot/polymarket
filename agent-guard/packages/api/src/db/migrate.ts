/**
 * Minimal forward-only migration runner.
 *
 * Each file in drizzle/ runs once, inside its own transaction, in filename
 * order. A migration that fails leaves nothing half-applied.
 */
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type postgres from 'postgres';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../drizzle', import.meta.url));

export async function migrate(sql: postgres.Sql, dir = MIGRATIONS_DIR): Promise<string[]> {
  await sql`
    CREATE TABLE IF NOT EXISTS _migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `;

  const applied = new Set(
    (await sql<{ name: string }[]>`SELECT name FROM _migrations`).map((row) => row.name),
  );

  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const ran: string[] = [];

  for (const file of files) {
    if (applied.has(file)) continue;
    const source = await readFile(path.join(dir, file), 'utf8');
    await sql.begin(async (tx) => {
      await tx.unsafe(source);
      await tx`INSERT INTO _migrations (name) VALUES (${file})`;
    });
    ran.push(file);
  }

  return ran;
}

/** Drops every object this schema owns. Used by tests, never in production. */
export async function reset(sql: postgres.Sql): Promise<void> {
  await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
}
