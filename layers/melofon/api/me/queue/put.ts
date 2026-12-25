import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, fail, invalidField } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import { savedQueue } from '#melofon/queue.ts';
import { expectedVersion } from '#melofon/queue-edit.ts';

export const jsonMaxBytesSetting = 'melofon.queueJsonMaxBytes';

export default async function (_request: HatRequest, context: HatContext) {
  const body = fields(context, [
    'songIds',
    'currentIndex',
    'positionMs',
    'expectedVersion',
  ]);
  const version = expectedVersion(body.expectedVersion);
  const songIds = body.songIds;
  if (!Array.isArray(songIds) || songIds.some((id) => typeof id !== 'string')) {
    invalidField('songIds', 'songIds must be an array of strings');
  }
  for (const key of ['currentIndex', 'positionMs']) {
    if (
      body[key] !== undefined &&
      (!Number.isSafeInteger(body[key]) || (body[key] as number) < 0)
    ) invalidField(key, `${key} must be a non-negative integer`);
  }
  const currentIndex = body.currentIndex as number | undefined;
  if (songIds.length > 0 && (currentIndex ?? 0) >= songIds.length) {
    invalidField(
      'currentIndex',
      'currentIndex must identify an entry in the queue',
    );
  }
  const session =
    (await core(() => context.app.sessions.list(context.state.user.id))).find((
      s,
    ) => s.id === context.state.sessionId);
  if (!session) fail(401, 'unauthenticated', 'Sign in required');
  const saved = await core(() =>
    context.app.clientQueue.saveByUserId(context.state.user.id, {
      trackIds: songIds,
      currentIndex,
      positionMs: body.positionMs as number | undefined,
      changedBy: session.deviceName,
      expectedVersion: version,
    })
  );
  return savedQueue(saved) satisfies SentResponse<'PUT /me/queue'>;
}
