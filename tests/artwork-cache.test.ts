import { assertEquals } from '@std/assert';
import { createArtworkCache } from '../src/artwork-cache.ts';

const SIZE = 1000;
const name = (n: number) => `${n.toString(16).padStart(64, '0')}.png`;
const image = (n: number) => new Uint8Array(SIZE).fill(n);

async function setup(fn: (dir: string) => Promise<void>) {
  const root = await Deno.makeTempDir({ prefix: 'melofon-artwork-cache-' });
  try {
    await fn(`${root}/images`);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}
const kept = (dir: string) =>
  [...Deno.readDirSync(dir)].map((entry) => parseInt(entry.name, 16)).sort((
    a,
    b,
  ) => a - b);

Deno.test('the image cache lists its folder once, whatever is read and written', async () => {
  await setup(async (dir) => {
    const limit = 100 * SIZE;
    const earlier = createArtworkCache(dir);
    for (let n = 0; n < 20; n++) await earlier.put(name(n), image(n), limit);
    const { readDir, stat } = Deno;
    let listings = 0;
    let looks = 0;
    Deno.readDir = (path) => (listings++, readDir(path));
    Deno.stat = (path) => (looks++, stat(path));
    try {
      const cache = createArtworkCache(dir);
      for (let round = 0; round < 3; round++) {
        for (let n = 0; n < 20; n++) {
          assertEquals(await cache.get(name(n), limit), image(n));
        }
        assertEquals(await cache.get(name(99), limit), null);
        await cache.put(name(20 + round), image(20 + round), limit);
      }
    } finally {
      Deno.readDir = readDir;
      Deno.stat = stat;
    }
    assertEquals([listings, looks], [1, 20]);
  });
});

Deno.test('an image removed by hand is a miss and no longer counts towards the limit', async () => {
  await setup(async (dir) => {
    const limit = 3 * SIZE;
    const cache = createArtworkCache(dir);
    for (const n of [1, 2, 3]) await cache.put(name(n), image(n), limit);
    await Deno.remove(`${dir}/${name(3)}`);
    assertEquals(await cache.get(name(3), limit), null);
    await cache.put(name(4), image(4), limit);
    assertEquals(kept(dir), [1, 2, 4]);
    await Deno.remove(dir, { recursive: true });
    assertEquals(await cache.get(name(1), limit), null);
    await cache.put(name(5), image(5), limit);
    assertEquals(await cache.get(name(5), limit), image(5));
  });
});

Deno.test('the limit holds with concurrent writes and drops the least recently used images', async () => {
  await setup(async (dir) => {
    const limit = 5 * SIZE;
    const cache = createArtworkCache(dir);
    await Promise.all(
      Array.from({ length: 20 }, (_, n) => cache.put(name(n), image(n), limit)),
    );
    assertEquals(kept(dir), [15, 16, 17, 18, 19]);
    assertEquals(await cache.get(name(15), limit), image(15));
    await cache.put(name(20), image(20), limit);
    assertEquals(kept(dir), [15, 17, 18, 19, 20]);
    // Writing an image again replaces it and does not count twice.
    await cache.put(name(17), image(17), limit);
    assertEquals(kept(dir), [15, 17, 18, 19, 20]);
    // An image which cannot fit is not worth all the others.
    await cache.put(name(21), new Uint8Array(limit + 1), limit);
    assertEquals(kept(dir), [15, 17, 18, 19, 20]);
  });
});

Deno.test('a lower limit takes effect with the next read, and none keeps nothing', async () => {
  await setup(async (dir) => {
    const cache = createArtworkCache(dir);
    for (const n of [1, 2, 3]) await cache.put(name(n), image(n), 3 * SIZE);
    assertEquals(await cache.get(name(3), 2 * SIZE), image(3));
    assertEquals(kept(dir), [2, 3]);
    assertEquals(await cache.get(name(3), 0), null);
    await cache.put(name(4), image(4), 0);
    assertEquals(kept(dir), []);
  });
});

Deno.test('the order of last use survives a restart', async () => {
  await setup(async (dir) => {
    const limit = 3 * SIZE;
    const before = createArtworkCache(dir);
    for (const n of [1, 2, 3]) await before.put(name(n), image(n), limit);
    await before.get(name(1), limit);
    const after = createArtworkCache(dir);
    await after.put(name(4), image(4), limit);
    assertEquals(kept(dir), [1, 3, 4]);
    await after.put(name(5), image(5), limit);
    assertEquals(kept(dir), [1, 4, 5]);
  });
});

Deno.test('storage which refuses file dates still serves its images and keeps the limit', async () => {
  await setup(async (dir) => {
    const limit = 3 * SIZE;
    const cache = createArtworkCache(dir);
    const { utime } = Deno;
    let refused = 0;
    Deno.utime = () => {
      refused++;
      return Promise.reject(new Deno.errors.PermissionDenied('fixture'));
    };
    try {
      for (const n of [1, 2, 3]) await cache.put(name(n), image(n), limit);
      assertEquals(await cache.get(name(1), limit), image(1));
      // The order of use still counts, only the next start won't know it.
      await cache.put(name(4), image(4), limit);
      assertEquals(kept(dir), [1, 3, 4]);
      await cache.put(name(5), image(5), limit);
      assertEquals(kept(dir), [1, 4, 5]);
      const restarted = createArtworkCache(dir);
      assertEquals(await restarted.get(name(5), limit), image(5));
      await restarted.put(name(6), image(6), limit);
      assertEquals(kept(dir).length, 3);
    } finally {
      Deno.utime = utime;
    }
    assertEquals(refused, 8);
  });
});
