// layers/owntone/artwork/podcast/#id/get.ts — GET /artwork/podcast/<id>: the
// cover of a queued episode's podcast. Not an OwnTone route: clients follow the
// item's artwork_url. Anything but a podcast ID → 404.
import { notFound } from '#owntone/payloads.ts';
import type { HatContext, HatRequest } from '#owntone/types.ts';

export default async (request: HatRequest, context: HatContext) => {
  const { id } = request.params;
  if (!/^podcast-[a-f0-9-]+$/.test(id)) return notFound();
  return await context.app.artwork.cover(id);
};
