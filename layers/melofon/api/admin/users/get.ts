import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core } from '#melofon/errors.ts';
import { onePage } from '#melofon/list.ts';
export default async function (_request: HatRequest, context: HatContext) {
  const users = await core(() => context.app.users.list(context.state.user.id));
  return { users, ...onePage(users) };
}
