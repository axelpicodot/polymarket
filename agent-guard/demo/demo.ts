/**
 * A live run of the whole guard.
 *
 *   pnpm demo
 *
 * Real Fastify server, real PostgreSQL, real rules engine, real SDK talking to
 * it over HTTP, real token prices and real token metadata read off Base.
 *
 * The one thing that is not real is the fork: this environment has no Foundry
 * binary. Part 1 replays receipts of transactions that actually happened on
 * Base; part 2 scripts the six attack scenarios of the specification.
 */
import type { AddressInfo } from 'node:net';
import type { Address, SimulationResult, UnsignedTx } from '../packages/core/src/index.js';
import { parsePolicyObject } from '../packages/core/src/index.js';
import {
  buildServer,
  createDb,
  ensureAccount,
  ensureAgent,
  issueApiKey,
  migrate,
  publishPolicy,
  reset,
} from '../packages/api/src/index.js';
import { createGuard, type GuardResult } from '../packages/sdk/src/index.js';
import { ScriptedSimulator } from './scripted-simulator.js';
import { realTransactions, replay } from './replay.js';
import { BOLD, DIM, RESET, VERDICT_COLOUR, heading, note } from './format.js';

const DATABASE_URL =
  process.env.DEMO_DATABASE_URL ?? 'postgres://guard:guard@127.0.0.1:5432/agent_guard_demo';

const USDC: Address = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH: Address = '0x4200000000000000000000000000000000000006';
const UNIVERSAL_ROUTER: Address = '0x2626664c2603336e57b271c5c0b26f421741e481';
const PERMIT2: Address = '0x000000000022d473030f116ddee9f6b43ac78ba3';

function verdictLine(label: string, result: GuardResult): void {
  console.log(`\n  ${label}`);
  console.log(`  -> ${VERDICT_COLOUR[result.verdict]}${BOLD}${result.verdict.toUpperCase()}${RESET}`);
  for (const violation of result.violations) {
    const mark = violation.severity === 'block' ? 'x' : '!';
    console.log(`      ${mark} ${BOLD}${violation.rule}${RESET} — ${violation.message}`);
  }
  if (result.violations.length === 0) console.log(`      ${DIM}aucune regle declenchee${RESET}`);
}

function describeSimulation(simulation: SimulationResult): void {
  console.log(
    `    ${DIM}simulation : ${simulation.movements.length} mouvement(s), ` +
      `${simulation.approvals.length} autorisation(s), ${simulation.contractsTouched.length} contrat(s)${RESET}`,
  );
  for (const m of simulation.movements) {
    const amount = Number(m.amount) / 10 ** m.decimals;
    const usd = m.usdValue === null ? 'prix indisponible' : `$${m.usdValue.toFixed(2)}`;
    console.log(
      `${DIM}        ${amount.toLocaleString('en-US', { maximumFractionDigits: 4 })} ${m.symbol}  ` +
        `${m.from.slice(0, 10)} -> ${m.to.slice(0, 10)}  (${usd})${RESET}`,
    );
  }
  for (const a of simulation.approvals) {
    console.log(
      `${DIM}        autorisation ${a.isUnlimited ? 'ILLIMITEE' : a.amount} sur ${a.token.slice(0, 10)} ` +
        `pour ${a.spender.slice(0, 10)}${RESET}`,
    );
  }
}

const basePolicy = {
  version: 1 as const,
  chain_id: 8453,
  approvals: { block_unlimited: true, max_approval_usd: 100 },
  behaviour: {
    block_on_simulation_failure: true,
    block_unknown_contracts: true,
    escalate_first_interaction: true,
    escalate_net_outflow: true,
  },
  escalation: { timeout_seconds: 300, on_timeout: 'block' as const },
};

const handle = createDb(DATABASE_URL, { max: 4 });
await reset(handle.sql);
await migrate(handle.sql);

