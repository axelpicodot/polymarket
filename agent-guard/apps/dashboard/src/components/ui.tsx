import Link from 'next/link';
import type { Verdict, Violation } from '@/lib/api';

export function VerdictBadge({ verdict }: { verdict: Verdict | 'pending' }) {
  return <span className={`verdict verdict-${verdict}`}>{verdict}</span>;
}

/** Addresses are long and mostly noise; the ends are what a human compares. */
export function Address({ value, full = false }: { value: string; full?: boolean }) {
  if (full) return <span className="mono">{value}</span>;
  return (
    <span className="mono" title={value}>
      {value.slice(0, 10)}…{value.slice(-6)}
    </span>
  );
}

export function RuleChips({ violations }: { violations: Violation[] }) {
  if (violations.length === 0) return <span className="faint">—</span>;
  return (
    <div className="rules">
      {violations.map((v, i) => (
        <span key={`${v.rule}-${i}`} className={`rule rule-${v.severity}`}>
          {v.rule}
        </span>
      ))}
    </div>
  );
}

export function Usd({ value }: { value: number | null }) {
  if (value === null) {
    return (
      <span className="usd-unknown mono" title="aucun prix disponible — le moteur escalade">
        non valorisé
      </span>
    );
  }
  return <span className="mono">${value.toFixed(2)}</span>;
}

export function Ago({ iso }: { iso: string }) {
  const date = new Date(iso);
  return (
    <span className="mono faint" title={date.toISOString()}>
      {date.toISOString().replace('T', ' ').slice(0, 19)}
    </span>
  );
}

export function Card({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="card">
      <header className="card-head">
        <h2 className="card-title">{title}</h2>
        {action}
      </header>
      <div className="card-body">{children}</div>
    </section>
  );
}

export function TableCard({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="card">
      <header className="card-head">
        <h2 className="card-title">{title}</h2>
        {action}
      </header>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function PageHead({ title, sub }: { title: string; sub?: string }) {
  return (
    <div className="page-head">
      <h1 className="page-title">{title}</h1>
      {sub ? <p className="page-sub">{sub}</p> : null}
    </div>
  );
}

export function DecisionLink({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <Link href={`/decisions/${id}`} className="row-link">
      {children}
    </Link>
  );
}
