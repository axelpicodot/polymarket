import { randomUUID } from 'node:crypto';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { sql } from 'drizzle-orm';
import type { SimulationResult, UnsignedTx } from '@agent-guard/core';
import { MockSimulator } from '@agent-guard/simulator';
import {
  bootstrapPolicies,
  buildServer,
  createDb,
  issueApiKey,
  migrate,
  reset,
  type Database,
  type GuardServer,
} from '../../src/index.js';
import { ensureAccount } from '../../src/services/agents.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '';

export const hasDatabase = TEST_DATABASE_URL.length > 0;

export const AGENT_WALLET = '0x1111111111111111111111111111111111111111';
export const ALICE = '0x2222222222222222222222222222222222222222';
export const MALLORY = '0x3333333333333333333333333333333333333333';
export const ROUTER = '0x4444444444444444444444444444444444444444';
export const USDC = '0x5555555555555555555555555555555555555555';

export const POLICY_YAML = `
version: 1
agent_id: trading-bot-01
chain_id: 8453
wallet_address: "${AGENT_WALLET}"

limits:
  per_transaction_usd: 100
  per_hour_usd: 200
  per_day_usd: 500

allowlists:
  recipients:
    - "${ALICE}"
    - "${ROUTER}"
  contracts:
    - "${ROUTER}"
    - "${USDC}"
  tokens:
    - "${USDC}"

denylists:
  recipients:
    - "${MALLORY}"
  contracts: []

approvals:
  block_unlimited: true
  max_approval_usd: 100

behaviour:
  block_on_simulation_failure: true
  block_unknown_contracts: true
  escalate_first_interaction: false
  escalate_net_outflow: false

escalation:
  timeout_seconds: 300
  on_timeout: block
`;

export interface TestHarness {
  server: GuardServer;
  /** app.inject with a return type the tests can actually use */
  request(options: InjectOptions): Promise<LightMyRequestResponse>;
  /** the escalation opened for a decision, if any */
  escalationIdFor(decisionId: string): Promise<string | null>;
  /**
   * A second account with its own key, in the SAME database. Calling
   * createHarness again would reset the schema and delete this one's data,
   * which makes an isolation assertion pass for the wrong reason.
   */
  addAccount(label?: string): Promise<{ accountId: string; apiKey: string; email: string }>;
  db: Database;
  simulator: MockSimulator;
  apiKey: string;
  accountId: string;
  accountEmail: string;
  /** the clock the server and every service read */
  setNow(date: Date): void;
  now(): Date;
  close(): Promise<void>;
}

export interface HarnessOptions {
  policyYaml?: string;
  fetchImpl?: typeof fetch;
  webhookSecret?: string;
  rateLimit?: { max: number; windowMs: number };
}

export async function createHarness(options: HarnessOptions = {}): Promise<TestHarness> {
  const handle = createDb(TEST_DATABASE_URL, { max: 4 });
  await reset(handle.sql);
  await migrate(handle.sql);

  const { writeFile, mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = await mkdtemp(path.join(tmpdir(), 'guard-policies-'));
  const file = path.join(dir, 'policy.yaml');
  await writeFile(file, options.policyYaml ?? POLICY_YAML, 'utf8');

  const accountEmail = `owner-${randomUUID()}@example.test`;
  await bootstrapPolicies(handle.db, { policyFile: file, accountEmail });

  const accountId = await ensureAccount(handle.db, accountEmail);
  const issued = await issueApiKey(handle.db, accountId, 'test');

  let current = new Date('2026-01-01T12:00:00.000Z');
  const simulator = new MockSimulator();

  const server = await buildServer({
    db: handle.db,
    simulator,
    clock: () => current,
    logLevel: process.env.GUARD_TEST_LOG ?? 'silent',
    ...(options.webhookSecret ? { webhookSecret: options.webhookSecret } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.rateLimit ? { rateLimit: options.rateLimit } : {}),
  });

  return {
    server,
    request: (options) => server.app.inject(options) as unknown as Promise<LightMyRequestResponse>,
    addAccount: async (label = 'second') => {
      const email = `other-${randomUUID()}@example.test`;
      const otherAccountId = await ensureAccount(handle.db, email);
      const otherKey = await issueApiKey(handle.db, otherAccountId, label);
      return { accountId: otherAccountId, apiKey: otherKey.key, email };
    },
    escalationIdFor: async (decisionId) => {
      const rows = await handle.db.execute<{ id: string }>(
        sql`SELECT id FROM escalations WHERE decision_id = ${decisionId}::uuid`,
      );
      return rows[0]?.id ?? null;
    },
    db: handle.db,
    simulator,
    apiKey: issued.key,
    accountId,
    accountEmail,
    setNow: (date) => {
      current = date;
    },
    now: () => current,
    async close() {
      await server.app.close();
      await server.drain();
      await handle.close();
    },
  };
}

export const tx = (overrides: Partial<UnsignedTx> = {}): UnsignedTx => ({
  chainId: 8453,
  from: AGENT_WALLET as UnsignedTx['from'],
  to: USDC as UnsignedTx['to'],
  value: '0',
  data: '0x',
  ...overrides,
});

export const simulation = (overrides: Partial<SimulationResult> = {}): SimulationResult => ({
  success: true,
  revertReason: null,
  movements: [],
  approvals: [],
  contractsTouched: [USDC as `0x${string}`],
  gasUsed: '21000',
  ...overrides,
});

export const movement = (overrides: Partial<SimulationResult['movements'][number]> = {}) => ({
  asset: USDC as `0x${string}`,
  symbol: 'USDC',
  decimals: 6,
  from: AGENT_WALLET as `0x${string}`,
  to: ALICE as `0x${string}`,
  amount: '1000000',
  usdValue: 1,
  standard: 'erc20' as const,
  ...overrides,
});
