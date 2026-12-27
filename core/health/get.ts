// A memory-only probe: a busy disk is diagnostic, not a reason to restart.
const DATABASE_WAIT_MS = 10000;

export default function (
  _request: unknown,
  context: {
    app: {
      store?: { health(): { ok: boolean; waitingMs?: number } } | null;
      persistence?: {
        health(): { pendingWrites: number };
        hasFailedWrites(): boolean;
      };
    };
  },
) {
  const database = context.app.store?.health();
  if (!database?.ok) {
    return Response.json({ ok: false }, { status: 503 });
  }
  if (context.app.persistence?.hasFailedWrites()) {
    return Response.json({
      ok: false,
      persistence: context.app.persistence.health(),
    }, { status: 503 });
  }
  if (
    database.waitingMs !== undefined && database.waitingMs > DATABASE_WAIT_MS
  ) {
    return { ok: true, database: { waitingMs: database.waitingMs } };
  }
  return { ok: true };
}
