import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { volume } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { speakerPayload } from '#melofon/speakers.ts';

export default async function (request: HatRequest, context: HatContext) {
  const value = volume(context);
  const speaker = await core(() =>
    context.app.speakers.setVolume(
      request.params.id,
      value,
      source(request, context),
    )
  );
  return { speaker: speakerPayload(speaker) } satisfies SentResponse<
    'PUT /speakers/{id}/volume'
  >;
}
