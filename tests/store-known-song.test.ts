import { assertEquals } from '@std/assert';
import { knownSong } from '../src/store/known-song.ts';
import { domainFixture } from './helpers/store.ts';

Deno.test('known songs include retained identities only while their library remains configured', async () => {
  const f = await domainFixture((engine) => ({
    known: (id: string) => engine.exclusive((q) => knownSong(q, id)),
  }));
  try {
    assertEquals(await f.domain.known('song'), true);
    assertEquals(await f.domain.known('unknown'), false);
    await f.run(
      "INSERT INTO libraries (id, name, path) VALUES ('lib', 'Music', '/music')",
    );
    await f.run(`INSERT INTO file_identity
      (id, library_id, rel_path, present, first_seen_at, last_seen_at)
      VALUES ('hidden', 'lib', 'hidden.mp3', false, now(), now())`);
    assertEquals(await f.domain.known('hidden'), true);
    await f.run("DELETE FROM libraries WHERE id = 'lib'");
    assertEquals(await f.domain.known('hidden'), false);
    assertEquals(await f.domain.known("unknown'"), false);
  } finally {
    await f.close();
  }
});
