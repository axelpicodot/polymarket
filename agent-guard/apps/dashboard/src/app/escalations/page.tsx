import Link from 'next/link';
import { api } from '@/lib/api';
import { Ago, Empty, PageHead, RuleChips, Usd, VerdictBadge } from '@/components/ui';
import { resolveEscalation } from './actions';

export const dynamic = 'force-dynamic';

function remaining(expiresAt: string): { label: string; late: boolean } {
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return { label: 'délai dépassé', late: true };
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return { label: `${minutes} min restantes`, late: false };
  return { label: `${Math.floor(minutes / 60)} h restantes`, late: false };
}

export default async function EscalationsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const { status = 'pending' } = await searchParams;
  const { items } = await api.escalations(status);

  return (
    <>
      <PageHead
        title="Escalades"
        sub="Les décisions qui attendent une réponse humaine. Sans réponse avant l'échéance, la politique tranche à votre place — par défaut, elle bloque. Le silence ne vaut jamais accord."
      />

      <div className="tabs">
        {(['pending', 'approved', 'rejected', 'expired', 'all'] as const).map((s) => (
          <Link key={s} href={`/escalations?status=${s}`} className="tab" data-active={s === status}>
            {{ pending: 'En attente', approved: 'Approuvées', rejected: 'Rejetées', expired: 'Expirées', all: 'Toutes' }[s]}
          </Link>
        ))}
      </div>

      {items.length === 0 ? (
        <div className="card">
          <Empty>
            {status === 'pending' ? 'Rien n’attend de réponse.' : 'Aucune escalade dans cet état.'}
          </Empty>
        </div>
      ) : (
        items.map((e) => {
          const time = remaining(e.expires_at);
          return (
            <section key={e.escalation_id} className="card">
              <header className="card-head">
                <h2 className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <VerdictBadge verdict={e.status === 'pending' ? 'escalate' : e.verdict} />
                  <span>{e.declared_intent ?? 'aucune intention déclarée'}</span>
                  <span className="faint" style={{ fontWeight: 400 }}>
                    {e.agent_id}
                  </span>
                </h2>
                <span className={time.late ? 'usd-unknown mono' : 'faint mono'} style={{ fontSize: 12 }}>
                  {e.status === 'pending' ? time.label : `${e.status} · ${e.resolved_by ?? ''}`}
                </span>
              </header>

              <div className="card-body">
                <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', marginBottom: 12 }}>
                  <div>
                    <div className="stat-label">Montant sortant</div>
                    <div style={{ marginTop: 2 }}>
                      <Usd value={e.usd_value} />
                    </div>
                  </div>
                  <div>
                    <div className="stat-label">Sans réponse</div>
                    <div style={{ marginTop: 2 }} className="mono">
                      {e.on_timeout}
                    </div>
                  </div>
                  <div>
                    <div className="stat-label">Ouverte le</div>
                    <div style={{ marginTop: 2 }}>
                      <Ago iso={e.created_at} />
                    </div>
                  </div>
                </div>

                <RuleChips violations={e.violations} />

                <div style={{ marginTop: 10 }}>
                  {e.violations.map((v, i) => (
                    <div key={i} className="dim" style={{ fontSize: 13 }}>
                      {v.message}
                    </div>
                  ))}
                </div>

                <div className="btn-row" style={{ marginTop: 16 }}>
                  <Link className="btn" href={`/decisions/${e.decision_id}`}>
                    Voir la décision complète
                  </Link>

                  {e.status === 'pending' ? (
                    <>
                      <form action={resolveEscalation} style={{ display: 'contents' }}>
                        <input type="hidden" name="escalation_id" value={e.escalation_id} />
                        <input type="hidden" name="action" value="approve" />
                        <input type="hidden" name="resolved_by" value="console" />
                        <button className="btn-approve" type="submit">
                          Approuver
                        </button>
                      </form>
                      <form action={resolveEscalation} style={{ display: 'contents' }}>
                        <input type="hidden" name="escalation_id" value={e.escalation_id} />
                        <input type="hidden" name="action" value="reject" />
                        <input type="hidden" name="resolved_by" value="console" />
                        <button className="btn-reject" type="submit">
                          Rejeter
                        </button>
                      </form>
                    </>
                  ) : null}
                </div>
              </div>
            </section>
          );
        })
      )}
    </>
  );
}
