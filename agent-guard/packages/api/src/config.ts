/**
 * Configuration. Every value comes from the environment and is validated once,
 * at boot: a server that starts with a half-understood configuration is worse
 * than one that refuses to start.
 */
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.string().min(1),

  CHAIN_ID: z.coerce.number().int().positive().default(8453),

  SIMULATOR: z.enum(['anvil', 'mock']).default('anvil'),
  ANVIL_RPC_URL: z.string().url().default('http://127.0.0.1:8545'),
  SIMULATION_TIMEOUT_MS: z.coerce.number().int().positive().default(3_000),

  PRICE_API_URL: z.string().url().default('https://coins.llama.fi'),
  PRICE_CHAIN_KEY: z.string().default('base'),
  PRICE_NATIVE_KEY: z.string().default('coingecko:ethereum'),
  PRICE_TTL_MS: z.coerce.number().int().positive().default(30_000),

  /** directory of YAML policies loaded into the database at boot */
  POLICY_DIR: z.string().optional(),
  /** single YAML policy file, alternative to POLICY_DIR */
  POLICY_FILE: z.string().optional(),
  /** account that owns bootstrapped agents */
  BOOTSTRAP_ACCOUNT_EMAIL: z.string().email().default('owner@agent-guard.local'),

  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),

  /** HMAC secret for outbound escalation webhooks */
  ESCALATION_WEBHOOK_SECRET: z.string().optional(),
  ESCALATION_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid configuration: ${detail}`);
  }
  return parsed.data;
}
