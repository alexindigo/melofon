import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import {
  fieldSelection,
  lyricsSelection,
  otherAccess,
  proposalPayload,
} from '#melofon/proposals.ts';

export const allowEmptyJsonBody = true;

export default async function acceptProposal(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const body = fields(context, [
    'lyricsEntries',
    'fields',
    'isOtherAccessAllowed',
  ]);
  const selection = {
    ...lyricsSelection(body),
    ...fieldSelection(body),
    ...otherAccess(body),
  };
  const proposal = await core(() =>
    context.app.decisions.accept(request.params.id, selection)
  );
  return {
    proposal: await proposalPayload(proposal, context, '../'),
  } satisfies SentResponse<'POST /admin/proposals/{id}/accept'>;
}
