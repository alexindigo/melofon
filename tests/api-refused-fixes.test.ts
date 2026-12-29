import { assertEquals, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import { createLibraries } from '../src/libraries.ts';
import { createLookupRunner } from '../src/lookups/runner.ts';
import { createSaveCheck } from '../src/save-check.ts';
import { createScan, type ScanService } from '../src/scan.ts';
import { readTextTags, writeTags } from '../src/tags.ts';
import { apiFixture, error } from './helpers/api.ts';
import { eventually } from './helpers/lookup.ts';
import {
  damagedApeTag,
  id3Tag,
  id3Text,
  mpegAudio,
  oldTagFile,
} from './helpers/old-tags.ts';

const base = '/api/v1/admin/proposals';

async function fixture() {
  let scan!: ScanService;
  let trials = 0;
  let onTrial: (() => void) | undefined;
  const news: string[] = [];
  const f = await apiFixture({
    services({ store, state, notify, dir }) {
      notify!.subscribe((_types, keys) => news.push(...keys?.proposals ?? []));
      const saveCheck = createSaveCheck({
        store,
        dataDir: `${dir}/data`,
        async writeTags(...args) {
          trials++;
          onTrial?.();
          args[2]?.throwIfAborted();
          await writeTags(...args);
        },
      });
      scan = createScan(store, undefined, { state, notify, saveCheck });
      return Promise.resolve({ scan });
    },
  });
  await Deno.mkdir(`${f.dir}/data`, { recursive: true });
  const root = `${f.dir}/music`;
  await Deno.mkdir(root);
  const { credential } = await f.login('bearer');
  const get = async (query = '') => {
    const response = await f.get(`${base}${query}`, credential);
    assertEquals(response.status, 200, await response.clone().text());
    return await response.json();
  };
  return {
    f,
    root,
    scan,
    get,
    trials: () => trials,
    /** Proposals that the open list was told about since the last call. */
    news: () => news.splice(0),
    trial(run: () => void) {
      onTrial = run;
    },
    offered: async () => (await get('?state=open')).total,
    refused: async () => (await get('?refused=true')).proposals,
    post: (id: string, route: string) =>
      f.json(`${base}/${id}/${route}`, 'POST', {}, credential),
    async close() {
      await scan.close();
      await f.close();
    },
  };
}

Deno.test('API refused fixes: a fix that a file cannot take is listed apart, with the reason, until the file changes', async () => {
  const s = await fixture();
  try {
    const path = `${s.root}/song.mp3`;
    const { bytes } = await oldTagFile('ape');
    await Deno.writeFile(path, bytes);
    await createLibraries(s.f.store).add('Music', s.root);
    await s.scan.run();
    assertEquals(await s.offered(), 0);
    const [fix] = await s.refused();
    assertEquals([fix.kind, fix.state, fix.refusal], ['fields', 'open', {
      code: 'ape_tag',
      message: 'Its APE tag is damaged, or of a kind that cannot be saved.',
    }]);
    assertEquals((await s.get(`/${fix.id}`)).proposal.refusal, fix.refusal);
    await error(await s.post(fix.id, 'accept'), 409, 'file_refused');
    assertEquals(await Deno.readFile(path), new Uint8Array(bytes));
    assertEquals(s.news(), [fix.id]);
    // Later scans read the answer instead of asking again.
    await s.scan.run();
    await s.scan.run({ mode: 'quick' });
    assertEquals(s.trials(), 1);
    assertEquals(s.news(), []);
    assertEquals((await s.refused()).length, 1);
    // Without the APE tag the same fix is an ordinary offer.
    await Deno.writeFile(
      path,
      bytes.subarray(0, bytes.length - damagedApeTag().length),
    );
    await s.scan.run({ mode: 'quick' });
    assertEquals([await s.offered(), (await s.refused()).length], [1, 0]);
    assertEquals(s.trials(), 1);
    // The open list hears of it, once.
    assertEquals(s.news(), [fix.id]);
    await s.scan.run();
    assertEquals(s.news(), []);
  } finally {
    await s.close();
  }
});

Deno.test('API refused fixes: a refused one can be dismissed, and other filters combine', async () => {
  const s = await fixture();
  try {
    await Deno.writeFile(
      `${s.root}/song.mp3`,
      (await oldTagFile('id3v22')).bytes,
    );
    await createLibraries(s.f.store).add('Music', s.root);
    await s.scan.run();
    assertEquals((await s.get('?refused=true&kind=lyrics')).total, 0);
    const [fix] = (await s.get('?refused=true&kind=fields')).proposals;
    assertEquals((await s.post(fix.id, 'reject')).status, 200);
    assertEquals(await s.refused(), []);
    const { credential } = await s.f.login('bearer');
    await error(
      await s.f.get(`${base}?refused=false`, credential),
      400,
      'invalid_field',
    );
  } finally {
    await s.close();
  }
});

Deno.test('API refused fixes: an ordinary-looking file that is refused while saving is not offered again', async () => {
  const s = await fixture();
  let runner: Awaited<ReturnType<typeof createLookupRunner>> | undefined;
  try {
    const path = `${s.root}/song.mp3`;
    await Deno.writeFile(
      path,
      Buffer.concat([
        id3Tag(4, [['TIT2', id3Text('Artist - Song')], [
          'TPE1',
          id3Text('Artist'),
        ]]),
        await mpegAudio(),
      ]),
    );
    await createLibraries(s.f.store).add('Music', s.root);
    await s.scan.run();
    assertEquals([await s.offered(), s.trials()], [1, 0]);
    const [fix] = (await s.get('?state=open')).proposals;
    assertEquals((await s.post(fix.id, 'accept')).status, 200);
    // Something in the file only the save itself notices.
    const { createUnify } = await import('../src/unify.ts');
    const { TagWriteRefusedError } = await import('../src/tag-refusal.ts');
    runner = await createLookupRunner({
      store: s.f.store,
      state: s.f.state,
      dataDir: s.f.cfg.dataDir,
      builtin: `${s.f.dir}/no-plugins`,
      unify: createUnify(s.f.store, {
        writeTags: () =>
          Promise.reject(new TagWriteRefusedError('refused', 'unrelated_tag')),
      }),
    });
    await eventually(async () =>
      (await s.get(`/${fix.id}`)).proposal.publication.state === 'failed'
    );
    assertEquals([await s.offered(), (await s.refused()).length], [0, 1]);
    await s.scan.run();
    assertEquals(await s.offered(), 0);
    await error(await s.post(fix.id, 'accept'), 409, 'file_refused');
    assertEquals((await readTextTags(path)).title, ['Artist - Song']);
  } finally {
    await runner?.close();
    await s.close();
  }
});

Deno.test('API refused fixes: a scan cancelled during a trial ends, and the next one asks again', async () => {
  const s = await fixture();
  try {
    await Deno.writeFile(
      `${s.root}/song.mp3`,
      (await oldTagFile('ape')).bytes,
    );
    await createLibraries(s.f.store).add('Music', s.root);
    let stop = true;
    let finished = 0;
    const { scanLibrary } = await import('../src/scan.ts');
    const abort = new AbortController();
    const saveCheck = createSaveCheck({
      store: s.f.store,
      dataDir: `${s.f.dir}/data`,
      async writeTags(...args) {
        if (stop) abort.abort(new Error('stopped'));
        args[2]?.throwIfAborted();
        await writeTags(...args).finally(() => finished++);
      },
    });
    await assertRejects(
      () =>
        scanLibrary(s.f.store, undefined, undefined, undefined, {
          saveCheck,
          signal: abort.signal,
        }),
      Error,
      'stopped',
    );
    assertEquals(finished, 0, 'The trial stops with its scan');
    stop = false;
    assertEquals([...Deno.readDirSync(`${s.f.dir}/data/save-check`)], []);
    await scanLibrary(s.f.store, undefined, undefined, undefined, {
      saveCheck,
    });
    assertEquals([await s.offered(), (await s.refused()).length], [0, 1]);
  } finally {
    await s.close();
  }
});
