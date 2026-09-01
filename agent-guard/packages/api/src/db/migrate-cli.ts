import { loadConfig } from '../config.js';
import { createDb } from './client.js';
import { migrate } from './migrate.js';

const config = loadConfig();
const handle = createDb(config.DATABASE_URL, { max: 1 });
try {
  const ran = await migrate(handle.sql);
  console.log(ran.length === 0 ? 'migrations: already up to date' : `migrations applied: ${ran.join(', ')}`);
} finally {
  await handle.close();
}
