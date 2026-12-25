import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { fields, text } from '#melofon/input.ts';
import { source } from '#melofon/libraries.ts';
import { libraryPayload } from '#melofon/admin-payloads.ts';
export default async function (request: HatRequest, context: HatContext) {
  const body = fields(context, ['name', 'path']);
  const library = await core(() =>
    context.app.libraries.add(
      text(body, 'name'),
      text(body, 'path'),
      source(request, context),
    )
  );
  return Response.json(
    { library: libraryPayload(library) } satisfies SentResponse<
      'POST /admin/libraries'
    >,
    { status: 201 },
  );
}
