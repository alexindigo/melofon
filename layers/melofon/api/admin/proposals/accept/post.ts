import { HttpError } from '@pathfinder/pathfinder';
import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import {
  otherAccess,
  proposalIds,
  proposalPayload,
} from '#melofon/proposals.ts';

export default async function acceptProposals(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const body = fields(context, ['ids', 'isOtherAccessAllowed']);
  const ids = proposalIds(body);
  const allowed = otherAccess(body);
  const results: SentResponse<'POST /admin/proposals/accept'>['results'] = [];
  for (const id of ids) {
    try {
      const proposal = await core(() =>
        context.app.decisions.accept(id, allowed)
      );
      results.push({
        id,
        proposal: await proposalPayload(proposal, context, ''),
        error: null,
      });
    } catch (error) {
      const body = error instanceof HttpError ? error.body : undefined;
      const safe = body && typeof body === 'object' && 'code' in body &&
          'message' in body &&
          typeof body.code === 'string' && typeof body.message === 'string'
        ? { code: body.code, message: body.message }
        : { code: 'internal_error', message: 'Internal server error' };
      results.push({ id, proposal: null, error: safe });
    }
  }
  return { results } satisfies SentResponse<'POST /admin/proposals/accept'>;
}
