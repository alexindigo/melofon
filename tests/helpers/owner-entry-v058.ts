// SQL copied verbatim from v0.5.8 src/store/playback.ts:
// savePlayerState, savePlayerQueue and reservePlayerQueueIds.
import { esc } from '../../src/store/engine.ts';
import type { PlayerSnapshot } from '../../src/store/playback.ts';
import type { QueueSnapshot } from '../../src/queue-source.ts';

type Writer = {
  run(sql: string): Promise<void>;
  all<T>(sql: string): Promise<T[]>;
};

function encodePicks(picks: readonly number[] | undefined): string {
  return picks?.length ? esc(JSON.stringify(picks)) : 'NULL';
}

export async function oldSaveState(
  q: Writer,
  playerId: number,
  snapshot: PlayerSnapshot,
): Promise<void> {
  const cursor = snapshot.shuffleHistoryCursor;
  await q.run(
    `INSERT INTO player_state (player_id, state, current_index, position_ms,
       repeat, shuffle, consume, random_upcoming, shuffle_history, shuffle_history_cursor, updated_at)
     VALUES (${playerId}, ${esc(snapshot.state)},
       ${
      snapshot.currentIndex === null
        ? 'NULL'
        : Math.trunc(snapshot.currentIndex)
    },
       ${Math.trunc(snapshot.positionMs)}, ${esc(snapshot.repeat)},
        ${snapshot.shuffle}, ${snapshot.consume},
        ${encodePicks(snapshot.randomUpcoming)}, ${
      encodePicks(snapshot.shuffleHistory)
    }, ${cursor ?? 'NULL'}, now())
     ON CONFLICT (player_id) DO UPDATE SET
       state = excluded.state, current_index = excluded.current_index,
       position_ms = excluded.position_ms, repeat = excluded.repeat,
        shuffle = excluded.shuffle, consume = excluded.consume,
        random_upcoming = excluded.random_upcoming,
        shuffle_history = excluded.shuffle_history,
        shuffle_history_cursor = excluded.shuffle_history_cursor,
       updated_at = excluded.updated_at`,
  );
}

export async function oldSaveQueue(
  q: Writer,
  playerId: number,
  snapshot: QueueSnapshot,
): Promise<void> {
  await q.run(`DELETE FROM server_queue WHERE player_id = ${playerId}`);
  if (snapshot.items.length) {
    const values = snapshot.items.map(({ id, reference, originalPos }, pos) =>
      `(${playerId}, ${pos}, ${id}, ${esc(reference.kind)}, ${
        esc(reference.kind === 'url' ? reference.url : reference.id)
      }, ${originalPos ?? 'NULL'})`
    ).join(', ');
    await q.run(
      `INSERT INTO server_queue (player_id, pos, entry_id, reference_kind, reference_value, original_pos) VALUES ${values}`,
    );
  }
  await q.run(
    `UPDATE server_queue_allocator SET next_id = greatest(next_id, ${snapshot.nextId}) WHERE id = 1`,
  );
  await q.run(
    `UPDATE server_queue_state SET version = ${snapshot.version} WHERE player_id = ${playerId}`,
  );
}

/** Caller owns the same atomic transaction as the v0.5.8 store wrapper. */
export async function oldReserveQueueIds(
  q: Writer,
  count: number,
): Promise<number> {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error('Invalid queue id count');
  }
  const [row] = await q.all<{ next_id: number }>(
    'SELECT next_id FROM server_queue_allocator WHERE id = 1',
  );
  const next = Number(row.next_id);
  if (!Number.isSafeInteger(next + count)) {
    throw new Error('Queue id space exhausted');
  }
  await q.run(
    `UPDATE server_queue_allocator SET next_id = ${next + count} WHERE id = 1`,
  );
  return next;
}
