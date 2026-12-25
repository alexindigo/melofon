import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';

export default async function (request: HatRequest, context: HatContext) {
  const result = await core(() =>
    context.app.speakers.setPassword(request.params.id, context.state.json)
  );
  return Response.json(
    { password: { isSet: result.passwordSet } } satisfies SentResponse<
      'PUT /speakers/{id}/password'
    >,
    {
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}
