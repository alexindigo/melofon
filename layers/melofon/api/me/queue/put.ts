import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, invalidField } from '#melofon/errors.ts';
import { credentialLabel } from '#melofon/auth.ts';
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
  const changedBy = await credentialLabel(context);
  const saved = await core(() =>
    context.app.clientQueue.saveByUserId(context.state.user.id, {
      trackIds: songIds,
      currentIndex,
      positionMs: body.positionMs as number | undefined,
      changedBy,
      expectedVersion: version,
    })
  );
  return savedQueue(saved);
}
