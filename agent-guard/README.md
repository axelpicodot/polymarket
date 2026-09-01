# Agent Guard

A transaction guardrail for on-chain AI agents. An agent prepares a transaction;
the guard intercepts it before signature, simulates it, confronts the result
with a policy, and answers `allow`, `block` or `escalate`.

The guard is a **decision oracle**. It never holds a key, never broadcasts a
transaction, and never sits in the flow of funds.

Target chain: Base (EVM). The code stays chain-agnostic through `viem`; one
network is configured.

---

## The one idea

> Nothing is decided on calldata. Everything is decided on the simulation.

Calldata lies. An innocuous `to` can route into a hostile contract, a `value` of
zero can empty an ERC-20 balance, and a recipient that differs by one character
is a different recipient. Only the simulated execution says what actually
happens — so every rule reads the simulation result, and the simulator refuses
to report a result it could not fully observe.

The corollary: **doubt blocks**. A failed simulation, a simulation that timed
out, a token with no available price — each resolves to `escalate` or `block`,
never to `allow`.

---

## Layout

```
agent-guard/
  packages/
    core/         rules engine and shared types — zero I/O, pure
    simulator/    Simulator interface, Anvil fork implementation, pricing
    api/          Fastify server, PostgreSQL persistence
    sdk/          @agent-guard/sdk — the published client
  apps/
    dashboard/    Next.js operator console
  demo/           end-to-end demonstration
  bench/          latency budget
  docker-compose.yml
```

`packages/core` imports no HTTP client, no database driver and no network code.
It is the piece that has to be provably correct, so it is the piece with nothing
to mock.

---

## Quick start

```bash
pnpm install
docker compose up -d db anvil          # PostgreSQL + an Anvil fork of Base

cp .env.example .env                   # then edit DATABASE_URL if needed
pnpm --filter @agent-guard/api run migrate
pnpm --filter @agent-guard/api run key:create -- --email you@example.com
# prints the API key once; only its Argon2id hash is stored

POLICY_DIR=./packages/api/policies pnpm --filter @agent-guard/api run dev
```

`docker compose` brings its own Anvil. To run one directly instead, install
Foundry (`curl -L https://foundry.paradigm.xyz | bash && foundryup`) and start
it with the flags the simulator expects — free gas, so the guard observes what
a transaction does rather than whether the agent can pay for it, while a value
transfer still needs real funds:

```bash
anvil --fork-url https://mainnet.base.org --base-fee 0 --gas-price 0 --silent
```

Without a fork, `SIMULATOR=mock` starts the API with a simulator that reports
an empty successful execution — enough to exercise the API, never enough to
trust a verdict.

```bash
curl -s localhost:3000/v1/evaluate \
  -H "Authorization: Bearer $GUARD_API_KEY" \
  -H 'content-type: application/json' \
  -d '{
        "agent_id": "trading-bot-01",
        "transaction": {"chainId":8453,"from":"0x…","to":"0x…","value":"0","data":"0x…"},
        "context": {"intent":"swap USDC for WETH"}
      }'
```

---

## The rules

Ten rules, each an isolated module exporting `(ctx) => RuleViolation | null`.
No rule knows about any other. The highest severity wins, and nothing can cancel
another rule's verdict.

| # | rule | fires when | severity |
|---|---|---|---|
| 1 | `simulation-success` | the effect could not be established (revert, timeout, missing trace) | `block`, or `escalate` if `block_on_simulation_failure` is off |
| 2 | `per-transaction-cap` | outbound USD exceeds `per_transaction_usd` | `block`; `escalate` when an outflow cannot be priced |
| 3 | `rolling-window-cap` | trailing 1 h / 24 h spend, this transaction included, exceeds the limit | `block`; `escalate` when unpriced |
| 4 | `recipient-allowlist` | funds leave toward an address not on the list | `block` |
| 5 | `recipient-denylist` | a denied address is involved (policy list **or** threat feed) | `block`, never overridable |
| 6 | `contract-allowlist` | code runs from a contract outside the allowlist, or a token outside the token list | `block` |
| 7 | `unlimited-approval` | an unlimited allowance is granted | `block`, or `escalate` if `block_unlimited` is off |
| 8 | `approval-cap` | allowance exposure exceeds `max_approval_usd` | `block`; `escalate` when unpriced |
| 9 | `first-interaction` | first contact with an address in this agent's history | `escalate` |
| 10 | `net-outflow` | value leaves with no meaningful counterpart coming back | `escalate` |

`evaluate(tx, simulation, policy, spendState)` is a pure function. Time and
rolling spend arrive as arguments, so the same inputs always produce the same
decision and any past decision replays byte-for-byte.

### Where the specification left room

