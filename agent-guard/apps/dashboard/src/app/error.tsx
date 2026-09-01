'use client';

export default function Error({ error }: { error: Error }) {
  return (
    <div>
      <h1 className="page-title">Quelque chose n&apos;a pas répondu</h1>
      <div className="banner banner-danger" style={{ marginTop: 12 }}>
        {error.message}
      </div>
      <p className="dim" style={{ marginTop: 16 }}>
        Vérifiez que l&apos;API tourne et que <span className="mono">GUARD_API_KEY</span> est valide.
      </p>
    </div>
  );
}
