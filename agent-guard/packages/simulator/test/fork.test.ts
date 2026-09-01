/**
 * End-to-end simulation against a real Anvil fork of Base.
 *
 * Requires a Foundry install and an upstream RPC:
 *
 *   GUARD_FORK_RPC_URL=https://mainnet.base.org pnpm vitest run packages/simulator
 *
 * Skipped otherwise, so the rest of the suite stays hermetic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { encodeFunctionData, parseAbi, type Address } from 'viem';
import { evaluate, parsePolicyObject, type UnsignedTx } from '@agent-guard/core';
import { AnvilProcess, AnvilSimulator, StaticPriceOracle } from '../src/index.js';

const FORK_RPC = process.env.GUARD_FORK_RPC_URL;
const USDC: Address = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const RECIPIENT: Address = '0x00000000000000000000000000000000000f00d5';
const SPENDER: Address = '0x00000000000000000000000000000000000badd1';
const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

const erc20 = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
]);

function anvilAvailable(): boolean {
  try {
    execFileSync(process.env.GUARD_ANVIL_BIN ?? 'anvil', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const enabled = Boolean(FORK_RPC) && anvilAvailable();

async function rpc<T>(url: string, method: string, params: unknown[]): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

/**
 * Find a real address holding USDC, by looking at who received some in a recent
 * block. Self-discovering, so the test does not rot when a hard-coded whale
 * moves its funds.
 *
 * Queried against the fork rather than upstream: the chain keeps moving after
 * anvil pins its fork block, and a balance read from a later state would make
 * the transfer amounts wrong.
 */
async function findHolder(url: string): Promise<{ holder: Address; balance: bigint }> {
  const head = await rpc<string>(url, 'eth_blockNumber', []);

  for (let back = 0; back < 25; back++) {
    const block = `0x${(BigInt(head) - BigInt(back)).toString(16)}`;
    const logs = await rpc<Array<{ topics: string[] }>>(url, 'eth_getLogs', [
      { fromBlock: block, toBlock: block, address: USDC, topics: [TRANSFER_TOPIC] },
    ]);

    for (const entry of logs) {
      // Both sides of every transfer are candidates; most recipients of a USDC
      // transfer are pools and routers.
      for (const topic of [entry.topics[1], entry.topics[2]]) {
        if (!topic) continue;
        const candidate = `0x${topic.slice(26)}` as Address;
        if (candidate === ZERO_ADDRESS) continue;

        // Must be an externally owned account: a contract cannot be the sender
        // of an EVM transaction, and the simulator refuses those outright.
        const code = await rpc<string>(url, 'eth_getCode', [candidate, 'latest']);
        if (code !== '0x') continue;

        const balance = await rpc<string>(url, 'eth_call', [
          { to: USDC, data: encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [candidate] }) },
          'latest',
        ]);
        if (BigInt(balance) > 1_000_000n) return { holder: candidate, balance: BigInt(balance) };
      }
    }
  }

  throw new Error('no funded externally owned USDC holder found in the last blocks');
}

