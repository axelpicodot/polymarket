import Link from 'next/link';
import { api, type DecisionSummary } from '@/lib/api';
import { Address, Ago, Empty, PageHead, RuleChips, Usd, VerdictBadge } from '@/components/ui';

export const dynamic = 'force-dynamic';

function counts(items: DecisionSummary[]) {
  return {
    allow: items.filter((d) => d.verdict === 'allow').length,
    block: items.filter((d) => d.verdict === 'block').length,
    escalate: items.filter((d) => d.verdict === 'escalate').length,
  };
}

export default async function JournalPage({
  searchParams,
}: {
  searchParams: Promise<{ agent?: string; cursor?: string }>;
}) {
  const params = await searchParams;
  const { items: agents } = await api.agents();

  if (agents.length === 0) {
    return (
      <>
        <PageHead title="Journal des décisions" />
        <div className="card">
          <Empty>
            Aucun agent enregistré. Déposez une politique YAML dans <span className="mono">POLICY_DIR</span>{' '}
            et redémarrez l&apos;API, ou publiez-en une sur <span className="mono">POST /v1/policies</span>.
          </Empty>
        </div>
      </>
    );
  }

  // Without an explicit choice, land where something is happening: the agent
  // with the most recent decision, not the one that sorts first.
  const busiest = [...agents].sort(
    (a, b) =>
      new Date(b.last_decision_at ?? 0).getTime() - new Date(a.last_decision_at ?? 0).getTime() ||
      b.decision_count - a.decision_count,
  )[0]!;
  const selected = agents.find((a) => a.agent_id === params.agent) ?? busiest;
  const page = await api.decisions(selected.agent_id, 50, params.cursor);
  const stat = counts(page.items);

  return (
    <>
      <PageHead
        title="Journal des décisions"
        sub="Chaque ligne est une transaction que l'agent a soumise avant signature, avec le verdict et les règles qui l'ont produit. Le journal est en append-only : rien n'y est modifié après coup."
      />

      {agents.length > 1 ? (
        <div className="tabs">
          {agents.map((a) => (
            <Link
              key={a.agent_id}
              href={`/?agent=${encodeURIComponent(a.agent_id)}`}
              className="tab"
              data-active={a.agent_id === selected.agent_id}
            >
              {a.agent_id}
            </Link>
          ))}
        </div>
      ) : null}

      <div className="stats">
        <div className="stat">
          <div className="stat-label">Portefeuille surveillé</div>
          <div className="stat-value mono" style={{ fontSize: 14, marginTop: 8 }}>
            <Address value={selected.wallet_address} />
          </div>
        </div>
        <div className="stat stat-allow">
          <div className="stat-label">Autorisées</div>
          <div className="stat-value">{stat.allow}</div>
        </div>
        <div className="stat stat-block">
          <div className="stat-label">Bloquées</div>
          <div className="stat-value">{stat.block}</div>
        </div>
        <div className="stat stat-escalate">
          <div className="stat-label">Escaladées</div>
          <div className="stat-value">{stat.escalate}</div>
        </div>
      </div>

      <section className="card">
        <header className="card-head">
          <h2 className="card-title">
            {selected.agent_id}
            <span className="faint" style={{ fontWeight: 400, marginLeft: 8 }}>
              politique v{selected.active_policy_version ?? '—'} · {selected.decision_count} décision(s)
            </span>
          </h2>
          <Link className="btn" href={`/policies/${encodeURIComponent(selected.agent_id)}`}>
            Voir la politique
          </Link>
        </header>

        {page.items.length === 0 ? (
          <Empty>Aucune décision pour cet agent.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Verdict</th>
                <th>Intention déclarée</th>
                <th>Règles déclenchées</th>
                <th style={{ textAlign: 'right' }}>Sortie</th>
                <th>Horodatage</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((d) => (
                <tr key={d.decision_id}>
                  <td>
                    <Link href={`/decisions/${d.decision_id}`}>
                      <VerdictBadge verdict={d.verdict} />
                    </Link>
                  </td>
                  <td>
                    <Link href={`/decisions/${d.decision_id}`} className="row-link">
                      {d.declared_intent ?? <span className="faint">— aucune intention déclarée</span>}
                      <div className="faint mono" style={{ fontSize: 11, marginTop: 2 }}>
                        vers <Address value={d.transaction.to} />
                      </div>
                    </Link>
                  </td>
                  <td>
                    <RuleChips violations={d.violations} />
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <Usd value={d.usd_value} />
                  </td>
                  <td>
                    <Ago iso={d.created_at} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {page.next_cursor ? (
          <div style={{ padding: 12, borderTop: '1px solid var(--border)' }}>
            <Link
              className="btn"
              href={`/?agent=${encodeURIComponent(selected.agent_id)}&cursor=${encodeURIComponent(page.next_cursor)}`}
            >
              Page suivante
            </Link>
          </div>
        ) : null}
      </section>
    </>
  );
}
