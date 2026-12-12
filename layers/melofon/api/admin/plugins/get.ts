import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { onePage } from '#melofon/list.ts';
export default async function (_request: HatRequest, context: HatContext) {
  const result = await core(() =>
    context.app.plugins.list(context.state.user.id)
  );
  return { ...result, ...onePage(result.plugins) };
}
