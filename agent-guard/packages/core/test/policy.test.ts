import { describe, expect, it } from 'vitest';
import { PolicyValidationError, parsePolicy } from '../src/index.js';

const VALID = `
version: 1
agent_id: trading-bot-01
chain_id: 8453

limits:
  per_transaction_usd: 50
  per_day_usd: 500
  per_hour_usd: 100

allowlists:
  recipients:
    - "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
  contracts:
    - "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  tokens:
    - "0xcccccccccccccccccccccccccccccccccccccccc"

denylists:
  recipients: []
  contracts: []

approvals:
  block_unlimited: true
  max_approval_usd: 100

behaviour:
  block_on_simulation_failure: true
  block_unknown_contracts: true
  escalate_first_interaction: true

escalation:
  webhook: "https://example.com/hook"
  timeout_seconds: 300
  on_timeout: block
`;

describe('policy parsing', () => {
  it('accepts the reference policy and normalises addresses to lowercase', () => {
    const p = parsePolicy(VALID);
    expect(p.agent_id).toBe('trading-bot-01');
    expect(p.allowlists.recipients).toEqual(['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']);
    expect(p.escalation.on_timeout).toBe('block');
  });

  it('applies safe defaults for omitted behaviour flags', () => {
    const p = parsePolicy('version: 1\nagent_id: a\nchain_id: 8453\n');
    expect(p.behaviour.block_on_simulation_failure).toBe(true);
    expect(p.behaviour.block_unknown_contracts).toBe(true);
    expect(p.behaviour.escalate_first_interaction).toBe(true);
    expect(p.approvals.block_unlimited).toBe(true);
    expect(p.escalation.on_timeout).toBe('block');
  });

  it('distinguishes an absent allowlist from an empty one', () => {
    expect(parsePolicy('version: 1\nagent_id: a\nchain_id: 8453\n').allowlists.recipients).toBeUndefined();
    expect(
      parsePolicy('version: 1\nagent_id: a\nchain_id: 8453\nallowlists:\n  recipients: []\n').allowlists
        .recipients,
    ).toEqual([]);
  });

  it('rejects a malformed address instead of dropping it', () => {
    expect(() =>
      parsePolicy('version: 1\nagent_id: a\nchain_id: 8453\nallowlists:\n  recipients: ["0xdeadbeef"]\n'),
    ).toThrow(PolicyValidationError);
  });

  it('rejects an unknown key rather than silently ignoring it', () => {
    expect(() => parsePolicy('version: 1\nagent_id: a\nchain_id: 8453\nlimitz:\n  per_day_usd: 1\n')).toThrow(
      /invalid policy/,
    );
  });

  it('rejects a typo inside a known section', () => {
    expect(() =>
      parsePolicy('version: 1\nagent_id: a\nchain_id: 8453\nlimits:\n  per_day_usdd: 1\n'),
    ).toThrow(PolicyValidationError);
  });

  it('rejects a negative limit', () => {
    expect(() =>
      parsePolicy('version: 1\nagent_id: a\nchain_id: 8453\nlimits:\n  per_day_usd: -1\n'),
    ).toThrow(PolicyValidationError);
  });

  it('rejects an unsupported policy version', () => {
    expect(() => parsePolicy('version: 2\nagent_id: a\nchain_id: 8453\n')).toThrow(PolicyValidationError);
  });

  it('rejects invalid YAML', () => {
    expect(() => parsePolicy('version: 1\n  agent_id: [')).toThrow(PolicyValidationError);
  });

  it('rejects a non-mapping document', () => {
    expect(() => parsePolicy('- a\n- b\n')).toThrow(PolicyValidationError);
  });
});
