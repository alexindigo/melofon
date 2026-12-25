import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { onePage } from '#melofon/list.ts';
import { settingPayload } from '#melofon/admin-payloads.ts';
export default async function (_request: HatRequest, context: HatContext) {
  const settings = await core(() =>
    context.app.settings.describe(context.state.user.id)
  );
  return {
    settings: settings.map(settingPayload),
    ...onePage(settings),
  } satisfies SentResponse<'GET /admin/settings'>;
}
