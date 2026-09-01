import { api } from '@/lib/api';
import { Ago, Card, Empty, PageHead } from '@/components/ui';
import { CreateKey } from './create-key';
import { revokeKey } from './actions';

export const dynamic = 'force-dynamic';

export default async function KeysPage() {
  const { items } = await api.keys();

  return (
    <>
      <PageHead
        title="Clés API"
        sub="Les agents s'authentifient avec ces clés. Seul le préfixe est conservé en clair, comme index de recherche ; le reste est un hash Argon2id."
      />

      <Card title="Émettre une clé">
        <CreateKey />
      </Card>

      <section className="card">
        <header className="card-head">
          <h2 className="card-title">{items.length} clé(s)</h2>
        </header>

        {items.length === 0 ? (
          <Empty>Aucune clé.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Libellé</th>
                <th>Préfixe</th>
                <th>État</th>
                <th>Créée</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((k) => (
                <tr key={k.id}>
                  <td>
                    {k.label ?? <span className="faint">sans libellé</span>}
                    {k.current ? (
                      <span className="pill" style={{ marginLeft: 8 }}>
                        clé de cette console
                      </span>
                    ) : null}
                  </td>
                  <td className="mono">agk_{k.key_prefix}…</td>
                  <td>
                    {k.revoked_at ? (
                      <span className="pill pill-revoked">révoquée</span>
                    ) : (
                      <span className="pill pill-active">active</span>
                    )}
                  </td>
                  <td>
                    <Ago iso={k.created_at} />
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    {k.revoked_at || k.current ? null : (
                      <form action={revokeKey}>
                        <input type="hidden" name="key_id" value={k.id} />
                        <button className="btn-reject" type="submit">
                          Révoquer
                        </button>
                      </form>
                    )}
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
