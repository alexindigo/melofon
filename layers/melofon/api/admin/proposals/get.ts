import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery, offsetLimit } from '#melofon/browse.ts';
import { proposalFilters, proposalPayload } from '#melofon/proposals.ts';

export default async function listProposals(
  request: HatRequest,
  context: HatContext,
) {
  const query = browseQuery(request, [
    'offset',
    'limit',
    'state',
    'kind',
    'entityType',
    'entityId',
    'refused',
    'decidedFromMs',
    'decidedToMs',
  ]);
  const filters = proposalFilters(query);
  const page = await offsetLimit(query, context);
  const result = await context.app.decisions.page({ ...page, ...filters });
  return {
    proposals: await Promise.all(
      result.rows.map((proposal) =>
        proposalPayload(proposal, context, 'proposals/')
      ),
    ),
    ...page,
    total: result.total,
  } satisfies SentResponse<'GET /admin/proposals'>;
}
