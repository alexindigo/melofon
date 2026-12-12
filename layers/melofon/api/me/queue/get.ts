import type { HatContext, HatRequest } from '#melofon/types.ts';
import { savedQueue } from '#melofon/queue.ts';

export default async function (_request: HatRequest, context: HatContext) {
  return savedQueue(
    await context.app.clientQueue.getByUserId(context.state.user.id),
  );
}
