import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import { proposalPayload } from '#melofon/proposals.ts';

export const allowEmptyJsonBody = true;

export default async function rejectProposal(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  fields(context, []);
  const proposal = await core(() =>
    context.app.decisions.reject(request.params.id)
  );
  return {
    proposal: await proposalPayload(proposal, context, '../'),
  } satisfies SentResponse<'POST /admin/proposals/{id}/reject'>;
}