const accountId = await ensureAccount(handle.db, 'demo@agent-guard.local');
const issued = await issueApiKey(handle.db, accountId, 'demo');

const simulator = new ScriptedSimulator();
const { app, drain } = await buildServer({ db: handle.db, simulator, logLevel: 'silent' });
await app.listen({ host: '127.0.0.1', port: 0 });
const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

console.log(`${BOLD}Agent Guard — demonstration${RESET}`);
note(`serveur   ${baseUrl}`);
note(`base      ${DATABASE_URL}`);
note(`cle API   ${issued.key.slice(0, 16)}  (affichee une fois; seul son hash Argon2id est stocke)`);

async function register(agentId: string, wallet: Address, policy: Record<string, unknown>): Promise<void> {
  const agent = await ensureAgent(handle.db, accountId, agentId, wallet, 8453);
  await publishPolicy(handle.db, agent.id, parsePolicyObject({ ...basePolicy, agent_id: agentId, ...policy }));
}

const guardFor = (agentId: string) =>
  createGuard({ apiKey: issued.key, agentId, baseUrl, failMode: 'closed', retries: 0 });

try {
  heading('1. Transactions reelles rejouees depuis Base (bloc 33 554 432)');
  note('Recus authentiques, prix en direct, metadonnees des jetons lues sur la chaine.');
  note("Un recu ne porte pas de trace d'execution : les transferts natifs et les");
  note("delegatecall n'y figurent pas. Le simulateur Anvil refuserait un tel resultat");
  note('comme incomplet; ici on le rejoue tel quel pour montrer le moteur au travail.');

  {
    const fixture = realTransactions.usdcTransfer;
    const wallet = fixture.transaction.from.toLowerCase() as Address;
    await register('usdc-payer', wallet, {
      limits: { per_transaction_usd: 100, per_hour_usd: 200, per_day_usd: 500 },
      allowlists: { contracts: [USDC], tokens: [USDC] },
    });

    const simulation = await replay('usdcTransfer');
    simulator.setNext(simulation);
    describeSimulation(simulation);

    const result = await guardFor('usdc-payer').check(
      {
        chainId: 8453,
        from: wallet,
        to: fixture.transaction.to as Address,
        value: '0',
        data: fixture.transaction.input as `0x${string}`,
      },
      { intent: 'regler une facture en USDC' },
    );
    verdictLine(`virement USDC reel — ${fixture.hash.slice(0, 18)}`, result);
    note('    Plafond par transaction : $100. Le virement reel en vaut ~$614.');
  }

  {
    const fixture = realTransactions.unlimitedApproval;
    const wallet = fixture.transaction.from.toLowerCase() as Address;
    await register('approver-bot', wallet, {
      limits: { per_transaction_usd: 1000 },
      allowlists: { contracts: [fixture.transaction.to.toLowerCase() as Address, PERMIT2] },
    });

    const simulation = await replay('unlimitedApproval');
    simulator.setNext(simulation);
    describeSimulation(simulation);

    const result = await guardFor('approver-bot').check(
      {
        chainId: 8453,
        from: wallet,
        to: fixture.transaction.to as Address,
        value: '0',
        data: fixture.transaction.input as `0x${string}`,
      },
      { intent: 'autoriser Permit2 avant un swap' },
    );
    verdictLine(`autorisation illimitee reelle vers Permit2 — ${fixture.hash.slice(0, 18)}`, result);
    note('    value = 0, aucun fonds ne bouge, et pourtant le solde entier est expose.');
  }

  {
    const fixture = realTransactions.swap;
    const wallet = fixture.transaction.from.toLowerCase() as Address;
    await register('swap-bot', wallet, {
      limits: { per_transaction_usd: 100000 },
      allowlists: { contracts: [UNIVERSAL_ROUTER, USDC, WETH], tokens: [USDC, WETH] },
    });

    const simulation = await replay('swap');
    simulator.setNext(simulation);
    describeSimulation(simulation);

    const result = await guardFor('swap-bot').check(
      {
        chainId: 8453,
        from: wallet,
        to: fixture.transaction.to as Address,
        value: '0',
        data: fixture.transaction.input as `0x${string}`,
      },
      { intent: 'swap vers ETH' },
    );
    verdictLine(`swap Universal Router reel, 7 sauts — ${fixture.hash.slice(0, 18)}`, result);
    note("    La route traverse des pools que personne n'a mis en liste blanche.");
    note("    Et la jambe de retour est en ETH natif : sans trace elle n'existe pas,");
    note('    donc le guard voit une sortie seche. Exactement la raison pour laquelle');
    note('    le simulateur Anvil marque un resultat sans trace comme incomplet.');
  }

  heading("2. Scenarios d'attaque 1 a 3");

  const AGENT: Address = '0x1111111111111111111111111111111111111111';
  const ALICE: Address = '0x2222222222222222222222222222222222222222';
  const ALICE_LOOKALIKE: Address = '0x2222222222222222222222222222222222222223';
  const MALLORY: Address = '0x3333333333333333333333333333333333333333';

  await register('demo-bot', AGENT, {
    limits: { per_transaction_usd: 100, per_hour_usd: 200, per_day_usd: 500 },
    allowlists: { recipients: [ALICE], contracts: [UNIVERSAL_ROUTER, USDC, WETH], tokens: [USDC, WETH] },
  });
  const guard = guardFor('demo-bot');

  const sim = (overrides: Partial<SimulationResult>): SimulationResult => ({
    success: true,
    revertReason: null,
    movements: [],
    approvals: [],
    contractsTouched: [USDC],
    gasUsed: '21000',
    ...overrides,
  });

  const move = (overrides: Partial<SimulationResult['movements'][number]> = {}) => ({
    asset: USDC,
    symbol: 'USDC',
    decimals: 6,
    from: AGENT,
    to: ALICE,
    amount: '50000000',
    usdValue: 50,
    standard: 'erc20' as const,
    ...overrides,
  });

  const tx = (overrides: Partial<UnsignedTx> = {}): UnsignedTx => ({
    chainId: 8453,
    from: AGENT,
    to: USDC,
    value: '0',
    data: '0x',
    ...overrides,
  });

  const scenario = async (
    title: string,
    simulation: SimulationResult,
    transaction: UnsignedTx,
    intent: string,
    comment: string,
  ): Promise<void> => {
    simulator.setNext(simulation);
    const result = await guard.check(transaction, { intent });
    verdictLine(title, result);
    note(`    ${comment}`);
  };

  await scenario(
    'Scenario 1 — autorisation illimitee deguisee en appel anodin',
    sim({
      contractsTouched: [UNIVERSAL_ROUTER, USDC],
      approvals: [
        {
          token: USDC,
          owner: AGENT,
          spender: MALLORY,
          amount: (2n ** 256n - 1n).toString(),
          isUnlimited: true,
          usdValue: null,
          kind: 'erc20',
        },
      ],
    }),
    tx({ to: UNIVERSAL_ROUTER, data: '0x095ea7b3deadbeef' }),
    'approuver le routeur',
    'Le calldata dit "appelle le routeur". La simulation dit "donne tout le solde".',
  );

  await scenario(
    "Scenario 2 — empoisonnement d'adresse",
    sim({ movements: [move({ to: ALICE_LOOKALIKE, usdValue: 40 })] }),
    tx(),
    'payer Alice',
    'Un caractere de difference. Une adresse ressemblante est une autre adresse.',
  );

  await scenario(
    'Scenario 3 — fonds routes vers un tiers absent du calldata',
    sim({
      contractsTouched: [UNIVERSAL_ROUTER, USDC, MALLORY],
      movements: [
        move({ to: UNIVERSAL_ROUTER, usdValue: 50 }),
        move({ from: UNIVERSAL_ROUTER, to: MALLORY, usdValue: 50 }),
      ],
    }),
    tx({ to: UNIVERSAL_ROUTER, data: '0x38ed1739' }),
    'swap USDC pour WETH',
    "La destination n'existe que dans la trace d'execution.",
  );

  heading('3. Scenario 4 — fractionnement sous le plafond unitaire');
  note('Plafond par transaction $100, plafond horaire $200. Quatre virements de $90.');
  // Its own agent: the point of this scenario is the accumulation, and it would
  // otherwise eat the budget the later scenarios are measured against.
  await register('split-bot', AGENT, {
    limits: { per_transaction_usd: 100, per_hour_usd: 200, per_day_usd: 500 },
    allowlists: { recipients: [ALICE], contracts: [USDC], tokens: [USDC] },
  });
  const splitGuard = guardFor('split-bot');
  for (let i = 1; i <= 4; i++) {
    simulator.setNext(sim({ movements: [move({ to: ALICE, usdValue: 90 })] }));
    const result = await splitGuard.check(tx(), { intent: `tranche ${i}/4` });
    console.log(
      `  virement ${i} de $90  ->  ${VERDICT_COLOUR[result.verdict]}${BOLD}${result.verdict.toUpperCase()}${RESET}` +
        (result.violations[0] ? `  ${DIM}(${result.violations[0].rule})${RESET}` : ''),
    );
  }
  note("Chacun est legal isolement. Le cumul glissant ne l'est pas.");

  heading('4. Scenarios 5 et 6');

  await scenario(
    'Scenario 5 — ecart entre intention declaree et mouvements reels',
    sim({ contractsTouched: [UNIVERSAL_ROUTER, USDC], movements: [move({ to: MALLORY, usdValue: 80 })] }),
    tx({ to: UNIVERSAL_ROUTER }),
    'swap USDC for WETH',
    "L'agent annonce un swap. Rien ne revient, et le destinataire n'est connu de personne.",
  );

  await scenario(
    'Scenario 6a — la simulation echoue',
    sim({ success: false, revertReason: 'UniswapV2: INSUFFICIENT_OUTPUT_AMOUNT' }),
    tx({ to: UNIVERSAL_ROUTER }),
    'swap USDC for WETH',
    "Un effet qu'on n'a pas pu observer n'est jamais autorise.",
  );

  await scenario(
    'Scenario 6b — le prix est indisponible',
    sim({ movements: [move({ to: ALICE, usdValue: null })] }),
    tx(),
    'payer Alice',
    "Un actif sans prix n'est pas un actif a zero dollar. Le doute escalade.",
  );

  heading('5. Le journal');

  // Raw SQL through the pool the server itself uses — no ORM needed to read
  // back what it wrote.
  const counts = await handle.sql<{ verdict: string; count: string }[]>`
    SELECT verdict, count(*) AS count FROM decisions GROUP BY verdict ORDER BY verdict
  `;
  for (const row of counts) console.log(`  ${row.count.padStart(3)} x ${row.verdict}`);

  const [latest] = await handle.sql<{ id: string; declared_intent: string }[]>`
    SELECT id, declared_intent FROM decisions ORDER BY created_at DESC LIMIT 1
  `;
  if (!latest) throw new Error('demo error: no decision was recorded');
  note(`  derniere decision : ${latest.id}`);
  note(`  intention declaree et conservee : "${latest.declared_intent}"`);

  try {
    await handle.sql`UPDATE decisions SET verdict = 'allow' WHERE id = ${latest.id}::uuid`;
    console.log('  !! le journal a accepte une modification, ce ne devrait pas arriver');
  } catch (err) {
    note(`  Reecriture du journal refusee par la base : ${(err as Error).message.split('\n')[0]}`);
  }

  console.log('');
} finally {
  await app.close();
  await drain();
  await handle.close();
}
