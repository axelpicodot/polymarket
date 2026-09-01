/**
 * Rebuilds a SimulationResult from the receipt of a transaction that really
 * happened on Base.
 *
 * Caveat, stated because it matters: a receipt carries logs, not an execution
 * trace. Native transfers and delegatecall targets are invisible here. The
 * Anvil simulator refuses to report a result without the trace; this replay is
 * a demo device, and the output says so.
 */
import type { SimulationResult } from '../packages/core/src/index.js';
import {
  CachedPriceOracle,
  HttpPriceOracle,
  createRpcTokenMetadataResolver,
  decodeLogs,
  valueApprovals,
  valueMovements,
} from '../packages/simulator/src/index.js';
import fixtures from '../packages/simulator/test/fixtures/base-transactions.json' with { type: 'json' };

export type FixtureName = keyof (typeof fixtures)['transactions'];
export const realTransactions = fixtures.transactions;

const BASE_RPC = process.env.GUARD_BASE_RPC_URL ?? 'https://mainnet.base.org';
// Prices come from the live feed, token metadata straight off Base. Nothing
// here is stubbed except the absence of a trace.
const deps = {
  metadata: createRpcTokenMetadataResolver(BASE_RPC),
  prices: new CachedPriceOracle(new HttpPriceOracle({ chainKey: 'base' }), 60_000),
  nativeSymbol: 'ETH',
};

export async function replay(name: FixtureName): Promise<SimulationResult> {
  const fixture = realTransactions[name];
  const decoded = decodeLogs(fixture.receipt.logs as never);

  const [movements, approvals] = await Promise.all([
    valueMovements(decoded.movements, deps),
    valueApprovals(decoded.approvals, deps),
  ]);

  return {
    success: fixture.receipt.status === '0x1',
    revertReason: null,
    movements,
    approvals,
    contractsTouched: decoded.emitters,
    gasUsed: BigInt(fixture.receipt.gasUsed).toString(),
  };
}
