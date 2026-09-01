/**
 * Every byte that arrives from outside is parsed here before anything else
 * looks at it.
 */
import { z } from 'zod';
import type { UnsignedTx } from '@agent-guard/core';

export const addressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 20-byte hex address')
  .transform((v) => v.toLowerCase());

export const hexSchema = z.string().regex(/^0x([0-9a-fA-F]{2})*$/, 'must be 0x-prefixed hex');

/** wei as a decimal string — never a JS number, which cannot hold it */
export const weiSchema = z.string().regex(/^\d+$/, 'must be a decimal string of wei');

export const unsignedTxSchema = z.object({
  chainId: z.number().int().positive(),
  from: addressSchema,
  to: addressSchema,
  value: weiSchema,
  data: hexSchema,
  gas: z.string().regex(/^\d+$/).optional(),
});

export const evaluateBodySchema = z.object({
  agent_id: z.string().min(1).max(128),
  transaction: unsignedTxSchema,
  context: z
    .object({
      // Stored verbatim and compared later against what the transaction really
      // did: the raw material for prompt-injection detection.
      intent: z.string().max(2_000).optional(),
      trace_id: z.string().max(200).optional(),
    })
    .optional(),
});

export const listDecisionsQuerySchema = z.object({
  agent_id: z.string().min(1).max(128),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(500).optional(),
});

export const uuidSchema = z.string().uuid();

export const createPolicyBodySchema = z
  .object({
    agent_id: z.string().min(1).max(128).optional(),
    wallet_address: addressSchema.optional(),
    /** the policy as YAML — the format policies are authored in */
    yaml: z.string().min(1).max(200_000).optional(),
    /** or as an already-parsed document */
    document: z.record(z.unknown()).optional(),
  })
  .refine((b) => Boolean(b.yaml) !== Boolean(b.document), {
    message: 'provide exactly one of "yaml" or "document"',
  });

export const listEscalationsQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'all']).default('pending'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const resolveEscalationBodySchema = z.object({
  resolved_by: z.string().min(1).max(200),
  reason: z.string().max(2_000).optional(),
});

export type EvaluateBody = z.infer<typeof evaluateBodySchema>;

export function toUnsignedTx(input: z.infer<typeof unsignedTxSchema>): UnsignedTx {
  return {
    chainId: input.chainId,
    from: input.from as UnsignedTx['from'],
    to: input.to as UnsignedTx['to'],
    value: input.value,
    data: input.data as UnsignedTx['data'],
    ...(input.gas ? { gas: input.gas } : {}),
  };
}
