import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import { otherAccess, proposalPayload } from '#melofon/proposals.ts';

export const allowEmptyJsonBody = true;
export default async function revertProposal(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const { otherAccess: allowed } = otherAccess(
    fields(context, ['isOtherAccessAllowed']),
  );
  const proposal = await core(() =>
    context.app.decisions.revert(request.params.id, allowed)
  );
  return {
    proposal: await proposalPayload(proposal, context, '../'),
  } satisfies SentResponse<'POST /admin/proposals/{id}/revert'>;
}
