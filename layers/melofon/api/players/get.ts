import type { HatContext } from '#melofon/types.ts';
import { playerSummary } from '#melofon/players.ts';
import { onePage } from '#melofon/list.ts';

export default function (_request: unknown, context: HatContext) {
  const players = context.app.players.list().map(playerSummary);
  return Response.json({ players, ...onePage(players) }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
