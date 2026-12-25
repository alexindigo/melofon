import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { fields } from '#melofon/input.ts';
import { hatsPayload } from '#melofon/admin-payloads.ts';

export const allowEmptyJsonBody = true;

export default async function (_request: HatRequest, context: HatContext) {
  fields(context, []);
  return hatsPayload(
    await core(() => context.app.hats.rescan(context.state.user.id)),
  ) satisfies SentResponse<'POST /admin/hats/rescan'>;
}
