import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { namingPayload } from '#melofon/admin-payloads.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { fields, optionalBoolean, optionalText } from '#melofon/input.ts';

export default async function changeNaming(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const body = fields(context, ['isEnabled', 'template']);
  const enabled = optionalBoolean(body, 'isEnabled');
  const template = optionalText(body, 'template');
  const naming = await core(() =>
    context.app.tidyFiles.change(request.params.id, {
      ...(enabled === undefined ? {} : { enabled }),
      ...(template === undefined ? {} : { template }),
    })
  );
  return {
    naming: namingPayload(naming),
  } satisfies SentResponse<'PATCH /admin/libraries/{id}/naming'>;
}
