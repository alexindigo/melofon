import type { Queries } from './engine.ts';
import { seedMelofonHat, seedShippedHats, seedUiHat } from './hats.ts';
import { migrateUserNames } from './users.ts';
import { migrateSettings } from './state.ts';
import { migrateAdoptedSpeakers } from './speakers.ts';
import {
  initializeProgressOwnerEntry,
  migrateProgressOwner,
  migrateQueueReferences,
} from './playback.ts';
import {
  migrateCrossfade,
  migrateEpisodeReferences,
  migratePlayers,
  migrateShuffle,
} from './players.ts';
import { retireArtworkFacts } from './hat-data.ts';
import { migratePlaylistVersion } from './playlists.ts';
import { migrateProposalPublication } from './candidates.ts';

/** Run each release migration and its receipt in the same transaction. */
export async function migrate(q: Queries): Promise<string[]> {
  const conflicts: string[] = [];
  const migrations = [{ id: 'hats-001', apply: seedShippedHats }, {
    id: 'users-001',
    apply: migrateUserNames,
  }, {
    id: 'hats-002',
    apply: seedMelofonHat,
  }, {
    id: 'settings-001',
    apply: migrateSettings,
  }, {
    id: 'speakers-001',
    apply: migrateAdoptedSpeakers,
  }, {
    id: 'server-queue-001',
    apply: migrateQueueReferences,
  }, {
    id: 'players-001',
    apply: migratePlayers,
  }, {
    id: 'artwork-facts-001',
    apply: retireArtworkFacts,
  }, {
    id: 'players-crossfade-001',
    apply: migrateCrossfade,
  }, {
    id: 'players-shuffle-001',
    apply: migrateShuffle,
  }, {
    id: 'hats-003',
    apply: seedUiHat,
  }, {
    id: 'playlists-version-001',
    apply: migratePlaylistVersion,
  }, {
    id: 'proposal-publication-001',
    apply: migrateProposalPublication,
  }, {
    id: 'server-queue-episodes-001',
    apply: migrateEpisodeReferences,
  }, {
    id: 'players-progress-owner-001',
    apply: migrateProgressOwner,
  }];
  for (const migration of migrations) {
    await q.run('BEGIN TRANSACTION');
    try {
      const applied = await q.all(
        `SELECT id FROM migrations WHERE id = '${migration.id}'`,
      );
      if (applied.length === 0) {
        const result = await migration.apply(q);
        if (result) conflicts.push(...result);
        await q.run(`INSERT INTO migrations (id) VALUES ('${migration.id}')`);
      }
      await q.run('COMMIT');
    } catch (error) {
      await q.run('ROLLBACK');
      throw error;
    }
  }
  await initializeProgressOwnerEntry(q);
  return conflicts;
}
