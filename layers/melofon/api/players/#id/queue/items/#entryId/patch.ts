import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, invalidField } from '#melofon/errors.ts';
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
  const id = entryId(request.params.entryId);
  return core(async () => {
    const playback = context.app.players.get(playerId(request.params.id));
    const { entry, position } = await playback.queueMove(
      id,
      Number(body.position),
      version,
      source(request, context),
    );
    const prefix = await context.app.publicAddress.prefix();
    return { entry: queueEntryPayload(entry, position, prefix) };
  });
}
