import Link from 'next/link';
import { api } from '@/lib/api';
import { Address, Ago, Empty, PageHead } from '@/components/ui';

export const dynamic = 'force-dynamic';

export default async function PoliciesPage() {
  const { items: agents } = await api.agents();

  return (
    <>
      <PageHead
        title="Politiques"
        sub="Une politique par agent. Publier une modification crée une nouvelle version : rien n'est écrasé, et chaque décision passée continue de désigner la version qui l'a produite."
      />

      <section className="card">
        {agents.length === 0 ? (
          <Empty>Aucun agent enregistré.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Agent</th>
                <th>Portefeuille</th>
                <th>Chaîne</th>
                <th>Version active</th>
                <th>Décisions</th>
                <th>Dernière activité</th>
              </tr>
            </thead>
            <tbody>
              {agents.map((a) => (
                <tr key={a.agent_id}>
                  <td>
                    <Link href={`/policies/${encodeURIComponent(a.agent_id)}`} className="row-link">
                      <strong>{a.agent_id}</strong>
                    </Link>
                  </td>
                  <td>
                    <Address value={a.wallet_address} />
                  </td>
                  <td className="mono">{a.chain_id}</td>
                  <td className="mono">{a.active_policy_version ?? '—'}</td>
                  <td className="mono">{a.decision_count}</td>
                  <td>
                    {a.last_decision_at ? <Ago iso={a.last_decision_at} /> : <span className="faint">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
