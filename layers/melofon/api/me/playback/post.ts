import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext, HatRequest } from '#melofon/types.ts';
import { core, fail } from '#melofon/errors.ts';
import { playbackReport } from '#melofon/playback-report.ts';

export default async function (_request: HatRequest, context: HatContext) {
  const report = playbackReport(context);
  if (!await core(() => context.app.playback.reportSessionPlayback(report))) {
    fail(409, 'playback_conflict', 'Playback report is no longer current');
  }
  return { accepted: true } satisfies SentResponse<'POST /me/playback'>;
}