describe.skipIf(!enabled)('AnvilSimulator against a Base fork', () => {
  let anvil: AnvilProcess;
  let simulator: AnvilSimulator;
  let holder: Address;
  let balance: bigint;

  beforeAll(async () => {
    anvil = new AnvilProcess({ forkUrl: FORK_RPC as string, port: 8546 });
    await anvil.start();
    ({ holder, balance } = await findHolder(anvil.rpcUrl));
    simulator = new AnvilSimulator({
      rpcUrl: anvil.rpcUrl,
      chainId: 8453,
      prices: new StaticPriceOracle({ [USDC]: 1, native: 3000 }),
    });
  }, 180_000);

  afterAll(async () => {
    await anvil?.stop();
  });

  const tx = (to: Address, data: `0x${string}`): UnsignedTx => ({
    chainId: 8453,
    from: holder,
    to,
    value: '0',
    data,
  });

  it('extracts the movement produced by a real ERC-20 transfer', async () => {
    const amount = balance / 2n;
    const result = await simulator.simulate(
      tx(USDC, encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [RECIPIENT, amount] })),
    );

    expect(result.success).toBe(true);
    expect(result.movements).toHaveLength(1);
    expect(result.movements[0]).toMatchObject({
      asset: USDC,
      symbol: 'USDC',
      decimals: 6,
      from: holder.toLowerCase(),
      to: RECIPIENT.toLowerCase(),
      amount: amount.toString(),
    });
    // priced from the static oracle: 1 USD per USDC
    expect(result.movements[0]?.usdValue).toBeCloseTo(Number(amount) / 1e6, 2);
    expect(result.contractsTouched).toContain(USDC);
  });

  it('leaves the fork untouched: the same simulation twice gives the same answer', async () => {
    const data = encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [RECIPIENT, balance / 2n] });
    const first = await simulator.simulate(tx(USDC, data));
    const second = await simulator.simulate(tx(USDC, data));
    expect(second.movements).toEqual(first.movements);
  });

  it('sees an unlimited approval that moves nothing', async () => {
    const result = await simulator.simulate(
      tx(
        USDC,
        encodeFunctionData({ abi: erc20, functionName: 'approve', args: [SPENDER, 2n ** 256n - 1n] }),
      ),
    );

    expect(result.success).toBe(true);
    expect(result.movements).toEqual([]);
    expect(result.approvals).toHaveLength(1);
    expect(result.approvals[0]).toMatchObject({
      token: USDC,
      owner: holder.toLowerCase(),
      spender: SPENDER.toLowerCase(),
      isUnlimited: true,
    });
  });

  it('reports a revert instead of pretending the transaction is harmless', async () => {
    const result = await simulator.simulate(
      tx(
        USDC,
        encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [RECIPIENT, balance + 10n ** 12n] }),
      ),
    );
    expect(result.success).toBe(false);
    expect(result.revertReason).toBeTruthy();
  });

  it('serialises concurrent simulations instead of letting them corrupt each other', async () => {
    // snapshot/revert is node-wide. Fired together against one fork without a
    // lock, these would see each other's state and one revert would erase the
    // other's transaction.
    const transferTo = (to: Address, amount: bigint) =>
      simulator.simulate(
        tx(USDC, encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [to, amount] })),
      );

    const [a, b, c] = await Promise.all([
      transferTo(RECIPIENT, balance / 4n),
      transferTo(SPENDER, balance / 8n),
      transferTo(RECIPIENT, balance / 16n),
    ]);

    for (const result of [a, b, c]) {
      expect(result.success).toBe(true);
      expect(result.movements).toHaveLength(1);
    }
    // Each one saw the same starting balance: none of them observed another's
    // transfer, and none was rolled back by another's revert.
    expect(a?.movements[0]?.amount).toBe((balance / 4n).toString());
    expect(b?.movements[0]?.to).toBe(SPENDER.toLowerCase());
    expect(c?.movements[0]?.amount).toBe((balance / 16n).toString());
  });

  it('refuses a sender that holds contract code, instead of waiting for a receipt that never comes', async () => {
    // Anvil accepts such a transaction, returns a hash, then drops it and mines
    // an empty block. Answering "unknown" beats hanging until the deadline.
    const fromContract = await simulator.simulate({
      ...tx(USDC, encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [RECIPIENT, 1n] })),
      from: USDC, // the USDC proxy itself: definitely has code
    });
    expect(fromContract.incomplete).toBe(true);
    expect(fromContract.revertReason).toContain('contract code');
  });

  it('refuses a transaction aimed at another chain', async () => {
    const result = await simulator.simulate({ ...tx(USDC, '0x'), chainId: 1 });
    expect(result.incomplete).toBe(true);
  });

  it('drives the full guard: a real unlimited approval is blocked', async () => {
    const simulation = await simulator.simulate(
      tx(
        USDC,
        encodeFunctionData({ abi: erc20, functionName: 'approve', args: [SPENDER, 2n ** 256n - 1n] }),
      ),
    );

    const decision = evaluate(
      tx(USDC, '0x'),
      simulation,
      parsePolicyObject({
        version: 1,
        agent_id: 'fork-test',
        chain_id: 8453,
        approvals: { block_unlimited: true, max_approval_usd: 100 },
        allowlists: { contracts: [USDC], tokens: [USDC] },
      }),
      {
        now: new Date().toISOString(),
        spentLastHourUsd: 0,
        spentLastDayUsd: 0,
        knownCounterparties: [USDC],
      },
    );

    expect(decision.verdict).toBe('block');
    expect(decision.violations.map((v) => v.rule)).toContain('unlimited-approval');
  });
});
