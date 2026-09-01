/**
 * Mint an API key. The secret is printed once and never stored in clear.
 *
 *   pnpm --filter @agent-guard/api key:create -- --email owner@example.com --label "trading-bot"
 */
import { loadConfig } from '../config.js';
import { createDb } from '../db/client.js';
import { migrate } from '../db/migrate.js';
import { issueApiKey } from '../auth.js';
import { ensureAccount } from '../services/agents.js';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const config = loadConfig();
const handle = createDb(config.DATABASE_URL, { max: 1 });

try {
  await migrate(handle.sql);
  const email = arg('email') ?? config.BOOTSTRAP_ACCOUNT_EMAIL;
  const accountId = await ensureAccount(handle.db, email);
  const issued = await issueApiKey(handle.db, accountId, arg('label'));

  console.log(`account : ${email} (${accountId})`);
  console.log(`key id  : ${issued.id}`);
  console.log(`api key : ${issued.key}`);
  console.log('\nStore it now — only its Argon2 hash is kept.');
} finally {
  await handle.close();
}
