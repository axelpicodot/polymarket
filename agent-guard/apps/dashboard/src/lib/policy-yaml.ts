import { stringify } from 'yaml';

/**
 * Serialise a stored policy back to YAML in the order the specification
 * documents it.
 *
 * The document comes out of JSONB, which does not preserve key order, so a
 * naive dump reads nothing like the file the operator wrote. Reviewing a
 * policy means comparing it against the shape you have in your head; scrambled
 * keys make that needlessly hard.
 */
const SECTION_ORDER = [
  'version',
  'agent_id',
  'chain_id',
  'wallet_address',
  'limits',
  'allowlists',
  'denylists',
  'approvals',
  'behaviour',
  'escalation',
] as const;

const KEY_ORDER: Record<string, readonly string[]> = {
  limits: ['per_transaction_usd', 'per_hour_usd', 'per_day_usd'],
  allowlists: ['recipients', 'contracts', 'tokens'],
  denylists: ['recipients', 'contracts'],
  approvals: ['block_unlimited', 'max_approval_usd'],
  behaviour: [
    'block_on_simulation_failure',
    'block_unknown_contracts',
    'escalate_first_interaction',
    'escalate_net_outflow',
  ],
  escalation: ['webhook', 'timeout_seconds', 'on_timeout'],
};

function order(value: unknown, keys: readonly string[]): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of keys) if (key in source) out[key] = source[key];
  // Anything the ordering does not know about still has to appear, or the
  // editor would silently drop it on the next publish.
  for (const key of Object.keys(source)) if (!(key in out)) out[key] = source[key];
  return out;
}

export function toPolicyYaml(document: Record<string, unknown>): string {
  const ordered = order(document, SECTION_ORDER) as Record<string, unknown>;
  for (const [section, keys] of Object.entries(KEY_ORDER)) {
    if (section in ordered) ordered[section] = order(ordered[section], keys);
  }
  return stringify(ordered, { lineWidth: 100 });
}
