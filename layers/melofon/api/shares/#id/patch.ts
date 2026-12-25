import type { SentResponse } from '#protocol/responses.ts';
import { browseQuery } from '#melofon/browse.ts';
import { invalidField } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import {
  shareChanges,
  shareForbidden,
  shareLinkBase,
  shareNotFound,
  shareOf,
} from '#melofon/shares.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export default async function updateShare(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const changes = shareChanges(
    fields(context, ['description', 'expiresAtMs', 'isDownloadable']),
  );
  const linkBase = await shareLinkBase(request, context);
  const row = await context.app.shares.update(
    context.state.user.username,
    request.params.id,
    changes,
  );
  if (row === 'forbidden') shareForbidden();
  if (!row) shareNotFound();
  if ('invalid' in row) invalidField('expiresAtMs', row.invalid);
  return Response.json(
    { share: shareOf(row, linkBase) } satisfies SentResponse<
      'PATCH /shares/{id}'
    >,
  );
}
