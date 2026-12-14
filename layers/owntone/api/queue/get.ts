// layers/owntone/api/queue/get.ts — GET /api/queue: { version, count, items }.
// OwnTone's id/start/end filter params are not implemented in M5.
import { queueItemsPayload } from '#owntone/payloads.ts';
import type { HatContext } from '#owntone/types.ts';

export default async (_request: unknown, context: HatContext) => {
  const { version, items } = context.app.playback.queueView();
  return {
    version,
    count: items.length,
    items: await queueItemsPayload(context.app, items),
  };
};
