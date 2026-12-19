import type { HatContext, SessionPlaybackReport } from './types.ts';
import { invalidField } from './errors.ts';
import { fields, text } from './input.ts';

export function ignoreScrobbleFor(recordListen: unknown): boolean {
  if (recordListen === undefined) return false;
  if (typeof recordListen !== 'boolean') {
    invalidField('recordListen', 'recordListen must be a boolean');
  }
  return !recordListen;
}

/** Wire values only. Identity, device label, ordering and listens belong to core. */
export function playbackReport(context: HatContext): SessionPlaybackReport {
  const body = fields(context, [
    'songId',
    'run',
    'sequence',
    'state',
    'positionMs',
    'playbackRate',
    'recordListen',
  ]);
  const trackId = text(body, 'songId');
  if (!trackId.trim()) invalidField('songId', 'songId must not be empty');
  for (const key of ['run', 'sequence', 'positionMs']) {
    if (
      !Number.isSafeInteger(body[key]) ||
      (body[key] as number) < (key === 'run' ? 1 : 0)
    ) {
      invalidField(
        key,
        `${key} must be a ${
          key === 'run' ? 'positive' : 'non-negative'
        } safe integer`,
      );
    }
  }
  const state = body.state;
  if (
    state !== 'starting' && state !== 'playing' && state !== 'paused' &&
    state !== 'stopped'
  ) {
    invalidField(
      'state',
      'state must be starting, playing, paused or stopped',
    );
  }
  const playbackRate = body.playbackRate === undefined ? 1 : body.playbackRate;
  if (
    typeof playbackRate !== 'number' || !Number.isFinite(playbackRate) ||
    playbackRate <= 0
  ) {
    invalidField(
      'playbackRate',
      'playbackRate must be a finite positive number',
    );
  }
  const auth = context.state.auth;
  const identity = auth.kind === 'session'
    ? { sessionId: auth.sessionId }
    : { apiKeyId: auth.apiKeyId };
  return {
    userId: context.state.user.id,
    ...identity,
    trackId,
    run: body.run as number,
    sequence: body.sequence as number,
    state,
    positionMs: body.positionMs as number,
    playbackRate,
    ignoreScrobble: ignoreScrobbleFor(body.recordListen),
  };
}
