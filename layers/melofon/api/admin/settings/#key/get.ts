import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, fail } from '#melofon/errors.ts';
import { settingPayload } from '#melofon/admin-payloads.ts';
export default async function (request: HatRequest, context: HatContext) {
  const settings = await core(() =>
    context.app.settings.describe(context.state.user.id)
  );
  const item = settings.find((item) => item.key === request.params.key);
  if (!item) {
    fail(404, 'unknown_setting', 'Unknown setting', {
      key: request.params.key,
    });
  }
  return { setting: settingPayload(item) } satisfies SentResponse<
    'GET /admin/settings/{key}'
  >;
}
