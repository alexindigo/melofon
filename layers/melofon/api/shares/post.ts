import type { SentResponse } from '#protocol/responses.ts';
import { browseQuery } from '#melofon/browse.ts';
import { fail, invalidField } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import {
  shareChanges,
  shareIds,
  shareKind,
  shareLinkBase,
  shareOf,
  sharingDisabled,
} from '#melofon/shares.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';

export default async function createShare(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const body = fields(context, [
    'kind',
    'ids',
    'description',
    'expiresAtMs',
    'isDownloadable',
  ]);
  const kind = shareKind(body.kind);
  const ids = shareIds(body.ids);
  const changes = shareChanges(body);
  const linkBase = await shareLinkBase(request, context);
  const row = await context.app.shares.create(
    context.state.user.username,
    ids,
    {
      ...changes,
      kind,
    },
  );
  if (row === 'disabled') sharingDisabled();
  if (!row) fail(404, 'missing_reference', 'Share resource not found');
  if ('invalid' in row) invalidField('expiresAtMs', row.invalid);
  return Response.json(
    { share: shareOf(row, linkBase) } satisfies SentResponse<'POST /shares'>,
    { status: 201 },
  );
}
