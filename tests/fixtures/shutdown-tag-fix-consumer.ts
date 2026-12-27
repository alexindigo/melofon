import { dirname } from 'node:path';
import { assert, assertEquals } from '@std/assert';
import { startServer } from '../../src/server.ts';
import { fieldFixHash } from '../../src/cleanup.ts';
import { createLibraries } from '../../src/libraries.ts';
import { scanLibrary } from '../../src/scan.ts';
import { openStore, type Store } from '../../src/store/index.ts';
import { readTextTags } from '../../src/tags.ts';
import { reservePorts } from '../helpers/ports.ts';
import { textFixture } from '../helpers/text-tags.ts';

const PASSWORD = 'shutdown-tags-password';
const FIXED = 'Fixed title';

/** One song, and a proposal to change its title. */
async function seed(dir: string, path: string) {
  await textFixture(path, 'mp3');
  const store = await openStore(dir);
  await createLibraries(store).add('Music', dirname(dirname(path)));
  await scanLibrary(store);
  const [song] = await store.catalog.scanFilesSnapshot();
  const { title } = await readTextTags(path);
  const fields = {
    title: {
      before: title,
      after: [FIXED],
      reason: 'transport_characters' as const,
    },
  };
  const [{ id }] = await store.candidates.addCandidates([{
    entityType: 'song',
    entityId: song.id,
    libraryId: song.libraryId!,
    kind: 'fields',
    source: 'fixture',
    confidence: 'medium',
    origin: song.id,
    imageHash: await fieldFixHash(fields),
    imageExt: 'fields',
    details: { ruleVersion: 1, fields },
  }]);
  await store.close();
  return { id, title: title!, listed: song.title };
}

async function start(dir: string, opened: (store: Store) => void = () => {}) {
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  let store!: Store;
  let storeClosing = false;
  ports.release();
  const server = await startServer({
    exit() {},
    env: {
      MELOFON_DATA: dir,
      MELOFON_SECRET: 'shutdown-tags-secret',
      MELOFON_USER: 'admin',
      MELOFON_PASSWORD: PASSWORD,
      MELOFON_LISTEN: `0.0.0.0:${port}`,
      MELOFON_LISTEN_owntone: `${own},${ws}`,
      MELOFON_AIRPLAY_MDNS: 'off',
    },
    async openStore(...args) {
      store = await openStore(...args);
      const close = store.close;
      store.close = () => {
        storeClosing = true;
        return close();
      };
      opened(store);
      return store;
    },
  });
  const origin = `http://melofon.home:${port}`;
  const post = (path: string, body: unknown, key?: string) =>
    fetch(`${origin}/api/v1${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: origin,
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(body),
    });
  return {
    store,
    shutdown: server.shutdown,
    storeClosing: () => storeClosing,
    async decide(id: string, decision: 'accept' | 'revert') {
      const login = await post('/session', {
        username: 'admin',
        password: PASSWORD,
        use: 'bearer',
        deviceName: 'Tag fix shutdown',
      });
      const { key } = await login.json();
      const response = await post(
        `/admin/proposals/${id}/${decision}`,
        {},
        key,
      );
      assertEquals(response.status, 200, await response.text());
    },
    async published(id: string) {
      while (
        (await store.candidates.proposal(id))!.publication.state === 'pending'
      ) await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
}

for (
  const [decision, held] of [
    ['accept', 'before the file is replaced'],
    ['accept', 'after the file is replaced'],
    ['accept', 'while the result is recorded'],
    ['revert', 'after the file is replaced'],
  ] as const
) {
  Deno.test(`a stop ${held} settles the ${decision} of a tag fix at the next start`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'shutdown-tags-' });
    const path = `${dir}/music/Album/song.mp3`;
    const data = `${dir}/data`;
    await Deno.mkdir(data);
    const { id, title: original, listed } = await seed(data, path);
    const [from, to, before, after] = decision === 'accept'
      ? [original, [FIXED], 'open', 'accepted'] as const
      : [[FIXED], original, 'accepted', 'rejected'] as const;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    const hold = async () => {
      if (!armed) return;
      armed = false;
      entered.resolve();
      await release.promise;
    };
    const rename = Deno.rename;
    Deno.rename = async (source, target) => {
      await rename(source, target);
      if (held === 'after the file is replaced' && target === path) {
        await hold();
      }
    };
    let server: Awaited<ReturnType<typeof start>> | undefined;
    try {
      server = await start(data, ({ candidates }) => {
        const { stageFieldPublication, finishFieldPublication } = candidates;
        candidates.stageFieldPublication = async (...args) => {
          const staged = await stageFieldPublication(...args);
          if (held === 'before the file is replaced') await hold();
          return staged;
        };
        candidates.finishFieldPublication = async (...args) => {
          if (held === 'while the result is recorded') await hold();
          await finishFieldPublication(...args);
        };
      });
      if (decision === 'revert') {
        await server.decide(id, 'accept');
        await server.published(id);
      }
      armed = true;
      await server.decide(id, decision);
      await entered.promise;
      const closing = server.shutdown();
      // Every owner has been cancelled; the fix has not returned yet.
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEquals(server.storeClosing(), false);
      release.resolve();
      await closing;

      // What the stop left behind: never a file without the way back to it.
      const stopped = await openStore(data);
      const left = (await stopped.candidates.proposal(id))!;
      await stopped.close();
      const replaced = held !== 'before the file is replaced';
      assertEquals((await readTextTags(path)).title, replaced ? to : from);
      assertEquals(left.publication.state, 'pending');
      assertEquals(
        left.state,
        held === 'while the result is recorded' ? after : before,
      );
      const receipt = left.details.fieldPublication as Record<string, unknown>;
      assert(receipt.stagedFileHash, 'the receipt was saved before the file');

      server = await start(data);
      await server.published(id);
      const settled = (await server.store.candidates.proposal(id))!;
      assertEquals(settled.publication.state, 'none');
      assertEquals(settled.state, after);
      assertEquals((await readTextTags(path)).title, to);
      // The catalog has the file's title as it shows it, not as it is stored.
      const title = decision === 'accept' ? FIXED : listed;
      while (
        (await server.store.catalog.scanFilesSnapshot())[0].title !== title
      ) await new Promise((resolve) => setTimeout(resolve, 10));
      assertEquals(
        [...Deno.readDirSync(dirname(path))].map((entry) => entry.name),
        ['song.mp3'],
      );
    } finally {
      release.resolve();
      Deno.rename = rename;
      await server?.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
