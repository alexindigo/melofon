import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import {
  nowPlayingPayload,
  playbackMediaOptions,
} from '#melofon/now-playing.ts';
import { onePage } from '#melofon/list.ts';

export default async function (_request: HatRequest, context: HatContext) {
  // Positions are already extrapolated by core. Keep their observation clock
  // separate from the retained start/report anchors; clients must not advance
  // a returned position from the original report time a second time.
  const rows = await context.app.playback.nowPlayingView();
  const media = await playbackMediaOptions(context, rows);
  const observedAtMs = Date.now();
  const nowPlaying = await Promise.all(
    rows.map((row) => nowPlayingPayload(row, media, observedAtMs)),
  );
  return Response.json(
    {
      nowPlaying,
      ...onePage(nowPlaying),
      observedAtMs,
    } satisfies SentResponse<'GET /now-playing'>,
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
