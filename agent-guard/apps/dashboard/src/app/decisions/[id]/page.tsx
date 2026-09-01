import Link from 'next/link';
import { notFound } from 'next/navigation';
import { GuardApiError, api, type Movement } from '@/lib/api';
import { Address, Ago, Card, PageHead, Usd, VerdictBadge } from '@/components/ui';
import { ViolationList } from '@/components/violations';

export const dynamic = 'force-dynamic';

function amountOf(m: Movement): string {
  const value = Number(m.amount) / 10 ** m.decimals;
  return value.toLocaleString('fr-FR', { maximumFractionDigits: 6 });
}

export default async function DecisionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  let decision;
  try {
    decision = await api.decision(id);
  } catch (err) {
    if (err instanceof GuardApiError && err.status === 404) notFound();
    throw err;
  }

  const { simulation, spend_state: state } = decision;
  const outflows = simulation.movements.filter(
    (m) => m.from.toLowerCase() === decision.transaction.from.toLowerCase(),
  );
  const inflows = simulation.movements.filter(
    (m) => m.to.toLowerCase() === decision.transaction.from.toLowerCase(),
  );

  return (
    <>
      <div style={{ marginBottom: 12 }}>
        <Link href="/" className="faint" style={{ fontSize: 12 }}>
          ← Journal
        </Link>
      </div>

      <div className="page-head" style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
        <VerdictBadge verdict={decision.verdict} />
        <div>
          <h1 className="page-title" style={{ margin: 0 }}>
            {decision.declared_intent ?? 'Décision'}
          </h1>
          <p className="page-sub mono" style={{ fontSize: 12 }}>
            {decision.decision_id}
          </p>
        </div>
      </div>

      {simulation.incomplete ? (
        <div className="banner banner-danger" style={{ marginBottom: 16 }}>
          La simulation n&apos;a pas abouti — l&apos;effet de cette transaction n&apos;a pas pu être
          observé. Un résultat incomplet n&apos;est jamais autorisé.
        </div>
      ) : null}

      <div className="grid-2">
        <Card title="Règles déclenchées">
          <ViolationList violations={decision.violations} />
        </Card>

        <div>
          <Card title="Transaction soumise">
            <dl className="kv">
              <dt>Émetteur</dt>
              <dd>
                <Address value={decision.transaction.from} full />
              </dd>
              <dt>Destinataire</dt>
              <dd>
                <Address value={decision.transaction.to} full />
              </dd>
              <dt>Valeur native</dt>
              <dd>{decision.transaction.value} wei</dd>
              <dt>Calldata</dt>
              <dd>
                {decision.transaction.data.length > 74
                  ? `${decision.transaction.data.slice(0, 74)}…`
                  : decision.transaction.data}
              </dd>
              <dt>Chaîne</dt>
              <dd>{decision.transaction.chainId}</dd>
              {decision.trace_id ? (
                <>
                  <dt>Trace</dt>
                  <dd>{decision.trace_id}</dd>
                </>
              ) : null}
            </dl>
            <p className="faint" style={{ fontSize: 12, marginTop: 14, marginBottom: 0 }}>
              Rien n&apos;a été décidé sur ces champs. Le verdict porte sur la simulation ci-dessous.
            </p>
          </Card>

          <Card title="État au moment de l'évaluation">
            <dl className="kv">
              <dt>Horloge injectée</dt>
              <dd>{state.now}</dd>
              <dt>Dépensé sur 1 h</dt>
              <dd>${state.spentLastHourUsd.toFixed(2)}</dd>
              <dt>Dépensé sur 24 h</dt>
              <dd>${state.spentLastDayUsd.toFixed(2)}</dd>
              <dt>Contreparties connues</dt>
              <dd>{state.knownCounterparties.length}</dd>
              <dt>Renseignement menaces</dt>
              <dd>
                {state.threatAddresses && state.threatAddresses.length > 0 ? (
                  state.threatAddresses.map((t) => (
                    <div key={t.address} style={{ color: 'var(--block)' }}>
                      {t.address} · {t.category} · {t.source}
                    </div>
                  ))
                ) : (
                  <span className="faint">aucune correspondance</span>
                )}
              </dd>
            </dl>
            <p className="faint" style={{ fontSize: 12, marginTop: 14, marginBottom: 0 }}>
              Conservé avec la décision : c&apos;est ce qui permet de la rejouer à l&apos;identique
              plutôt que de la recalculer contre un monde qui a bougé.
            </p>
          </Card>
        </div>
      </div>

      <section className="card" style={{ marginTop: 16 }}>
        <header className="card-head">
          <h2 className="card-title">
            Simulation
            <span className="faint" style={{ fontWeight: 400, marginLeft: 8 }}>
              {simulation.success ? 'succès' : `échec — ${simulation.revertReason ?? 'raison inconnue'}`} ·{' '}
              {simulation.gasUsed} gas · {simulation.contractsTouched.length} contrat(s) touché(s)
            </span>
          </h2>
          <Ago iso={decision.created_at} />
        </header>

        <div className="card-body">
          <h3 style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'var(--text-faint)', margin: '0 0 10px' }}>
            Sorties ({outflows.length})
          </h3>
          {outflows.length === 0 ? (
            <p className="faint" style={{ marginTop: 0 }}>Rien ne quitte le portefeuille.</p>
          ) : (
            outflows.map((m, i) => (
              <div key={i} className="flow" style={{ marginBottom: 6 }}>
                <span className="amount">
                  {amountOf(m)} {m.symbol}
                </span>
                <span className="flow-arrow">→</span>
                <Address value={m.to} />
                <span className="usd">
                  <Usd value={m.usdValue} />
                </span>
              </div>
            ))
          )}

          {inflows.length > 0 ? (
            <>
              <h3 style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'var(--text-faint)', margin: '18px 0 10px' }}>
                Entrées ({inflows.length})
              </h3>
              {inflows.map((m, i) => (
                <div key={i} className="flow" style={{ marginBottom: 6 }}>
                  <Address value={m.from} />
                  <span className="flow-arrow">→</span>
                  <span className="amount">
                    {amountOf(m)} {m.symbol}
                  </span>
                  <span className="usd">
                    <Usd value={m.usdValue} />
                  </span>
                </div>
              ))}
            </>
          ) : null}

          {simulation.approvals.length > 0 ? (
            <>
              <h3 style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'var(--text-faint)', margin: '18px 0 10px' }}>
                Autorisations accordées ({simulation.approvals.length})
              </h3>
              {simulation.approvals.map((a, i) => (
                <div key={i} className="flow" style={{ marginBottom: 6 }}>
                  <Address value={a.token} />
                  <span className="flow-arrow">→</span>
                  <Address value={a.spender} />
                  <span className={a.isUnlimited ? 'usd-unknown' : 'usd'}>
                    {a.isUnlimited ? 'ILLIMITÉE' : `${a.amount} unités`}
                  </span>
                </div>
              ))}
            </>
          ) : null}

          <h3 style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: '0.07em', color: 'var(--text-faint)', margin: '18px 0 10px' }}>
            Contrats dont le code a tourné
          </h3>
          <div className="rules">
            {simulation.contractsTouched.length === 0 ? (
              <span className="faint">aucun</span>
            ) : (
              simulation.contractsTouched.map((c) => (
                <span key={c} className="rule">
                  {c}
                </span>
              ))
            )}
          </div>
        </div>
      </section>
    </>
  );
}
