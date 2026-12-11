import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, invalidField } from '#melofon/errors.ts';
import { queryFields } from '#melofon/input.ts';

export default async function (request: HatRequest, context: HatContext) {
  const query = queryFields(new URL(request._raw.url).searchParams, [
    'library',
  ]);
  if (query.get('library') === '') {
    invalidField('library', 'Invalid library query');
  }
  return Response.json(
    await core(() =>
      context.app.scan.problems(query.get('library') ?? undefined)
    ),
  );
}
