import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { browseLibrary, browseQuery } from '#melofon/browse.ts';

export default async function (request: HatRequest, context: HatContext) {
  const libraryIds = browseLibrary(browseQuery(request, ['libraryId']));
  return Response.json(
    await core(() => context.app.scan.problems(libraryIds)),
  );
}
