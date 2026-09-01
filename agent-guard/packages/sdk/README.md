# @agent-guard/sdk

Check a transaction before you sign it.

```ts
import { createGuard } from '@agent-guard/sdk';

const guard = createGuard({
  apiKey: process.env.GUARD_API_KEY!,
  agentId: 'trading-bot-01',
  baseUrl: 'https://guard.example.com',
  failMode: 'closed',
  onEscalation: async (decision) => {
    await notifyOnCall(decision);
    // return 'allow' | 'block' to decide here, or nothing to wait for a human
  },
});

const result = await guard.check(tx, { intent: 'swap USDC for WETH' });
if (result.verdict === 'allow') {
  await walletClient.sendTransaction(tx);
}
```

## Guarding an existing wallet client

One line, and every `sendTransaction` goes through the guard first. A blocked
transaction throws instead of reaching the chain.

```ts
const guardedClient = guard.wrapWalletClient(walletClient);
await guardedClient.sendTransaction({ to, value, intent: 'pay supplier' });
```

Everything else on the client passes straight through, so the wrapped client
stays usable wherever the original was. `intent` is sent to the guard and
stripped before the transaction is signed.

## failMode

`failMode` has no default and `createGuard` throws without it. Whether an agent
should keep trading while the guard is unreachable is a decision about your
money, not a value to inherit without noticing.

| value | behaviour when the guard cannot be reached |
|---|---|
| `'closed'` | `GuardUnavailableError` is thrown. Recommended. |
| `'open'` | the call returns `verdict: 'allow'` with `degraded: true`, and `onIncident` fires. |

A degraded result is never indistinguishable from a real allow: `decisionId` is
`null` and `degraded` is `true`.

## Errors

| error | meaning |
|---|---|
| `GuardConfigurationError` | the guard was built wrong (missing `failMode`, key or agent id) |
| `GuardBlockedError` | the policy said no; `.result.violations` says which rules fired |
| `GuardEscalationDeniedError` | a human refused, or nobody answered in time |
| `GuardUnavailableError` | the guard is unreachable and `failMode` is `'closed'` |

## API

- `check(tx, context?)` — evaluate; returns the verdict without throwing.
- `assertAllowed(tx, context?)` — evaluate, wait for a human if escalated, throw unless allowed.
- `getEscalation(id)` / `waitForEscalation(id, timeoutMs?)` — follow an open escalation.
- `wrapWalletClient(client)` — the drop-in wrapper above.
