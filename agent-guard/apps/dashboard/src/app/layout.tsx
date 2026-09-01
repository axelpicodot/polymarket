import type { Metadata } from 'next';
import Link from 'next/link';
import { api } from '@/lib/api';
import './globals.css';

export const metadata: Metadata = {
  title: 'Agent Guard',
  description: 'Journal des décisions, escalades et politiques.',
};

export const dynamic = 'force-dynamic';

async function pendingCount(): Promise<number | null> {
  try {
    const { items } = await api.escalations('pending');
    return items.length;
  } catch {
    return null;
  }
}

async function health(): Promise<string> {
  try {
    const { status } = await api.health();
    return status;
  } catch {
    return 'injoignable';
  }
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const [pending, status] = await Promise.all([pendingCount(), health()]);

  return (
    <html lang="fr">
      <body>
        <div className="shell">
          <aside className="sidebar">
            <div className="brand">
              <div className="brand-mark">AG</div>
              <div>
                <div className="brand-name">Agent Guard</div>
                <div className="brand-sub">console opérateur</div>
              </div>
            </div>

            <nav className="nav">
              <div className="nav-section">Surveillance</div>
              <Link className="nav-item" href="/">
                Journal des décisions
              </Link>
              <Link className="nav-item" href="/escalations">
                Escalades
                {pending && pending > 0 ? <span className="nav-count">{pending}</span> : null}
              </Link>
              <div className="nav-section" style={{ marginTop: 14 }}>
                Configuration
              </div>
              <Link className="nav-item" href="/policies">
                Politiques
              </Link>
              <Link className="nav-item" href="/keys">
                Clés API
              </Link>
            </nav>

            <div className="sidebar-foot">
              <div>
                API&nbsp;
                <span style={{ color: status === 'ok' ? 'var(--allow)' : 'var(--block)' }}>{status}</span>
              </div>
              <div style={{ marginTop: 4 }}>{process.env.GUARD_API_URL ?? 'http://127.0.0.1:3000'}</div>
            </div>
          </aside>

          <main className="main">{children}</main>
        </div>
      </body>
    </html>
  );
}
