import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { namingPayload } from '#melofon/admin-payloads.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fail } from '#melofon/errors.ts';

export default async function readNaming(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const { id } = request.params;
  if (!(await context.app.libraries.list()).some((row) => row.id === id)) {
    fail(404, 'not_found', 'Library not found');
  }
  return {
    naming: namingPayload(await context.app.tidyFiles.settings(id)),
  } satisfies SentResponse<'GET /admin/libraries/{id}/naming'>;
}
