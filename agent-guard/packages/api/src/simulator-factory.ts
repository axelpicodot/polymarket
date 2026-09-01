import {
  AnvilSimulator,
  CachedPriceOracle,
  HttpPriceOracle,
  MockSimulator,
  withTimeout,
  type Simulator,
} from '@agent-guard/simulator';
import type { Config } from './config.js';

/**
 * Builds the simulator the API will use. The API itself only ever sees the
 * `Simulator` interface, and every simulator it gets is wrapped in a hard
 * deadline: a slow simulation resolves to "unknown", which the engine turns
 * into an escalation, never into an allow.
 */
export function createSimulator(config: Config): Simulator {
  if (config.SIMULATOR === 'mock') {
    return withTimeout(new MockSimulator(), config.SIMULATION_TIMEOUT_MS);
  }

  const prices = new CachedPriceOracle(
    new HttpPriceOracle({
      baseUrl: config.PRICE_API_URL,
      chainKey: config.PRICE_CHAIN_KEY,
      nativeKey: config.PRICE_NATIVE_KEY,
    }),
    config.PRICE_TTL_MS,
  );

  return withTimeout(
    new AnvilSimulator({ rpcUrl: config.ANVIL_RPC_URL, chainId: config.CHAIN_ID, prices }),
    config.SIMULATION_TIMEOUT_MS,
  );
}