- **Rule 1, 7** — the specification defines these rules as firing when a flag is
  set. The flag chooses the *severity* here, not whether the guard cares: a
  transaction whose effect could not be observed, or that grants an unlimited
  allowance, is never allowed. The flag downgrades `block` to `escalate`.
- **Rules 2, 3, 8** — an asset with no price is not a zero-dollar asset. Those
  rules escalate rather than compare against a cap they cannot evaluate.
- **Rule 6** — carries three checks that answer the same question ("may this
  code run on the agent's behalf?"): the contract denylist, the contract
  allowlist, and the token allowlist. Approval spenders count as touched
  contracts.
- **Rule 10** — a payment to an explicitly allowlisted recipient is the intended
  shape of "money goes out" and does not fire. A swap that returns dust does
  fire: the counterpart has to be worth at least half of what left.
- **Allowlists** — an absent list is not enforced; a present but empty list
  allows nobody. That distinction is deliberate and tested.

### Additions to the reference types

- `ApprovalChange.usdValue` — mirrors `AssetMovement.usdValue`. The engine is
  pure and cannot price anything itself, so allowance exposure has to reach it
  through the simulation result.
- `SimulationResult.incomplete` — "we do not know", as distinct from "it
  reverted". Never allowed.
- `SpendState.threatAddresses` — externally sourced intelligence, kept out of
  the policy document on purpose (see below).
- `policy.wallet_address` — optional; binds a policy to one wallet.
- `behaviour.escalate_net_outflow` — lets an agent that only ever pays out turn
  rule 10 off.
- `decisions.spend_state` — the evaluation state that produced a verdict.
  Without it a decision can only be recomputed against a world that has moved
  on, not replayed.

---

## Policy

YAML, validated by Zod at load time. Unknown keys are rejected rather than
ignored; a malformed policy stops the boot instead of leaving an agent silently
unguarded. See `packages/api/policies/trading-bot-01.yaml`.

Policies are **versioned, never overwritten**. Publishing writes a new row and
flips the active flag; a partial unique index keeps exactly one active version
per agent. Every decision names the version that produced it.

---

## Simulation

`Simulator` is a one-method interface. Two implementations ship: `AnvilSimulator`
(fork) and `MockSimulator` (tests). The API only ever sees the interface, and
every simulator it uses is wrapped in a hard deadline.

`AnvilSimulator` takes an `evm_snapshot`, impersonates the sender, executes the
transaction on the fork, and rolls back. Simulations are serialised: snapshot
and revert are node-wide, so two at once would see each other's state and one's
revert would erase the other's transaction.

The sender must be an externally owned account. Anvil accepts a transaction
from an address holding code, returns a hash, then drops it and mines an empty
block — so the simulator checks first and answers "unknown" rather than waiting
for a receipt that never comes. A contract account is not the sender of its own
transactions anyway; the owner EOA or the bundler is, and that is the
transaction to evaluate.

From the result it extracts:

- ERC-20 / ERC-721 / ERC-1155 transfers and ERC-20 / Permit2 allowances, decoded
  from the receipt logs;
- native transfers **including internal ones**, from the `callTracer` trace;
- every contract whose code ran, delegatecall targets included.

If the trace is unavailable the result is marked `incomplete` rather than
reported as partial — a movement that happened internally would otherwise vanish
from the picture.

**Pricing** is a separate module: an interface, a DefiLlama-backed HTTP feed, a
short-TTL cache that expires misses faster than hits, and a static oracle for
tests. Every failure path resolves to `null`, and `null` escalates.

---

## Persistence

PostgreSQL through Drizzle. Two invariants are enforced by the database, not by
convention:

- a trigger refuses `UPDATE` and `DELETE` on `decisions` — the journal is
  append-only, and the test suite proves it by trying;
- a partial unique index keeps at most one active policy version per agent.

Rolling spend is an aggregate over allowed decisions; there is no denormalised
counter. Counterparties are read back out of stored simulations, so an address
that only ever appeared deep in an execution trace still counts as known.

The audit timestamp is the same injected instant the engine evaluated against,
not a second clock read — otherwise the rolling windows would disagree with the
rows they were computed from.

---

## Threat intelligence

`threat_addresses` is fed from an external source, applies to every account, and
is not reachable through the policy routes. A customer can allowlist an address;
they cannot allowlist their way past the feed — rule 5 blocks either way, and
the hit is recorded in the decision so the reason survives the feed changing.

```bash
pnpm --filter @agent-guard/api exec tsx src/cli/import-threats.ts --file feed.json
```

---

## API

| route | purpose |
|---|---|
| `POST /v1/evaluate` | the decision |
| `GET /v1/decisions?agent_id=&limit=&cursor=` | journal, keyset pagination |
| `GET /v1/decisions/:id` | one decision, with everything needed to replay it |
| `POST /v1/policies`, `PUT /v1/policies/:agent_id` | publish a version |
| `GET /v1/policies/:agent_id` | active version and history |
| `GET /v1/escalations/:id` | follow an open escalation |
| `POST /v1/escalations/:id/approve` `…/reject` | answer one |
| `GET /health` | liveness, including the database |

API keys are Argon2id hashes beside a short public prefix used only as a lookup
index. Rate limiting is keyed on that prefix, read from the header *before*
verification, so credential stuffing is not the one unthrottled path in.
Authorization headers are redacted from logs; addresses and amounts are not,
because they are the audit trail.

The `intent` an agent declares is stored beside the decision. Comparing what the
agent said it was doing against what the transaction actually did is the raw
material for prompt-injection detection.

---

## Escalation

A verdict of `escalate` opens a row with a deadline taken from the policy and
fires a webhook signed with HMAC-SHA256 over `timestamp.body`. An answer is
accepted once — the first reviewer wins, and an answer arriving after the
deadline is refused rather than quietly applied. A sweeper expires overdue
escalations to the policy default (`block` unless configured otherwise).
Silence is never consent.

---

## SDK

See `packages/sdk/README.md`. The one thing worth repeating here: `createGuard`
throws unless `failMode` is set explicitly. Whether an agent keeps trading while
the guard is unreachable is a decision about the caller's money, and a default
would make it for them silently.

---

## Tests

```bash
pnpm test                                          # everything that needs nothing
TEST_DATABASE_URL=postgres://… pnpm test           # + the API and end-to-end suites
GUARD_BASE_RPC_URL=https://mainnet.base.org pnpm test   # + re-verify chain fixtures
GUARD_FORK_RPC_URL=https://mainnet.base.org pnpm test   # + the Anvil fork suite
```

- **Rules engine** — one table per rule with the cases just under and just over
  each threshold, plus verdict aggregation and policy validation.
- **The six attack scenarios** of the specification, against the pure engine:
  disguised unlimited approval, address poisoning, funds routed to a third party
  invisible in the calldata, splitting under the per-transaction cap, declared
  intent that does not match the movements, and missing information.
- **Real chain data** — decoding is checked against three transactions that
  really happened on Base (block 33,554,432): a USDC transfer, an unlimited
  approval to Permit2, and a seven-hop Universal Router swap whose return leg is
  native and therefore invisible in the logs. Their receipts are committed as
  fixtures; an opt-in test re-fetches them from a node to prove the fixtures
  still match the chain.
- **API** — against a real PostgreSQL: verdict paths, wallet and chain binding,
  cross-account isolation, pagination, policy versioning, the append-only
  trigger, escalation lifecycle, webhook signature, threat feed.
- **End to end** — the SDK over HTTP to the server to the engine to Postgres.

### Running the fork suite

It needs Foundry and an upstream RPC:

```bash
GUARD_FORK_RPC_URL=https://mainnet.base.org pnpm vitest run packages/simulator
```

The suite starts its own Anvil, forks Base, discovers a funded externally
owned account from recent transfer logs, and drives real transactions through
`AnvilSimulator` — a transfer, an unlimited approval, a revert, three
concurrent simulations, and a full guard decision.

## Latency

Measured on this machine with `pnpm bench`:

| stage | p50 | p95 | p99 |
|---|---|---|---|
| rules engine (pure, 10 rules, 7 movements) | 0.004 ms | 0.008 ms | 0.023 ms |
| API round trip, scripted simulator | 15.6 ms | 18.9 ms | 30.2 ms |
| simulation on an Anvil fork of Base | 75.8 ms | 97.2 ms | 139.4 ms |

The engine is free. The API round trip is Postgres: two reads and one append per
decision. Simulation dominates, five times over — one snapshot, one impersonated
send, one mined block, one call trace, one revert — which is why it is measured
separately and why the timeout around it is hard. The default
`SIMULATION_TIMEOUT_MS` of 3000 ms leaves a wide margin over the p99 measured
here; the fork was pointed at a public RPC, and a local archive node cuts the
upstream state fetches out of that number.

---

## Console opérateur

`apps/dashboard` — Next.js. Built at step 6, when the absence of an interface
became the thing in the way.

```bash
GUARD_API_URL=http://127.0.0.1:3000 GUARD_API_KEY=agk_… pnpm dashboard
```

Journal of decisions, a forensic view of any one of them, the escalation queue
with approve and reject, a YAML policy editor that publishes versions, and API
key management. Every page is a server component and every mutation a server
action: the API key stays in the dashboard process and never reaches a browser.

It is a single-account console with no authentication of its own — put it behind
yours.

See `apps/dashboard/README.md`.

## Deliberately absent

**Broadcasting.** The guard answers and stops. Whoever holds the key decides
what to do with the answer.
