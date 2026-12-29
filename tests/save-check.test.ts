import { assert, assertEquals, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import {
  copyForTrial,
  createSaveCheck,
  mp3TagParts,
  trialLength,
  trialRanges,
} from '../src/save-check.ts';
import { openStore } from '../src/store/index.ts';
import { TagWriteRefusedError, tagWriterVersion } from '../src/tag-refusal.ts';
import { type TagChange, writeTags } from '../src/tags.ts';
import { oldTagFile, tagStructures } from './helpers/old-tags.ts';

const cover = await Deno.readFile(
  'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
);
const title: TagChange = { text: { title: ['Song'] } };

async function answerOf(path: string, change: TagChange) {
  try {
    await writeTags(path, change);
    return 'saved';
  } catch (error) {
    return error instanceof TagWriteRefusedError ? error.reason : 'unknown';
  }
}

Deno.test('save check: a copy of only the tags gives the same answer as the whole file', async (t) => {
  const dir = await Deno.makeTempDir({ prefix: 'save-check-parts-' });
  let short = 0;
  try {
    const kinds = Object.entries(await tagStructures(40));
    for (const [name, { extension, bytes }] of kinds) {
      await t.step(name, async () => {
        const path = `${dir}/song.${extension}`;
        const copy = `${dir}/copy.${extension}`;
        await Deno.writeFile(path, bytes);
        // Some files show without any copy that they cannot be saved.
        const ranges = await trialRanges(path).catch(async (error) => {
          assert(error instanceof TagWriteRefusedError);
          assertEquals(await answerOf(path, title), error.reason);
        });
        if (!ranges) return;
        const length = trialLength(ranges);
        if (length < bytes.length) short++;
        // A recording can be hours long.
        else assert(!/^(wav|long)/.test(name), 'only a part of the sound');
        for (
          const change of [
            title,
            { picture: { bytes: cover, mime: 'image/jpeg' } },
            { lyrics: { text: 'Words' } },
          ]
        ) {
          await Deno.writeFile(path, bytes);
          await copyForTrial(path, copy, ranges);
          assertEquals((await Deno.stat(copy)).size, length);
          assertEquals(
            await answerOf(copy, change),
            await answerOf(path, change),
          );
          await Deno.remove(copy);
        }
      });
    }
    assert(short > 50, `${short} of ${kinds.length} needed only a part`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('save check: the parts of an MP3 hold every tag, and unclear files are copied whole', () => {
  const size = 10_000_000;
  const sync = new Uint8Array([0xff, 0xfb, 0, 0, 0, 0, 0, 0, 0, 0]);
  const id3 = new Uint8Array([73, 68, 51, 4, 0, 0, 0, 0, 100, 0]);
  const plain = new Uint8Array(160);
  assertEquals(mp3TagParts(sync, plain, size), {
    start: 65536,
    end: size - 65536,
  });
  assertEquals(mp3TagParts(id3, plain, size)!.start, 10 + 12800 + 65536);
  const footer = Buffer.alloc(32);
  footer.write('APETAGEX');
  footer.writeUInt32LE(200_000, 12);
  for (const at of [128, 0]) {
    const tail = Buffer.alloc(160);
    footer.copy(tail, at);
    assert(mp3TagParts(sync, tail, size)!.end <= size - 200_032 - (128 - at));
  }
  footer.writeUInt32LE(0xffffffff, 12);
  const huge = Buffer.alloc(160);
  footer.copy(huge, 128);
  assertEquals(mp3TagParts(sync, huge, size), null);
  assertEquals(mp3TagParts(sync, plain, 100_000), null);
  assertEquals(mp3TagParts(new Uint8Array(10), plain, size), null);
  id3[6] = 200;
  assertEquals(mp3TagParts(id3, plain, size), null);
});

async function setup(options: {
  writeTags?: typeof writeTags;
  free?: bigint;
} = {}) {
  const dir = await Deno.makeTempDir({ prefix: 'save-check-' });
  const music = `${dir}/music`;
  await Deno.mkdir(music);
  const store = await openStore(`${dir}/data`);
  const path = `${music}/song.mp3`;
  const { bytes } = await oldTagFile('ape');
  await Deno.writeFile(path, bytes);
  const copies: string[] = [];
  const check = createSaveCheck({
    store,
    dataDir: `${dir}/data`,
    ...(options.free === undefined
      ? {}
      : { availableBytes: () => Promise.resolve(options.free!) }),
    async writeTags(copy, ...rest) {
      copies.push(copy);
      await (options.writeTags ?? writeTags)(copy, ...rest);
    },
  });
  return {
    dir,
    store,
    path,
    bytes,
    check,
    copies,
    song: { id: 'song', path },
    trials: () => [...Deno.readDirSync(`${dir}/data/save-check`)],
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('save check: the writer is asked once, on a private copy, and again for another file or writer', async () => {
  const f = await setup();
  try {
    const ask = () => f.check.ask(f.song, title, 'fields:a');
    assertEquals(await ask(), { reason: 'ape_tag', news: true });
    assertEquals(await ask(), { reason: 'ape_tag', news: false });
    assertEquals(f.copies.length, 1);
    assert(f.copies[0].startsWith(`${f.dir}/data/save-check/`));
    assertEquals(f.trials(), []);
    // The library has seen nothing of it.
    assertEquals([...Deno.readDirSync(`${f.dir}/music`)].length, 1);
    assertEquals(await Deno.readFile(f.path), new Uint8Array(f.bytes));
    // Another date is another file.
    await Deno.utime(f.path, new Date(1000), new Date(1000));
    assertEquals((await ask()).news, true);
    // An older writer's answer is no answer.
    const answer = (await f.store.saves.answer('song', 'fields:a'))!;
    await f.store.saves.remember('song', 'fields:a', {
      ...answer,
      writer: tagWriterVersion - 1,
    });
    assertEquals((await ask()).news, true);
    assertEquals(f.copies.length, 3);
    // Another fix replaces the answer about the first.
    await f.check.ask(f.song, title, 'fields:b');
    assertEquals(await f.store.saves.answer('song', 'fields:a'), null);
  } finally {
    await f.close();
  }
});

Deno.test('save check: an ordinary file needs no trial', async () => {
  const f = await setup();
  try {
    await Deno.writeFile(
      f.path,
      (await tagStructures())['ID3v2.4, ordinary frames'].bytes,
    );
    assertEquals(await f.check.ask(f.song, title, 'fields:a'), {
      reason: null,
      news: false,
    });
    assertEquals(f.copies, []);
  } finally {
    await f.close();
  }
});

Deno.test('save check: without room or a clear answer nobody knows, and nothing is remembered', async () => {
  for (
    const options of [
      { free: 1000n },
      { writeTags: () => Promise.reject(new Error('something else')) },
    ]
  ) {
    const f = await setup(options);
    try {
      assertEquals(await f.check.ask(f.song, title, 'fields:a'), {
        reason: undefined,
        news: false,
      });
      assertEquals(await f.store.saves.answer('song', 'fields:a'), null);
      assertEquals(f.trials(), []);
    } finally {
      await f.close();
    }
  }
});

Deno.test('save check: one trial at a time, and a cancelled one leaves nothing', async () => {
  let running = 0;
  let most = 0;
  const entered = Promise.withResolvers<void>();
  const f = await setup({
    async writeTags(copy, change, signal) {
      most = Math.max(most, ++running);
      entered.resolve();
      try {
        if (signal) {
          await new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason))
          );
        }
        await writeTags(copy, change);
      } finally {
        running--;
      }
    },
  });
  try {
    const abort = new AbortController();
    const first = f.check.ask(f.song, title, 'fields:a', abort.signal);
    const second = f.check.ask(f.song, { lyrics: { text: 'a' } }, 'lyrics');
    await entered.promise;
    abort.abort(new Error('scan stopped'));
    await assertRejects(() => first, Error, 'scan stopped');
    assertEquals((await second).reason, 'ape_tag');
    assertEquals(most, 1);
    assertEquals(await f.store.saves.answer('song', 'fields:a'), null);
    assertEquals(f.trials(), []);
  } finally {
    await f.close();
  }
});

Deno.test('save check: what a killed server left goes at the next start', async () => {
  const f = await setup();
  try {
    const folder = `${f.dir}/data/save-check`;
    await Deno.mkdir(folder);
    await Deno.writeTextFile(`${folder}/left.mp3`, 'left');
    await f.check.start();
    assertEquals(f.trials(), []);
    assertEquals((await Deno.stat(folder)).mode! & 0o777, 0o700);
  } finally {
    await f.close();
  }
});

Deno.test('save check: a refusal that ends is news once, whether the file is fine now or nobody knows', async () => {
  let unknown = false;
  const f = await setup({
    writeTags: (...args) =>
      unknown ? Promise.reject(new Error('share')) : writeTags(...args),
  });
  try {
    const ask = () => f.check.ask(f.song, title, 'fields:a');
    assertEquals(await ask(), { reason: 'ape_tag', news: true });
    unknown = true;
    await Deno.utime(f.path, new Date(1000), new Date(1000));
    assertEquals(await ask(), { reason: undefined, news: true });
    assertEquals(await ask(), { reason: undefined, news: false });
    unknown = false;
    assertEquals(await ask(), { reason: 'ape_tag', news: true });
    await Deno.writeFile(
      f.path,
      (await tagStructures())['ID3v2.4, ordinary frames'].bytes,
    );
    assertEquals(await ask(), { reason: null, news: true });
    assertEquals(await ask(), { reason: null, news: false });
  } finally {
    await f.close();
  }
});
