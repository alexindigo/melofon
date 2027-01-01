/** Refusals caused by the driver's moving queues and unavailable outputs. */
export function expectedRefusal(status: number, code: string) {
  return status === 404 &&
      ['not_found', 'missing_entry', 'missing_add_anchor', 'missing_reference']
        .includes(code) ||
    status === 409 &&
      [
        'no_target',
        'target_unavailable',
        'playback_cancelled',
        'episode_not_downloaded',
        'queue_conflict',
        'speaker_busy',
        'speaker_in_use',
        'speaker_owner_conflict',
        'not_adopted',
      ].includes(code);
}

export class ActionFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly reported = false,
    cause?: unknown,
  ) {
    super(cause === undefined ? `${status} ${code}` : String(cause), { cause });
  }
}

export function actionProblem(error: unknown) {
  return !(error instanceof ActionFailure) ||
    !error.reported && !expectedRefusal(error.status, error.code);
}

export function restartReadFailure(error: unknown, interrupted: boolean) {
  const transport = error instanceof TypeError ||
    error instanceof DOMException &&
      ['AbortError', 'TimeoutError'].includes(error.name);
  return interrupted && transport
    ? new ActionFailure(0, 'restart_interrupted', true, error)
    : error;
}

/** Each owner is released even if another owner or the ingress stop fails. */
export async function closeHousehold(
  pages: readonly { close(): Promise<unknown> }[],
  ingress: { stop(): Promise<unknown>; waitForExit(): Promise<unknown> },
) {
  const results = await Promise.allSettled(
    pages.map(async (p) => await p.close()),
  );
  const errors = results.flatMap((r) =>
    r.status === 'rejected' ? [r.reason] : []
  );
  for (const release of [() => ingress.stop(), () => ingress.waitForExit()]) {
    try {
      await release();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) {
    throw new AggregateError(errors, 'Household browser cleanup failed');
  }
}

/** Without its key a person's requests would only be left out, not fail. */
export function sessionKey(who: string, status: number, text: string): string {
  let key: unknown;
  try {
    key = JSON.parse(text).key;
  } catch { /* no answer of ours */ }
  if (status < 200 || status > 299 || typeof key !== 'string' || !key) {
    throw new Error(`Sign-in of ${who} gave no key: ${status}`);
  }
  return key;
}

/** A deadline which passed only because the driver itself stood still then:
 * without that time the answer was not late. It says nothing about the server. */
export function ownTimeout(
  error: unknown,
  tookMs: number,
  stoodStillMs: number,
  limitMs: number,
) {
  return error instanceof DOMException && error.name === 'TimeoutError' &&
    tookMs - stoodStillMs < limitMs;
}
