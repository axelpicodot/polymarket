import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_WALLET, ALICE, POLICY_YAML, createHarness, hasDatabase, type TestHarness } from './helpers/server.js';

const YAML_POLICY = `
version: 1
agent_id: reporting-bot
chain_id: 8453
wallet_address: "0x7777777777777777777777777777777777777777"
limits:
  per_transaction_usd: 25
allowlists:
  recipients:
    - "${ALICE}"
`;

describe.skipIf(!hasDatabase)('policy routes', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const auth = () => ({ authorization: `Bearer ${h.apiKey}` });

  it('returns the active policy loaded from disk at boot', async () => {
    const res = await h.request({
      method: 'GET',
      url: '/v1/policies/trading-bot-01',
      headers: auth(),
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.version).toBe(1);
    expect(body.wallet_address).toBe(AGENT_WALLET);
    expect(body.document.limits.per_transaction_usd).toBe(100);
    expect(body.versions).toHaveLength(1);
  });

  it('accepts a new policy as YAML — the format policies are authored in', async () => {
    const res = await h.request({
      method: 'POST',
      url: '/v1/policies',
      headers: auth(),
      payload: { yaml: YAML_POLICY },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().agent_id).toBe('reporting-bot');
    expect(res.json().version).toBe(1);
    expect(res.json().document.limits.per_transaction_usd).toBe(25);
  });

  it('publishes a new version instead of overwriting the old one', async () => {
    const first = await h.request({
      method: 'PUT',
      url: '/v1/policies/trading-bot-01',
      headers: auth(),
      payload: {
        document: { version: 1, agent_id: 'trading-bot-01', chain_id: 8453, limits: { per_transaction_usd: 7 } },
      },
    });
    expect(first.json().version).toBe(2);

    const view = await h.request({
      method: 'GET',
      url: '/v1/policies/trading-bot-01',
      headers: auth(),
    });
    expect(view.json().version).toBe(2);
    expect(view.json().versions.map((v: { version: number; active: boolean }) => v)).toEqual([
      { version: 2, active: true, created_at: expect.any(String) },
      { version: 1, active: false, created_at: expect.any(String) },
    ]);
  });

  it('rejects an invalid policy loudly', async () => {
    const res = await h.request({
      method: 'POST',
      url: '/v1/policies',
      headers: auth(),
      payload: {
        document: {
          version: 1,
          agent_id: 'broken-bot',
          chain_id: 8453,
          wallet_address: AGENT_WALLET,
          allowlists: { recipients: ['0xnot-an-address'] },
        },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_policy');
  });

  it('rejects a policy published under a different agent than it declares', async () => {
    const res = await h.request({
      method: 'PUT',
      url: '/v1/policies/trading-bot-01',
      headers: auth(),
      payload: { document: { version: 1, agent_id: 'other-bot', chain_id: 8453 } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('agent_mismatch');
  });

  it('refuses to rebind an agent to a different wallet', async () => {
    const res = await h.request({
      method: 'PUT',
      url: '/v1/policies/trading-bot-01',
      headers: auth(),
      payload: {
        document: {
          version: 1,
          agent_id: 'trading-bot-01',
          chain_id: 8453,
          wallet_address: '0x8888888888888888888888888888888888888888',
        },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('wallet_immutable');
  });

  it('requires a wallet on first publication', async () => {
    const res = await h.request({
      method: 'POST',
      url: '/v1/policies',
      headers: auth(),
      payload: { document: { version: 1, agent_id: 'brand-new-bot', chain_id: 8453 } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('wallet_required');
  });

  it('404s on an agent that belongs to nobody here', async () => {
    const res = await h.request({
      method: 'GET',
      url: '/v1/policies/ghost-bot',
      headers: auth(),
    });
    expect(res.statusCode).toBe(404);
  });

  it('reloads an unchanged file without creating a new version', async () => {
    const again = await createHarness();
    try {
      const res = await again.request({
        method: 'GET',
        url: '/v1/policies/trading-bot-01',
        headers: { authorization: `Bearer ${again.apiKey}` },
      });
      expect(res.json().versions).toHaveLength(1);
    } finally {
      await again.close();
    }
  });
});

describe.skipIf(!hasDatabase)('policy bootstrap from disk', () => {
  it('does not publish a new version when the file has not changed', async () => {
    const h = await createHarness();
    try {
      const { mkdtemp, writeFile } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const path = await import('node:path');
      const { bootstrapPolicies } = await import('../src/index.js');

      const dir = await mkdtemp(path.join(tmpdir(), 'guard-rebootstrap-'));
      const file = path.join(dir, 'policy.yaml');
      await writeFile(file, POLICY_YAML, 'utf8');

      // The document that is already active came back through JSONB, whose key
      // order is not the authoring order. Re-loading the same file must be a
      // no-op anyway.
      const first = await bootstrapPolicies(h.db, { policyFile: file, accountEmail: h.accountEmail });
      expect(first.loaded[0]?.changed).toBe(false);

      const second = await bootstrapPolicies(h.db, { policyFile: file, accountEmail: h.accountEmail });
      expect(second.loaded[0]?.changed).toBe(false);

      const view = await h.request({
        method: 'GET',
        url: '/v1/policies/trading-bot-01',
        headers: { authorization: `Bearer ${h.apiKey}` },
      });
      expect(view.json().versions).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it('publishes a new version when the file really changed', async () => {
    const h = await createHarness();
    try {
      const { mkdtemp, writeFile } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const path = await import('node:path');
      const { bootstrapPolicies } = await import('../src/index.js');

      const dir = await mkdtemp(path.join(tmpdir(), 'guard-rebootstrap-'));
      const file = path.join(dir, 'policy.yaml');
      await writeFile(file, POLICY_YAML.replace('per_transaction_usd: 100', 'per_transaction_usd: 42'), 'utf8');

      const result = await bootstrapPolicies(h.db, { policyFile: file, accountEmail: h.accountEmail });
      expect(result.loaded[0]).toMatchObject({ changed: true, version: 2 });
    } finally {
      await h.close();
    }
  });
});
