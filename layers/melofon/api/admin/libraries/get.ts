import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { onePage } from '#melofon/list.ts';
import { libraryPayload } from '#melofon/admin-payloads.ts';
export default async function (_request: HatRequest, context: HatContext) {
  const libraries = await context.app.libraries.list();
  return {
    libraries: libraries.map(libraryPayload),
    ...onePage(libraries),
  } satisfies SentResponse<'GET /admin/libraries'>;
}
