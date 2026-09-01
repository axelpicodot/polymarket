/**
 * Import a threat feed.
 *
 *   pnpm --filter @agent-guard/api exec tsx src/cli/import-threats.ts --file feed.json
 *   pnpm --filter @agent-guard/api exec tsx src/cli/import-threats.ts --url https://feed.example.com/base.json
 */
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../config.js';
import { createDb } from '../db/client.js';
import { migrate } from '../db/migrate.js';
import { fetchThreatFeed, importThreatFeed, pruneThreatSource, threatFeedSchema } from '../services/threat-feed.js';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const config = loadConfig();
const handle = createDb(config.DATABASE_URL, { max: 1 });

try {
  await migrate(handle.sql);

  const url = arg('url');
  const file = arg('file');
  if (!url && !file) throw new Error('pass --url or --file');

  const feed = url
    ? await fetchThreatFeed(url)
    : threatFeedSchema.parse(JSON.parse(await readFile(file as string, 'utf8')));

  const count = await importThreatFeed(handle.db, feed);
  const pruned = arg('prune')
    ? await pruneThreatSource(handle.db, feed.source, feed.chain_id, feed.entries.map((e) => e.address))
    : 0;

  console.log(`imported ${count} address(es) from "${feed.source}" on chain ${feed.chain_id}`);
  if (pruned > 0) console.log(`pruned ${pruned} address(es) no longer published by that source`);
} finally {
  await handle.close();
}
