'use client';

import { useActionState } from 'react';
import { createKey, type KeyState } from './actions';

const INITIAL: KeyState = { error: null, issued: null };

export function CreateKey() {
  const [state, action, pending] = useActionState(createKey, INITIAL);

  return (
    <>
      <form action={action} className="btn-row" style={{ alignItems: 'stretch' }}>
        <input type="text" name="label" placeholder="libellé, ex. « dashboard » ou « trading-bot-01 »" />
        <button type="submit" disabled={pending} style={{ whiteSpace: 'nowrap' }}>
          {pending ? 'Émission…' : 'Émettre une clé'}
        </button>
      </form>

      {state.error ? (
        <div className="banner banner-danger" style={{ marginTop: 12 }}>
          {state.error}
        </div>
      ) : null}

      {state.issued ? (
        <div className="banner banner-warn" style={{ marginTop: 12 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Copiez-la maintenant.</div>
          <div className="mono" style={{ wordBreak: 'break-all', color: 'var(--text)' }}>
            {state.issued}
          </div>
          <div style={{ marginTop: 6, fontSize: 12 }}>
            Seul son hash Argon2id est conservé. Ni cette console ni le serveur ne pourront la
            réafficher.
          </div>
        </div>
      ) : null}
    </>
  );
}
