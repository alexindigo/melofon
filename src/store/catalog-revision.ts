// Sole SQL writer of the internal, keep-on-rescan catalog revision. Helpers
// share the caller's slot/transaction; they never open a public store operation.
import { esc, type Queries, type Reads } from './engine.ts';

export async function initializeCatalogRevision(q: Queries): Promise<void> {
  await q.run(`INSERT INTO catalog_revision (id, epoch, revision)
    SELECT 1, uuid()::VARCHAR, 0
    WHERE NOT EXISTS (SELECT 1 FROM catalog_revision WHERE id = 1)`);
}

/** Releases which record what they changed count that in `recorded`, too. Older
 * ones only know the revision. */
export async function advanceCatalogRevision(q: Queries): Promise<void> {
  await q.run(`UPDATE catalog_revision
    SET revision = revision + 1, recorded = recorded + 1 WHERE id = 1`);
}

/** Everyone who keeps a list of what changed in the catalog. Each follows on its
 * own: when one has caught up, another may still have been stopped before. */
export type CatalogFollower = 'artwork' | 'lookups';

const missed = 'SELECT revision - recorded FROM catalog_revision WHERE id = 1';

/** Whether a release wrote the catalog which records nothing, for example after
 * a downgrade, or this one never followed. Then only looking at everything
 * helps. */
export async function missedCatalogWrites(
  q: Queries,
  follower: CatalogFollower,
): Promise<boolean> {
  const [row] = await q.all<{ isMissed: boolean }>(
    `SELECT NOT EXISTS (SELECT 1 FROM catalog_followers
      WHERE name = ${esc(follower)} AND missed = (${missed})) AS "isMissed"`,
  );
  return row.isMissed;
}

/** Everything is on its list now. In the transaction which puts it there. */
export async function followCatalog(
  q: Queries,
  follower: CatalogFollower,
): Promise<void> {
  await q.run(`INSERT INTO catalog_followers
    SELECT ${esc(follower)}, (${missed})
    ON CONFLICT (name) DO UPDATE SET missed = excluded.missed`);
}

export async function catalogRevision(q: Reads): Promise<string> {
  const [row] = await q.all<{ revision: string }>(
    "SELECT epoch || ':' || revision::VARCHAR AS revision FROM catalog_revision WHERE id = 1",
  );
  return row.revision;
}
