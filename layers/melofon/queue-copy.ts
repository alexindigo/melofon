import type { HatContext, HatRequest } from './types.ts';
import { core, invalidField } from './errors.ts';
import { decodeNumericId } from './ids.ts';
import { fields } from './input.ts';
import { source } from './libraries.ts';
import { playerId } from './players.ts';
import { expectedVersion, queueDestination } from './queue-edit.ts';

export async function copyQueue(
  request: HatRequest,
  context: HatContext,
  mode: 'replace' | 'add',
) {
  const body = fields(
    context,
    mode === 'add'
      ? ['targetPlayerId', 'where', 'startPlaying', 'expectedVersion']
      : ['targetPlayerId', 'startPlaying', 'expectedVersion'],
  );
  const targetId = decodeNumericId(body.targetPlayerId);
  if (targetId === undefined) {
    invalidField('targetPlayerId', 'Invalid targetPlayerId');
  }
  if (
    body.startPlaying !== undefined && typeof body.startPlaying !== 'boolean'
  ) {
    invalidField('startPlaying', 'startPlaying must be a boolean');
  }
  const options = {
    mode,
    where: queueDestination(body.where),
    startPlaying: body.startPlaying as boolean | undefined,
    expectedVersion: expectedVersion(body.expectedVersion),
  };
  await core(() =>
    context.app.players.copyQueue(
      playerId(request.params.id),
      targetId,
      options,
      source(request, context),
    )
  );
  return new Response(null, { status: 204 });
}
