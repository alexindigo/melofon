import { assertEquals, assertRejects } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import { createDecisions } from '../src/decisions.ts';
import { writeCandidateImage } from '../src/images.ts';
import { createTurns } from '../src/library-upload.ts';
import type { Log } from '../src/logging.ts';
import { createLookupRunner } from '../src/lookups/runner.ts';
import { createMedia } from '../src/media.ts';
import type { RelocationStep } from '../src/relocate.ts';
import { openStore } from '../src/store/index.ts';
import { createTidyFiles } from '../src/tidy-files.ts';
import { eventually } from './helpers/lookup.ts';
import {
  engineFor,
  places,
  relocationLibrary,
  tree,
} from './helpers/relocation-library.ts';
import { tidyFilesApi } from './helpers/tidy-files-api.ts';

const PNG = decodeBase64(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
);

for (const step of ['named', 'recorded', 'aside'] as const) {
  Deno.test(`a save that waited through a kill (${step}) finishes the interrupted move first`, async () => {
    const killed = Promise.withResolvers<void>();
    const t = await tidyFilesApi({
      async step(at) {
        if (at !== step) return;
        killed.resolve();
        await new Promise(() => {});
      },
    });
    const { store, state, cfg } = t.f;
    await t.song('In/a.mp3');
    await t.song('In/b.mp3', { TIT2: 'Two', TRCK: '2' });
    await t.scan.run();
    await t.tidyFiles.names.change(t.library.id, { enabled: true });
    await eventually(async () => (await t.proposals()).length === 1);
    const [names] = await t.proposals();
    // Nobody saves yet, so the job stays for the next start.
    const image = (await writeCandidateImage(t.library, PNG, 'png'))!;
    const [cover] = await store.candidates.addCandidates([{
      entityType: 'album',
      entityId: names.entityId,
      kind: 'cover',
      source: 'fixture',
      confidence: 'strong',
      imageHash: image.hash,
      imageExt: image.ext,
      libraryId: t.library.id,
      origin: 'fixture',
    }]);
    const decisions = createDecisions(store, {
      dataDir: cfg.dataDir,
      moves: t.tidyFiles.moves,
    });
    await decisions.accept(cover.id);
    await decisions.accept(names.id);
    await killed.promise;

    // The next start: jobs go on before the first scan has begun.
    const next = createTidyFiles({
      store,
      media: createMedia(),
      folders: createTurns(),
    });
    const runner = await createLookupRunner({
      store,
      state,
      dataDir: cfg.dataDir,
      save: next.save,
      builtin: `${cfg.dataDir}/no-plugins`,
    });
    try {
      await eventually(async () => {
        const job = (await store.candidates.proposal(cover.id))!.publication;
        assertEquals(job.error, null);
        return job.state === 'none';
      });
      next.moves.wake();
      await eventually(async () =>
        !(await store.relocations.unfinished()).length
      );
      const to = 'Mira/Tide (2011)';
      assertEquals(Object.keys((await tree(t.root)).files).sort(), [
        `${to}/01 One.mp3`,
        `${to}/02 Two.mp3`,
        `${to}/cover.png`,
      ]);
      assertEquals(Object.values(await places(store, t.root)).sort(), [
        `${to}/01 One.mp3`,
        `${to}/02 Two.mp3`,
      ]);
    } finally {
      await runner.close();
      await next.moves.close();
      await next.names.close();
      void t.tidyFiles.moves.close();
      await t.tidyFiles.names.close();
      await t.scan.close();
      await t.f.close();
    }
  });
}

Deno.test('nothing is saved where files still have two names, and everything elsewhere', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-relocate-save-' });
  const { plan } = await relocationLibrary(dir);
  const store = await openStore(`${dir}/db`);
  let broken = true;
  const failing = {
    log: { event() {} } as unknown as Log,
    step: (step: RelocationStep) =>
      broken && step === 'folders removed'
        ? Promise.reject(new Error('EIO: i/o error'))
        : Promise.resolve(),
  };
  const files = createTidyFiles({
    store,
    media: createMedia(),
    folders: createTurns(),
    ...failing,
  });
  const saved: string[] = [];
  const save = (library: string | null, name: string) =>
    files.save(library, () => Promise.resolve(saved.push(name)));
  try {
    await save(plan.libraryId, 'before');
    const engine = engineFor(store, failing);
    await engine.add(plan);
    assertEquals((await engine.move('plan'))!.state, 'moving');
    await assertRejects(
      () => save(plan.libraryId, 'between'),
      Error,
      'still moving',
    );
    await save('another library', 'elsewhere');
    await save(null, 'an artist');
    broken = false;
    // The save itself brings the move to its end.
    await save(plan.libraryId, 'after');
    assertEquals(await store.relocations.unfinished(), []);
    assertEquals(saved, ['before', 'elsewhere', 'an artist', 'after']);
  } finally {
    await files.moves.close();
    await files.names.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
