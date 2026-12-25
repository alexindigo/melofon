import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import { speakerPayload } from '#melofon/speakers.ts';

export const allowEmptyJsonBody = true;

export default async function (request: HatRequest, context: HatContext) {
  fields(context, []);
  const speaker = await core(() =>
    context.app.speakers.ignore(request.params.id)
  );
  return Response.json(
    { speaker: speakerPayload(speaker) } satisfies SentResponse<
      'POST /speakers/{id}/ignore'
    >,
    {
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}
