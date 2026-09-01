import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { migrate } from './db/migrate.js';
import { bootstrapPolicies } from './bootstrap.js';
import { buildServer } from './server.js';
import { createSimulator } from './simulator-factory.js';
import { startEscalationSweeper } from './services/sweeper.js';

const config = loadConfig();
const handle = createDb(config.DATABASE_URL);

const applied = await migrate(handle.sql);
if (applied.length > 0) console.log(`migrations applied: ${applied.join(', ')}`);

const bootstrap = await bootstrapPolicies(handle.db, {
  policyFile: config.POLICY_FILE,
  policyDir: config.POLICY_DIR,
  accountEmail: config.BOOTSTRAP_ACCOUNT_EMAIL,
});
for (const entry of bootstrap.loaded) {
  console.log(
    `policy ${entry.agentId} v${entry.version} ${entry.changed ? 'published' : 'unchanged'} (${entry.file})`,
  );
}

const { app, drain } = await buildServer({
  db: handle.db,
  simulator: createSimulator(config),
  webhookSecret: config.ESCALATION_WEBHOOK_SECRET,
  logLevel: config.LOG_LEVEL,
  rateLimit: { max: config.RATE_LIMIT_MAX, windowMs: config.RATE_LIMIT_WINDOW_MS },
});

const sweeper = startEscalationSweeper(handle.db, config.ESCALATION_SWEEP_INTERVAL_MS, (err) =>
  app.log.error({ err }, 'escalation sweep failed'),
);

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, 'shutting down');
  sweeper.stop();
  await app.close();
  await drain();
  await handle.close();
  process.exit(0);
};

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: config.HOST, port: config.PORT });
