// Which libraries get suggestions for file names, and after which template.
// Kept like every setting. Without a row a library gets none.
import { type Engine, esc } from './engine.ts';

export interface LibraryNaming {
  enabled: boolean;
  template: string;
}

export function createNamingStore(engine: Engine) {
  return {
    all(): Promise<Map<string, LibraryNaming>> {
      return engine.exclusive(async (q) =>
        new Map(
          (await q.all<LibraryNaming & { id: string }>(
            `SELECT library_id AS id, enabled, template FROM library_naming`,
          )).map(({ id, ...naming }) => [id, naming]),
        )
      );
    },
    set(libraryId: string, naming: LibraryNaming): Promise<void> {
      return engine.exclusive((q) =>
        q.run(
          `INSERT INTO library_naming (library_id, enabled, template)
          VALUES (${esc(libraryId)}, ${naming.enabled}, ${esc(naming.template)})
          ON CONFLICT (library_id) DO UPDATE SET enabled = excluded.enabled,
            template = excluded.template`,
        )
      );
    },
  };
}
