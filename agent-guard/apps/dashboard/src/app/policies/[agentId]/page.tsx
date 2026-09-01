import Link from 'next/link';
import { notFound } from 'next/navigation';
import { GuardApiError, api } from '@/lib/api';
import { Address, Ago, Card, PageHead } from '@/components/ui';
import { toPolicyYaml } from '@/lib/policy-yaml';
import { PolicyEditor } from './editor';

export const dynamic = 'force-dynamic';

export default async function PolicyPage({ params }: { params: Promise<{ agentId: string }> }) {
  const { agentId } = await params;

  let policy;
  try {
    policy = await api.policy(decodeURIComponent(agentId));
  } catch (err) {
    if (err instanceof GuardApiError && err.status === 404) notFound();
    throw err;
  }

  const yaml = toPolicyYaml(policy.document);

  return (
    <>
      <div style={{ marginBottom: 12 }}>
        <Link href="/policies" className="faint" style={{ fontSize: 12 }}>
          ← Politiques
        </Link>
      </div>

      <PageHead
        title={policy.agent_id}
        sub={`Version ${policy.version} active. Publier une modification crée la version suivante et bascule le drapeau actif.`}
      />

      <div className="grid-2">
        <Card title="Éditeur">
          <PolicyEditor agentId={policy.agent_id} yaml={yaml} />
        </Card>

        <div>
          <Card title="Agent">
            <dl className="kv">
              <dt>Portefeuille lié</dt>
              <dd>
                <Address value={policy.wallet_address} full />
              </dd>
              <dt>Chaîne</dt>
              <dd>{policy.chain_id}</dd>
              <dt>Version active</dt>
              <dd>{policy.version}</dd>
              <dt>Publiée le</dt>
              <dd>
                <Ago iso={policy.created_at} />
              </dd>
            </dl>
            <p className="faint" style={{ fontSize: 12, marginTop: 14, marginBottom: 0 }}>
              Le portefeuille est immuable : le guard refuse d&apos;évaluer une transaction émise depuis
              une autre adresse, quoi que dise la politique.
            </p>
          </Card>

          <Card title={`Historique — ${policy.versions.length} version(s)`}>
            <table>
              <tbody>
                {policy.versions.map((v) => (
                  <tr key={v.version}>
                    <td style={{ width: 70 }} className="mono">
                      v{v.version}
                    </td>
                    <td>
                      {v.active ? <span className="pill pill-active">active</span> : <span className="pill">archivée</span>}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <Ago iso={v.created_at} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </div>
      </div>
    </>
  );
}
