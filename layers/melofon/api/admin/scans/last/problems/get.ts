import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { browseLibrary, browseQuery } from '#melofon/browse.ts';
import { scanProblemsPayload } from '#melofon/admin-payloads.ts';

export default async function (request: HatRequest, context: HatContext) {
  const libraryIds = browseLibrary(browseQuery(request, ['libraryId']));
  return Response.json(
    scanProblemsPayload(
      await core(() => context.app.scan.problems(libraryIds)),
    ) satisfies SentResponse<'GET /admin/scans/last/problems'>,
  );
}
