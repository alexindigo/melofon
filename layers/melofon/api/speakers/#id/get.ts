import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { fail } from '#melofon/errors.ts';
import { speakerOptions, speakerPayload } from '#melofon/speakers.ts';

export default function (request: HatRequest, context: HatContext) {
  const speaker = context.app.speakers.get(
    request.params.id,
    speakerOptions(request),
  );
  if (speaker === null) fail(404, 'not_found', 'Speaker not found');
  return Response.json(
    { speaker: speakerPayload(speaker) } satisfies SentResponse<
      'GET /speakers/{id}'
    >,
    {
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}
