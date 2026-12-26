import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, invalidField } from '#melofon/errors.ts';
import { browseInteger, browseQuery } from '#melofon/browse.ts';
import { nullableWireId } from '#melofon/ids.ts';
import { playerId, queueEntryPayload } from '#melofon/players.ts';
import { playbackMediaOptions } from '#melofon/now-playing.ts';

export default async function (request: HatRequest, context: HatContext) {
  const id = playerId(request.params.id);
  const params = browseQuery(request, ['view', 'offset', 'limit']);
  const view = params.get('view') ?? 'upNext';
  if (view !== 'upNext' && view !== 'all') {
    invalidField('view', 'Invalid view');
  }
  const max = Number(
    await context.app.state.getTyped('melofon.queueMaxPageRecords'),
  );
  const defaultLimit = Number(
    await context.app.state.getTyped('melofon.queuePageRecords'),
  );
  const offset = browseInteger(params, 'offset', 0, 0);
  const limit = browseInteger(
    params,
    'limit',
    Math.min(defaultLimit, max),
    1,
    max,
  );
  const page = await core(() =>
    Promise.resolve(
      context.app.players.get(id).queuePageView({ view, offset, limit }),
    )
  );
  const media = await playbackMediaOptions(context, page.items);
  return Response.json(
    {
      ...page,
      currentEntryId: nullableWireId(page.currentEntryId),
      view,
      offset,
      limit,
      items: await Promise.all(
        page.items.map((entry, index) =>
          queueEntryPayload(entry, page.startIndex + offset + index, media)
        ),
      ),
    } satisfies SentResponse<'GET /players/{id}/queue'>,
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
