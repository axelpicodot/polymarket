/**
 * Policy schema, parser and validator.
 *
 * A policy is authored as YAML and validated here. An invalid policy is a
 * hard failure: it must never be partially applied or silently ignored.
 */
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { Address } from './types.js';

const addressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 20-byte hex address')
  .transform((v) => v.toLowerCase() as Address);

const addressList = z.array(addressSchema);
const positiveUsd = z.number().finite().nonnegative();

export const policySchema = z
  .object({
    version: z.literal(1),
    agent_id: z.string().min(1),
    chain_id: z.number().int().positive(),
    /**
     * Additive: binds the policy to one wallet. When set, the guard refuses to
     * evaluate a transaction sent from any other address. When omitted, the
     * wallet is pinned on first use.
     */
    wallet_address: addressSchema.optional(),

    limits: z
      .object({
        per_transaction_usd: positiveUsd.optional(),
        per_day_usd: positiveUsd.optional(),
        per_hour_usd: positiveUsd.optional(),
      })
      .strict()
      .default({}),

    allowlists: z
      .object({
        // `undefined` means "not enforced"; an explicit (even empty) list
        // means "only these", which is a deliberate, auditable choice.
        recipients: addressList.optional(),
        contracts: addressList.optional(),
        tokens: addressList.optional(),
      })
      .strict()
      .default({}),

    denylists: z
      .object({
        recipients: addressList.default([]),
        contracts: addressList.default([]),
      })
      .strict()
      .default({}),

    approvals: z
      .object({
        block_unlimited: z.boolean().default(true),
        max_approval_usd: positiveUsd.optional(),
      })
      .strict()
      .default({}),

    behaviour: z
      .object({
        block_on_simulation_failure: z.boolean().default(true),
        block_unknown_contracts: z.boolean().default(true),
        escalate_first_interaction: z.boolean().default(true),
        /** additive: lets an agent that only ever pays out opt out of rule 10 */
        escalate_net_outflow: z.boolean().default(true),
      })
      .strict()
      .default({}),

    escalation: z
      .object({
        webhook: z.string().url().optional(),
        timeout_seconds: z.number().int().positive().default(300),
        on_timeout: z.enum(['block', 'allow']).default('block'),
      })
      .strict()
      .default({}),
  })
  .strict();

export type Policy = z.infer<typeof policySchema>;
export type PolicyInput = z.input<typeof policySchema>;

export class PolicyValidationError extends Error {
  constructor(
    message: string,
    readonly issues: z.ZodIssue[] = [],
  ) {
    super(message);
    this.name = 'PolicyValidationError';
  }
}

/** Validate an already-parsed object. Throws on any problem. */
export function parsePolicyObject(input: unknown): Policy {
  const result = policySchema.safeParse(input);
  if (!result.success) {
    const detail = result.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    throw new PolicyValidationError(`invalid policy: ${detail}`, result.error.issues);
  }
  return result.data;
}

/** Parse and validate a YAML policy document. Throws on any problem. */
export function parsePolicy(yamlSource: string): Policy {
  let raw: unknown;
  try {
    raw = parseYaml(yamlSource);
  } catch (err) {
    throw new PolicyValidationError(`policy is not valid YAML: ${(err as Error).message}`);
  }
  if (raw === null || typeof raw !== 'object') {
    throw new PolicyValidationError('policy must be a YAML mapping');
  }
  return parsePolicyObject(raw);
}
