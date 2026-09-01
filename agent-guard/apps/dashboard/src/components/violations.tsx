import type { Violation } from '@/lib/api';

/**
 * A violation is the whole reason the operator is on this page, so it gets the
 * rule, the sentence, and the numbers the rule actually compared.
 */
export function ViolationList({ violations }: { violations: Violation[] }) {
  if (violations.length === 0) {
    return <p className="dim">Aucune règle déclenchée. La transaction satisfait la politique.</p>;
  }

  return (
    <div>
      {violations.map((v, i) => (
        <article key={`${v.rule}-${i}`} className={`violation violation-${v.severity}`}>
          <div className="violation-head">
            <span className={`rule rule-${v.severity}`}>{v.rule}</span>
            <span className="faint" style={{ fontSize: 11 }}>
              {v.severity}
            </span>
          </div>
          <div className="violation-msg">{v.message}</div>
          {v.detail && Object.keys(v.detail).length > 0 ? (
            <pre className="violation-detail">{JSON.stringify(v.detail, null, 2)}</pre>
          ) : null}
        </article>
      ))}
    </div>
  );
}
