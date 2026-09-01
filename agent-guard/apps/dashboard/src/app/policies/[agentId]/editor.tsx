'use client';

import { useActionState } from 'react';
import { publishPolicy, type PublishState } from './actions';

const INITIAL: PublishState = { error: null, version: null };

export function PolicyEditor({ agentId, yaml }: { agentId: string; yaml: string }) {
  const [state, action, pending] = useActionState(publishPolicy, INITIAL);

  return (
    <form action={action}>
      <input type="hidden" name="agent_id" value={agentId} />
      <textarea name="yaml" defaultValue={yaml} rows={26} spellCheck={false} />

      {state.error ? (
        <div className="banner banner-danger" style={{ marginTop: 12 }}>
          {state.error}
        </div>
      ) : null}
      {state.version ? (
        <div className="banner" style={{ marginTop: 12, color: 'var(--allow)', borderColor: '#35c37d44' }}>
          Version {state.version} publiée. Les versions précédentes restent consultables.
        </div>
      ) : null}

      <div className="btn-row" style={{ marginTop: 12 }}>
        <button type="submit" disabled={pending}>
          {pending ? 'Publication…' : 'Publier une nouvelle version'}
        </button>
        <span className="faint" style={{ fontSize: 12 }}>
          Validée par le même schéma que le moteur. Une politique invalide est refusée, pas tronquée.
        </span>
      </div>
    </form>
  );
}
