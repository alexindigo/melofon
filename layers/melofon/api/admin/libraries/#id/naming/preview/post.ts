import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { browseQuery } from '#melofon/browse.ts';
import { core } from '#melofon/errors.ts';
import { fields, text } from '#melofon/input.ts';

export default async function previewNaming(
  request: HatRequest,
  context: HatContext,
) {
  browseQuery(request);
  const template = text(fields(context, ['template']), 'template');
  return {
    preview: await core(() =>
      context.app.tidyFiles.preview(request.params.id, template)
    ),
  } satisfies SentResponse<'POST /admin/libraries/{id}/naming/preview'>;
}
