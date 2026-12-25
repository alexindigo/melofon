import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { pairingPayload } from '#melofon/speakers.ts';

export default async function (request: HatRequest, context: HatContext) {
  const pairing = await core(() =>
    context.app.speakers.submitPin(request.params.id, context.state.json)
  );
  return Response.json(
    { pairing: pairingPayload(pairing) } satisfies SentResponse<
      'POST /speakers/{id}/pin'
    >,
    {
      status: 202,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}
