/**
 * Simulation against a local Anvil fork.
 *
 * The transaction is executed for real on a forked copy of the chain, inside a
 * snapshot that is rolled back afterwards. Nothing is inferred: movements come
 * from the logs the execution emitted, native transfers and touched code from
 * the call trace.
 */
import {
  createTestClient,
  http,
  publicActions,
  walletActions,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import type { SimulationResult, UnsignedTx } from '@agent-guard/core';
import { decodeLogs, type RawApproval, type RawMovement } from './decode.js';
import { walkTrace, type CallFrame } from './trace.js';
import { OnChainTokenMetadataResolver } from './metadata.js';
import { NullPriceOracle, type PriceOracle } from '../pricing/index.js';
import { valueApprovals, valueMovements, type TokenMetadataResolver } from '../valuation.js';
import { incompleteResult, type Simulator } from '../types.js';
import { Mutex } from '../serialize.js';

export interface AnvilSimulatorOptions {
  /** URL of the Anvil fork, e.g. http://127.0.0.1:8545 */
  rpcUrl: string;
  chainId: number;
  prices?: PriceOracle;
  metadata?: TokenMetadataResolver;
  nativeSymbol?: string;
  /** gas limit used when the caller does not provide one */
  defaultGas?: bigint;
}

type AnvilClient = ReturnType<typeof createAnvilClient>;

function createAnvilClient(rpcUrl: string) {
  return createTestClient({ mode: 'anvil', transport: http(rpcUrl) })
    .extend(publicActions)
    .extend(walletActions);
}

export class AnvilSimulator implements Simulator {
  private readonly client: AnvilClient;
  private readonly prices: PriceOracle;
  private readonly metadata: TokenMetadataResolver;
  private readonly nativeSymbol: string;
  private readonly defaultGas: bigint;
  /** snapshot/revert is node-wide, so simulations cannot overlap */
  private readonly lock = new Mutex();

  constructor(private readonly options: AnvilSimulatorOptions) {
    this.client = createAnvilClient(options.rpcUrl);
    this.prices = options.prices ?? new NullPriceOracle();
    this.nativeSymbol = options.nativeSymbol ?? 'ETH';
    this.metadata =
      options.metadata ??
      new OnChainTokenMetadataResolver(this.client as unknown as PublicClient, this.nativeSymbol);
    this.defaultGas = options.defaultGas ?? 10_000_000n;
  }

  async simulate(tx: UnsignedTx): Promise<SimulationResult> {
    return this.lock.run(() => this.simulateExclusive(tx));
  }

  private async simulateExclusive(tx: UnsignedTx): Promise<SimulationResult> {
    if (tx.chainId !== this.options.chainId) {
      return incompleteResult(
        `transaction targets chain ${tx.chainId}, this simulator forks chain ${this.options.chainId}`,
      );
    }

    const from = tx.from.toLowerCase() as Address;
    let snapshotId: Hex | undefined;

    try {
      snapshotId = await this.client.snapshot();
      // Free gas: the point is to observe the effect of the call, not to model
      // the agent's ability to pay for it. Value transfers still need funds.
      await this.client.setNextBlockBaseFeePerGas({ baseFeePerGas: 0n }).catch(() => undefined);
      await this.client.impersonateAccount({ address: from });

      const outcome = await this.send(tx, from);
      if (outcome.kind === 'rejected') {
        return {
          success: false,
          revertReason: outcome.reason,
          movements: [],
          approvals: [],
          contractsTouched: [],
          gasUsed: '0',
        };
      }

      const receipt = await this.client.waitForTransactionReceipt({ hash: outcome.hash });
      const decoded = decodeLogs(receipt.logs);

      const trace = await this.trace(outcome.hash);
      if (!trace) {
        // Without the trace we cannot see delegatecalls or internal ETH moves.
        // Reporting a partial picture as complete would be the one mistake this
        // product cannot make.
        return incompleteResult('call trace unavailable — simulation result would be partial');
      }

      const rawMovements: RawMovement[] = [...trace.nativeMovements, ...decoded.movements];
      const rawApprovals: RawApproval[] = decoded.approvals;
      const deps = { metadata: this.metadata, prices: this.prices, nativeSymbol: this.nativeSymbol };

      const [movements, approvals] = await Promise.all([
        valueMovements(rawMovements, deps),
        valueApprovals(rawApprovals, deps),
      ]);

      const contractsTouched = [...new Set([...trace.contracts, ...decoded.emitters])];
      const success = receipt.status === 'success';

      return {
        success,
        revertReason: success ? null : (trace.revertReason ?? 'execution reverted'),
        movements,
        approvals,
        contractsTouched,
        gasUsed: receipt.gasUsed.toString(),
      };
    } catch (err) {
      return incompleteResult(`simulator error: ${(err as Error).message}`);
    } finally {
      await this.client.stopImpersonatingAccount({ address: from }).catch(() => undefined);
      if (snapshotId) await this.client.revert({ id: snapshotId }).catch(() => undefined);
    }
  }

  private async send(
    tx: UnsignedTx,
    from: Address,
  ): Promise<{ kind: 'sent'; hash: Hex } | { kind: 'rejected'; reason: string }> {
    try {
      const hash = await this.client.sendTransaction({
        account: from,
        chain: null,
        to: tx.to.toLowerCase() as Address,
        value: BigInt(tx.value),
        data: tx.data,
        gas: tx.gas ? BigInt(tx.gas) : this.defaultGas,
        gasPrice: 0n,
      });
      return { kind: 'sent', hash };
    } catch (err) {
      // Anvil refuses some transactions outright (insufficient funds, nonce).
      // That is a real answer about the transaction, not a simulator failure.
      return { kind: 'rejected', reason: shortReason(err) };
    }
  }

  private async trace(hash: Hex): Promise<ReturnType<typeof walkTrace> | null> {
    try {
      // debug_* is outside viem's typed RPC schema; go through the raw transport.
      const rpc = this.client as unknown as {
        request(args: { method: string; params: unknown[] }): Promise<unknown>;
      };
      const frame = (await rpc.request({
        method: 'debug_traceTransaction',
        params: [hash, { tracer: 'callTracer' }],
      })) as CallFrame;
      if (!frame || typeof frame !== 'object') return null;
      return walkTrace(frame);
    } catch {
      return null;
    }
  }
}

function shortReason(err: unknown): string {
  const message = (err as Error)?.message ?? String(err);
  const line = message.split('\n').find((l) => l.trim().length > 0) ?? message;
  return line.trim().slice(0, 300);
}
