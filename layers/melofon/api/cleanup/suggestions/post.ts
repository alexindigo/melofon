import type { HatContext, HatRequest } from '#melofon/types.ts';
import type { SentResponse } from '#protocol/responses.ts';
import { core } from '#melofon/errors.ts';

export default async function cleanupSuggestions(
  _request: HatRequest,
  context: HatContext,
) {
  const result = await core(async () =>
    await context.app.cleanupFiles.suggestions(context.state.json)
  );
  return Response.json(
    result satisfies SentResponse<'POST /cleanup/suggestions'>,
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}
