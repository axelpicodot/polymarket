import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { Policy, RuleViolation, SimulationResult, SpendState, UnsignedTx, Verdict } from '@agent-guard/core';

export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey(),
  email: text('email').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    keyHash: text('key_hash').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    label: text('label'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('api_keys_key_prefix_idx').on(t.keyPrefix)],
);

export const agents = pgTable(
  'agents',
  {
    id: uuid('id').primaryKey(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => accounts.id),
    agentId: text('agent_id').notNull(),
    walletAddress: text('wallet_address').notNull(),
    chainId: integer('chain_id').notNull(),
  },
  (t) => [uniqueIndex('agents_account_agent_idx').on(t.accountId, t.agentId)],
);

export const policies = pgTable(
  'policies',
  {
    id: uuid('id').primaryKey(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id),
    version: integer('version').notNull(),
    document: jsonb('document').$type<Policy>().notNull(),
    active: boolean('active').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('policies_agent_version_idx').on(t.agentId, t.version)],
);

export const decisions = pgTable(
  'decisions',
  {
    id: uuid('id').primaryKey(),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => agents.id),
    policyId: uuid('policy_id')
      .notNull()
      .references(() => policies.id),
    verdict: text('verdict').$type<Verdict>().notNull(),
    transaction: jsonb('transaction').$type<UnsignedTx>().notNull(),
    simulation: jsonb('simulation').$type<SimulationResult>().notNull(),
    violations: jsonb('violations').$type<RuleViolation[]>().notNull(),
    spendState: jsonb('spend_state').$type<SpendState>().notNull(),
    declaredIntent: text('declared_intent'),
    traceId: text('trace_id'),
    usdValue: numeric('usd_value'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('decisions_agent_created_idx').on(t.agentId, t.createdAt)],
);

export type EscalationStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export const escalations = pgTable(
  'escalations',
  {
    id: uuid('id').primaryKey(),
    decisionId: uuid('decision_id')
      .notNull()
      .references(() => decisions.id),
    status: text('status').$type<EscalationStatus>().notNull(),
    resolvedBy: text('resolved_by'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    onTimeout: text('on_timeout').$type<'block' | 'allow'>().notNull().default('block'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('escalations_decision_idx').on(t.decisionId)],
);

/** External threat feed. Never written through the policy routes. */
export const threatAddresses = pgTable(
  'threat_addresses',
  {
    address: text('address').notNull(),
    chainId: integer('chain_id').notNull(),
    category: text('category').notNull(),
    source: text('source').notNull(),
    notes: text('notes'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('threat_addresses_lookup_idx').on(t.chainId, t.address)],
);
