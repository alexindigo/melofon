import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, fail, invalidField } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { playerId, queueEntryPayload } from '#melofon/players.ts';
import { entryId, expectedVersion } from '#melofon/queue-edit.ts';

export default function (request: HatRequest, context: HatContext) {
  const body = fields(context, ['position', 'expectedVersion']);
  if (!Number.isSafeInteger(body.position) || Number(body.position) < 0) {
    invalidField('position', 'position must be a nonnegative integer');
  }
  const version = expectedVersion(body.expectedVersion);
  const entry = entryId(request.params.entryId);
  return core(async () => {
    const playback = context.app.players.get(playerId(request.params.id));
    await playback.queueMove(
      entry,
      Number(body.position),
      version,
      source(request, context),
    );
    const { items } = playback.queueView();
    const position = items.findIndex((item) => item.id === entry);
    if (position === -1) fail(404, 'not_found', 'Queue entry not found');
    return { entry: queueEntryPayload(items[position], position) };
  });
}
