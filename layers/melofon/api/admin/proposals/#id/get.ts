import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { proposalPayload } from '#melofon/proposals.ts';

export default async function getProposal(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const proposal = await core(() =>
    context.app.decisions.view(request.params.id)
  );
  return {
    proposal: await proposalPayload(proposal, context, ''),
  } satisfies SentResponse<'GET /admin/proposals/{id}'>;
}
