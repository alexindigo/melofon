import type { SentResponse } from '#protocol/responses.ts';
import type { HatContext } from '#melofon/types.ts';
import { playerSummary } from '#melofon/players.ts';
import { onePage } from '#melofon/list.ts';

export default function (_request: unknown, context: HatContext) {
  const registry = context.app.players;
  const players = registry.list().map((row) =>
    playerSummary(row, registry.get(row.id).playerView())
  );
  return Response.json(
    {
      players,
      ...onePage(players),
    } satisfies SentResponse<'GET /players'>,
    {
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}
