import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { nowPlayingPayload } from '#melofon/now-playing.ts';
import { onePage } from '#melofon/list.ts';

export default async function (_request: HatRequest, context: HatContext) {
  // Positions are already extrapolated by core. Keep their observation clock
  // separate from the retained start/report anchors; clients must not advance
  // a returned position from the original report time a second time.
  const rows = await context.app.playback.nowPlayingView();
  const prefix = await context.app.publicAddress.prefix();
  const observedAtMs = Date.now();
  const nowPlaying = rows.map(function serialize(row) {
    return nowPlayingPayload(row, prefix, observedAtMs);
  });
  return Response.json(
    {
      nowPlaying,
      ...onePage(nowPlaying),
      observedAtMs,
    } satisfies SentResponse<'GET /now-playing'>,
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
