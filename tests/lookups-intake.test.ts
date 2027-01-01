import { assert, assertEquals, assertRejects } from '@std/assert';
import { createDecisions } from '../src/decisions.ts';
import { createLibraries } from '../src/libraries.ts';
import { lyricsCollectionHash } from '../src/lyrics.ts';
import { LookupHost } from '../src/lookups/host.ts';
import { rawSql } from '../src/store/testing.ts';
import { eventually, lookupPlugin } from './helpers/lookup.ts';
import {
  type LookupLibrary,
  lookupLibrary,
  sourceManifest,
  TYPES,
} from './helpers/lookup-library.ts';
import { lookupLyrics } from './helpers/lyrics-lookup.ts';
import { pictured } from './helpers/pictured.ts';
import { queueClock } from './helpers/queue-clock.ts';
import { scanWithRelease } from './helpers/released-catalog.ts';

const DAY = 86400000;

function lookupTest(name: string, fn: (f: LookupLibrary) => Promise<void>) {
  Deno.test(name, async () => {
    const f = await lookupLibrary();
    try {
      await fn(f);
    } finally {
      await f.close();
    }
  });
}

/** Two songs each in two albums of two artists, all of them looked at. */
async function twoAlbums(f: LookupLibrary) {
  for (const artist of ['Ann', 'Bob']) {
    for (const track of [1, 2]) {
      await f.song(`${artist}/${artist}s/${artist} ${track}.mp3`);
    }
  }
  await f.source();
  const runner = await f.start();
  await f.scanned('full');
  return runner;
}
const ANN = ['album Anns', 'artist Ann', 'song Ann 1', 'song Ann 2'];
const BOB = ['album Bobs', 'artist Bob', 'song Bob 1', 'song Bob 2'];

lookupTest(
  'after a quick or folder scan only what changed is looked at, with the same statements in a larger library',
  async (f) => {
    const counts: number[] = [];
    const runner = await twoAlbums(f);
    assertEquals(await f.asked(), [...ANN, ...BOB].sort());
    for (const more of [0, 6]) {
      for (let n = 1; n <= more; n++) {
        await f.song(`More ${n}/Album ${n}/a.mp3`);
      }
      await f.scanned('quick');
      // A comment is in no question about the song, its album or its artist.
      await f.song('Ann/Anns/Ann 1.mp3', { COMM: `eng\0Comment ${more}` });
      await f.scan('quick', 'Ann/Anns');
      counts.push(await f.statements(() => runner.afterScan()));
      await f.forget();
      await f.song('Ann/Anns/Ann 1.mp3', { TIT2: `Renamed ${more}` });
      await f.scanned('quick', 'Ann/Anns');
      // The other song has the same facts. Nothing remembers any more that the
      // album and its artist were asked about.
      assertEquals(await f.asked(), [
        'album Anns',
        'artist Ann',
        `song Renamed ${more}`,
      ]);
      await f.song('Ann/Anns/Ann 1.mp3');
      await f.scanned('quick');
    }
    assertEquals(counts[1], counts[0]);
  },
);

lookupTest('an album which loses a song is asked about again', async (f) => {
  await twoAlbums(f);
  await f.forget();
  await f.remove('Ann/Anns/Ann 1.mp3');
  await f.scanned('quick');
  assertEquals(await f.asked(), ['album Anns', 'artist Ann']);
  await f.forget();
  await f.song('Bob/Bobs/Bob 1.mp3', { TALB: 'Another' });
  await f.scanned('quick');
  assert((await f.asked()).includes('album Bobs'));
});

lookupTest(
  'a quick scan which finds nothing new asks for nothing',
  async (f) => {
    await twoAlbums(f);
    await f.forget();
    await f.scanned('quick');
    assertEquals(await f.asked(), []);
  },
);

lookupTest(
  'a cover, photo or lyrics file which is gone is looked for after a quick scan',
  async (f) => {
    await twoAlbums(f);
    await f.write('Ann/Anns/cover.jpg', 'cover');
    await f.write('Ann/artist.jpg', 'photo');
    await f.write('Ann/Anns/Ann 2.lrc', '[00:01.00]Words');
    await f.scanned('quick');
    await f.forget();
    await f.scanned('quick');
    assertEquals(await f.asked(), []);
    for (
      const [file, item] of [
        ['Ann/Anns/cover.jpg', 'album Anns'],
        ['Ann/artist.jpg', 'artist Ann'],
        ['Ann/Anns/Ann 2.lrc', 'song Ann 2'],
      ]
    ) {
      await f.forget();
      await f.remove(file);
      await f.scanned('quick');
      assert((await f.asked()).includes(item), `${file}: ${await f.asked()}`);
      assert(!(await f.asked()).some((name) => BOB.includes(name)));
    }
  },
);

lookupTest(
  'a picture which stops counting because of another album is looked for',
  async (f) => {
    await f.song('Ann/Anns/CD1/one.mp3', { TPOS: '1/2', TALB: 'Anns' });
    await f.song('Ann/Anns/CD2/two.mp3', { TPOS: '2/2', TALB: 'Anns' });
    await f.write('Ann/Anns/cover.jpg', 'cover of both discs');
    await f.write('Ann/artist.jpg', 'photo');
    await f.source();
    await f.start();
    await f.scanned('full');
    assertEquals(await f.asked(), ['song one', 'song two']);
    // The folder of the album, and of its artist, is not theirs alone any more.
    await f.song('Ann/Anns/Guests/three.mp3', { TPE1: 'Bob', TALB: 'Guests' });
    await f.scanned('quick', 'Ann/Anns/Guests');
    assertEquals(await f.asked(), [
      'album Anns',
      'album Guests',
      'artist Ann',
      'artist Bob',
      'song one',
      'song three',
      'song two',
    ]);
  },
);

lookupTest(
  'facts which change with another item are asked about again',
  async (f) => {
    const tags = { TPE2: 'Ann' };
    await f.song('Ann/Anns/one.mp3', tags);
    await f.song('Ann/Others/two.mp3', tags);
    await f.source();
    const runner = await f.start();
    await f.scanned('full');
    // A MusicBrainz ID in one song is the artist's, and so in both songs' facts.
    await f.forget();
    await f.song('Ann/Anns/one.mp3', {
      ...tags,
      TXXX: 'MusicBrainz Artist Id\x0089ad4ac3-39f7-470e-963a-56509c546377',
    });
    await f.scanned('quick', 'Ann/Anns');
    assertEquals(await f.asked(), [
      'album Anns',
      'album Others',
      'artist Ann',
      'song one',
      'song two',
    ]);
    // A library's name is in the facts of its albums.
    await f.forget();
    await createLibraries(f.store).update(f.libraryId, { name: 'Renamed' });
    await runner.afterScan();
    await f.answered();
    assertEquals(await f.asked(), ['album Anns', 'album Others']);
  },
);

lookupTest(
  'an artist who loses the albums of a removed library is asked about again',
  async (f) => {
    await twoAlbums(f);
    await Deno.mkdir(`${f.dir}/more/Album`, { recursive: true });
    await Deno.copyFile(
      `${f.root}/Ann/Anns/Ann 1.mp3`,
      `${f.dir}/more/Album/copy.mp3`,
    );
    await f.song('Ann/Later/Ann 3.mp3');
    await Deno.rename(
      `${f.root}/Ann/Later/Ann 3.mp3`,
      `${f.dir}/more/Album/copy.mp3`,
    );
    await f.remove('Ann/Later');
    const libraries = createLibraries(f.store);
    const more = await libraries.add('More', `${f.dir}/more`);
    await f.scanned('quick');
    await f.forget();
    await libraries.remove(more.id);
    const runner = await f.start();
    await runner.afterScan();
    await f.answered();
    assertEquals(await f.asked(), ['artist Ann']);
  },
);

lookupTest('a full scan has everything it covers looked at', async (f) => {
  await twoAlbums(f);
  await f.forget();
  await f.scanned('full', 'Ann');
  assertEquals(await f.asked(), ANN);
  await f.scanned('full');
  assertEquals(await f.asked(), [...ANN, ...BOB].sort());
  assertEquals(await f.jobs(), 8, 'each once');
});

lookupTest(
  'a source which is switched on, approved or has more to offer looks at everything without a scan',
  async (f) => {
    const ALL = [...ANN, ...BOB].sort();
    const setting = 'lookups.plugin.second';
    await f.state.set(`${setting}.hosts`, '');
    await f.source('second', {
      network: { hosts: ['fixture.test'], ratePerMinute: 600000 },
      capabilities: TYPES.slice(0, 1),
    });
    let runner = await twoAlbums(f);
    assertEquals(await f.asked('second'), [], 'no host is approved');
    const before = await f.jobs();
    await f.state.set(`${setting}.hosts`, 'fixture.test');
    await eventually(async () => (await f.asked('second')).length === 2);
    await f.answered();
    assertEquals(await f.asked('second'), ['album Anns', 'album Bobs']);
    assertEquals(
      await f.jobs(),
      before + 2,
      'other sources have nothing to do',
    );

    await f.state.set(`${setting}.enabled`, 'false');
    await eventually(() =>
      runner.hosts.some((host) =>
        host.plugin.id === 'second' && host.state === 'disabled'
      )
    );
    await f.song('Cat/Cats/Cat 1.mp3');
    await f.scanned('quick');
    assertEquals((await f.asked('second')).length, 2);
    await f.state.set(`${setting}.enabled`, 'true');
    await eventually(async () => (await f.asked('second')).length === 3);
    assert((await f.asked('second')).includes('album Cats'));

    // Capabilities and versions are read when the server starts.
    await f.source('second', {
      network: { hosts: ['fixture.test'], ratePerMinute: 600000 },
    });
    runner = await f.start();
    await runner.afterScan();
    await f.answered();
    const CAT = ['album Cats', 'artist Cat', 'song Cat 1'];
    assertEquals(await f.asked('second'), [...ALL, ...CAT].sort());
    await rawSql(f.store).run(`UPDATE lookup_jobs SET last_error = 'earlier'`);
    await f.source('second', {
      network: { hosts: ['fixture.test'], ratePerMinute: 600000 },
      version: '2.0.0',
    });
    runner = await f.start();
    await runner.afterScan();
    await f.answered();
    assertEquals(await f.asked('second'), [...ALL, ...CAT].sort());
    const earlier = await rawSql(f.store).all<{ plugin: string }>(
      `SELECT DISTINCT plugin FROM lookup_jobs WHERE last_error = 'earlier'`,
    );
    assertEquals(earlier, [{ plugin: 'fixture' }]);
  },
);

lookupTest(
  'scans which end while a pass is running are looked at together',
  async (f) => {
    const runner = await twoAlbums(f);
    const { songFileFacts } = f.store.catalog;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const looked: (readonly string[])[] = [];
    f.store.catalog.songFileFacts = async (ids) => {
      if (ids.songs) looked.push(ids.songs);
      if (ids.songs && looked.length === 1) {
        entered.resolve();
        await release.promise;
      }
      return await songFileFacts(ids);
    };
    await f.song('Ann/Anns/Ann 1.mp3', { TIT2: 'First' });
    await f.scan('quick');
    const first = runner.afterScan();
    await entered.promise;
    const waiting = [];
    for (const title of ['Second', 'Third', 'Fourth']) {
      await f.song('Ann/Anns/Ann 1.mp3', { TIT2: title });
      await f.song('Bob/Bobs/Bob 1.mp3', { TIT2: `${title} too` });
      await f.scan('quick');
      waiting.push(runner.afterScan());
    }
    release.resolve();
    await Promise.all([first, ...waiting]);
    f.store.catalog.songFileFacts = songFileFacts;
    await f.answered();
    // One more look for all three scans, at both songs together.
    assertEquals(looked.map((ids) => ids.length), [1, 2]);
    const asked = await f.asked();
    assert(asked.includes('song Fourth') && asked.includes('song Fourth too'));
  },
);

lookupTest(
  'a source which crashed gets no jobs, is started again and then looks at everything',
  async (f) => {
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.source();
    const start = LookupHost.prototype.start;
    let broken = true;
    const failing = new Set<LookupHost>();
    LookupHost.prototype.start = function () {
      if (!broken) return start.call(this);
      failing.add(this);
      this.state = 'failed';
      return Promise.reject(new Error('cannot start'));
    };
    try {
      const runner = await f.start();
      await f.scan('full');
      await runner.afterScan();
      assert(failing.size);
      assertEquals(await f.jobs(), 0);
      broken = false;
      // Nothing changed, but every pass tries it again.
      await f.scan('quick');
      await runner.afterScan();
      await eventually(async () => await f.jobs() === 3);
      await f.answered();
      assertEquals(await f.asked(), ['album Anns', 'artist Ann', 'song Ann 1']);
    } finally {
      LookupHost.prototype.start = start;
    }
  },
);

lookupTest(
  'a failed job is repeated after a day, or at once for other facts, on request or with other settings',
  async (f) => {
    const time = queueClock();
    const setting = 'lookups.plugin.fixture.settings.failing';
    await f.state.set(setting, 'Ann');
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.song('Bob/Bobs/Bob 1.mp3');
    await f.source();
    const runner = await f.start(time.clock);
    const failed = ['album Anns', 'artist Ann', 'song Ann 1'];
    await f.scanned('full');
    assertEquals(await f.asked('fixture', 'failed'), failed);
    assertEquals(await f.jobs(), 6);
    await f.scanned('full');
    await f.scanned('quick', 'Ann');
    assertEquals(await f.jobs(), 6, 'not by every pass');

    const [album] = await f.store.catalog.listAlbums({
      sort: 'name',
      offset: 0,
      size: 1,
    });
    await runner.request({ type: 'artist', id: album.artistId! }, 'all');
    await f.answered();
    assertEquals(await f.jobs(), 7, 'on request');
    await f.song('Ann/Anns/Ann 1.mp3', { TIT2: 'Ann 2' });
    await f.scanned('quick', 'Ann');
    assertEquals(await f.jobs(), 9, 'the song and its album have other facts');

    time.advance(DAY);
    // A scan elsewhere is enough: nobody has to look at the item again.
    await f.scanned('quick', 'Bob');
    assertEquals(await f.asked('fixture', 'failed'), [
      'album Anns',
      'artist Ann',
      'song Ann 2',
    ]);
    assertEquals(await f.jobs(), 6, 'and the earlier failures are gone');

    await f.state.set(setting, '');
    await eventually(async () =>
      (await f.asked('fixture', 'done')).length === 6
    );
    assertEquals(await f.jobs(), 6);
  },
);

lookupTest(
  'piles of failures from earlier versions go at the start, and the last one still counts',
  async (f) => {
    await f.state.set('lookups.plugin.fixture.settings.failing', 'Ann');
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.source();
    await f.start();
    await f.scanned('full');
    await f.stop();
    await rawSql(f.store).run(`INSERT INTO lookup_jobs
    BY NAME SELECT * EXCLUDE (id, seq, range), uuid()::VARCHAR AS id
    FROM lookup_jobs, range(5)`);
    await rawSql(f.store).run(`INSERT INTO lookup_jobs
    BY NAME SELECT * EXCLUDE (id, seq, facts_hash, finished_at),
      uuid()::VARCHAR AS id, 'other facts' AS facts_hash,
      finished_at - INTERVAL 40 DAY AS finished_at
    FROM lookup_jobs`);
    assertEquals(await f.jobs(), 36);
    await f.start();
    await f.scanned('full');
    assertEquals(await f.jobs(), 3);
    assertEquals((await f.asked('fixture', 'failed')).length, 3);
  },
);

lookupTest(
  'what is still missing when its answer is removed is looked at again',
  async (f) => {
    const runner = await twoAlbums(f);
    await f.write('Ann/Anns/cover.jpg', 'cover');
    await f.scanned('quick');
    await rawSql(f.store).run(`UPDATE lookup_jobs
    SET finished_at = finished_at - INTERVAL 40 DAY, last_error = 'old'`);
    await f.store.lookups.purgeFinished(Date.now() - 30 * DAY);
    await runner.afterScan();
    await f.answered();
    assertEquals(
      await f.asked(),
      [...ANN, ...BOB].filter((name) => name !== 'album Anns').sort(),
    );
  },
);

lookupTest(
  'looking at the whole library takes the same statements for any number of songs',
  async (f) => {
    const runner = await twoAlbums(f);
    const counts: number[] = [];
    for (const more of [0, 10]) {
      for (let n = 1; n <= more; n++) {
        await f.song(`More ${n}/Album ${n}/a.mp3`);
      }
      await f.scanned('quick');
      await f.scan('full');
      counts.push(await f.statements(() => runner.afterScan()));
    }
    assertEquals(counts[1], counts[0]);
  },
);

lookupTest('a stop at any point of a pass loses nothing', async (f) => {
  await f.source();
  for (const artist of ['Ann', 'Bob']) {
    await f.song(`${artist}/${artist}s/${artist} 1.mp3`);
    await f.song(`${artist}/${artist}s/${artist} 2.mp3`);
  }
  const { albumDetails } = f.store.catalog;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.store.catalog.albumDetails = async (ids) => {
    entered.resolve();
    await release.promise;
    return await albumDetails(ids);
  };
  const runner = await f.start();
  await f.scan('quick');
  void runner.afterScan().catch(() => {});
  await entered.promise;
  const stopped = f.stop();
  release.resolve();
  await stopped;
  assertEquals(await f.jobs(), 0);
  await f.reopen();
  // No scan and no event: the start alone.
  await f.start();
  await eventually(async () => await f.jobs() === 8);
  assertEquals(await f.asked(), [...ANN, ...BOB].sort());
});

lookupTest(
  'changes of a scan which stops after the catalog was saved are looked at later',
  async (f) => {
    const runner = await twoAlbums(f);
    await f.forget();
    const { reconcileLocal } = f.store.candidates;
    f.store.candidates.reconcileLocal = () => Promise.reject(new Error('full'));
    await f.song('Ann/Anns/Ann 1.mp3', { TIT2: 'Renamed' });
    await assertRejects(() => f.scan('quick'), Error, 'full');
    f.store.candidates.reconcileLocal = reconcileLocal;
    await f.scan('quick', 'Bob');
    await runner.afterScan();
    await f.answered();
    assert((await f.asked()).includes('song Renamed'));
  },
);

lookupTest(
  'albums of a read-only library are looked at once it can be written to',
  async (f) => {
    await Deno.mkdir(`${f.root}/Ann`);
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.source();
    await Deno.chmod(f.root, 0o555);
    const runner = await f.start();
    await f.scanned('full');
    assertEquals(await f.asked(), ['artist Ann', 'song Ann 1']);
    await Deno.chmod(f.root, 0o755);
    await f.scan('quick');
    await runner.afterScan();
    assertEquals(await f.asked(), ['album Anns', 'artist Ann', 'song Ann 1']);
  },
);

lookupTest(
  'photos are looked for of artists, not of everyone in the credits',
  async (f) => {
    await f.song('Ann/Anns/Ann 1.mp3', { TCOM: 'Composer' });
    await f.source();
    await f.start();
    await f.scanned('full');
    assertEquals(await f.asked(), ['album Anns', 'artist Ann', 'song Ann 1']);
    await f.song('Ann/Anns/Ann 1.mp3', { TPE1: 'Composer', TCOM: 'Composer' });
    await f.scanned('quick');
    assert((await f.asked()).includes('artist Composer'));
  },
);

lookupTest(
  'what was written into a file since its scan is not looked for',
  async (f) => {
    const picture = await Deno.readFile(
      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
    );
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.song('Bob/Bobs/Bob 1.mp3');
    await f.scan('full');
    await f.song('Ann/Anns/Ann 1.mp3', { USLT: 'eng\0Words' });
    await pictured(`${f.root}/Bob/Bobs/Bob 1.mp3`, picture);
    await f.source();
    const runner = await f.start();
    await runner.afterScan();
    await f.answered();
    assertEquals(await f.asked(), [
      'album Anns',
      'artist Ann',
      'artist Bob',
      'song Bob 1',
    ]);
  },
);

lookupTest(
  'what is gone since the last scan is looked for when a source is switched on',
  async (f) => {
    const picture = await Deno.readFile(
      'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
    );
    const words = { USLT: 'eng\0Words' };
    const setting = 'lookups.plugin.fixture.enabled';
    await pictured(`${f.root}/Ann/Anns/Ann 1.mp3`, picture, {
      TIT2: 'Ann 1',
      TPE1: 'Ann',
      TPE2: 'Ann',
      TALB: 'Anns',
      ...words,
    });
    await f.song('Bob/Bobs/Bob 1.mp3');
    await f.write('Bob/Bobs/Bob 1.lrc', '[00:01.00]Words');
    await f.song('Cat/Cats/Cat 1.mp3', words);
    await f.state.set(setting, 'false');
    await f.source();
    const runner = await f.start();
    await f.scan('full');
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.remove('Bob/Bobs/Bob 1.lrc');
    await f.state.set(setting, 'true');
    await runner.afterScan();
    await f.answered();
    assertEquals(await f.asked(), [
      'album Anns',
      'album Bobs',
      'album Cats',
      'artist Ann',
      'artist Bob',
      'artist Cat',
      'song Ann 1',
      'song Bob 1',
    ]);
    // Too long now, though the file is the one which was scanned.
    await f.state.set('lyrics.maxBytes', '10');
    await runner.afterScan();
    await f.answered();
    assert((await f.asked()).includes('song Cat 1'));
  },
);

lookupTest(
  'what a look found on disk is missed when it goes before a scan has seen it',
  async (f) => {
    const setting = 'lookups.plugin.fixture.enabled';
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.state.set(setting, 'false');
    await f.source();
    const runner = await f.start();
    await f.scanned('full');
    const files = [
      'Ann/Anns/cover.jpg',
      'Ann/artist.jpg',
      'Ann/Anns/Ann 1.lrc',
    ];
    for (const file of files) await f.write(file, '[00:01.00]Words');
    await f.state.set(setting, 'true');
    await runner.afterScan();
    assertEquals(await f.asked(), [], 'nothing is missing');
    for (const file of files) await f.remove(file);
    await f.scanned('quick');
    assertEquals(await f.asked(), ['album Anns', 'artist Ann', 'song Ann 1']);
  },
);

lookupTest(
  'a failure which is due again is not dropped on the word of an old scan',
  async (f) => {
    const time = queueClock();
    await f.state.set('lookups.plugin.fixture.settings.failing', 'Ann');
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.write('Ann/Anns/Ann 1.lrc', '[00:01.00]Words');
    await f.source();
    const runner = await f.start(time.clock);
    await f.scanned('full');
    const [song] = await f.store.catalog.listSongs({ offset: 0, size: 1 });
    await runner.request({ type: 'song', id: song.id }, 'all');
    await f.answered();
    const failed = async () =>
      (await rawSql(f.store).all<{ id: string }>(
        `SELECT id FROM lookup_jobs
        WHERE entity_id = '${song.id}' AND state = 'failed'`,
      )).map(({ id }) => id);
    const [first, ...others] = await failed();
    assert(first && !others.length);
    await f.remove('Ann/Anns/Ann 1.lrc');
    time.advance(DAY);
    await runner.afterScan();
    await f.answered();
    const again = await failed();
    assertEquals(again.length, 1);
    assert(again[0] !== first, 'it was asked again');
  },
);

lookupTest(
  'lyrics which fit into a larger limit are not looked for',
  async (f) => {
    const setting = 'lookups.plugin.fixture.enabled';
    await f.state.set('lyrics.maxBytes', '10');
    await f.state.set(setting, 'false');
    await f.song('Ann/Anns/Ann 1.mp3', { USLT: 'eng\0Words in the file' });
    await f.source();
    await f.start();
    await f.scanned('full');
    await f.state.set('lyrics.maxBytes', '1048576');
    await f.state.set(setting, 'true');
    await f.scanned('quick');
    assertEquals(await f.asked(), ['album Anns', 'artist Ann']);
    await f.scanned('quick', 'Ann/Anns');
    await f.scanned('full');
    assertEquals(await f.asked(), ['album Anns', 'artist Ann']);
  },
);

lookupTest(
  'a full scan is no word about songs which it could not read',
  async (f) => {
    const words = '[00:01.00]Words';
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.write('Ann/Anns/Ann 1.lrc', words);
    await f.song('Bob/Bobs/Bob 1.mp3');
    await f.write('Bob/Bobs/Bob 1.lrc', words);
    await f.source();
    const runner = await f.start();
    await f.scanned('full');
    assert(!(await f.asked()).some((name) => name.startsWith('song')));
    // One song is unreadable, and one folder is while it is scanned.
    await Deno.chmod(`${f.root}/Ann/Anns/Ann 1.mp3`, 0);
    await f.remove('Ann/Anns/Ann 1.lrc');
    await Deno.chmod(`${f.root}/Bob/Bobs`, 0);
    try {
      await f.scan('full');
    } finally {
      await Deno.chmod(`${f.root}/Bob/Bobs`, 0o755);
    }
    await f.remove('Bob/Bobs/Bob 1.lrc');
    await runner.afterScan();
    await f.answered();
    const asked = await f.asked();
    assert(asked.includes('song Ann 1'), `${asked}`);
    assert(asked.includes('song Bob 1'), `${asked}`);
  },
);

lookupTest(
  'lyrics are not looked for because their songs are out of reach',
  async (f) => {
    const words = { USLT: 'eng\0Words' };
    await f.song('Ann/Anns/Ann 1.mp3', words);
    await f.song('Bob/Bobs/Bob 1.mp3');
    await f.write('Bob/Bobs/Bob 1.lrc', '[00:01.00]Words');
    await f.song('Cat/Cats/Cat 1.mp3', words);
    await f.source();
    await f.start();
    await f.scanned('full');
    await f.forget();
    const songs = async () =>
      (await f.asked()).filter((name) => name.startsWith('song'));
    await Deno.chmod(`${f.root}/Ann/Anns/Ann 1.mp3`, 0);
    await Deno.chmod(`${f.root}/Bob/Bobs`, 0);
    await f.scanned('full');
    assertEquals(await songs(), []);
    await Deno.chmod(`${f.root}/Bob/Bobs`, 0o755);
    await Deno.rename(f.root, `${f.root} away`);
    await f.scanned('full');
    await Deno.rename(`${f.root} away`, f.root);
    assertEquals(await songs(), []);
  },
);

lookupTest(
  'a source which fails while another one starts gets no jobs',
  async (f) => {
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.scan('full');
    await f.source('first');
    await f.source('second');
    const start = LookupHost.prototype.start;
    const starts = new Map<string, LookupHost[]>();
    LookupHost.prototype.start = async function () {
      const { id } = this.plugin;
      const calls = [...starts.get(id) ?? [], this];
      starts.set(id, calls);
      await start.call(this);
      // The first start follows from the settings, the second from the pass,
      // which has just found the other source working.
      if (id === 'second' && calls.length === 2) {
        const [first] = starts.get('first')!;
        first.revoke('fixture', false);
        first.state = 'failed';
      }
    };
    const { finishLooks } = f.store.lookups;
    let needless = 0;
    f.store.lookups.finishLooks = (batch, jobs = [], unwritable) => {
      const failed = starts.get('first')![0].state === 'failed';
      if (failed && jobs.some((job) => job.plugin === 'first')) needless++;
      return finishLooks(batch, jobs, unwritable);
    };
    try {
      const runner = await f.start();
      await runner.afterScan();
      await f.answered();
      assertEquals((await f.asked('second')).length, 3);
      assertEquals(needless, 0);
      // The next pass tries it again, and then it has everything to look at.
      await runner.afterScan();
      await eventually(async () => (await f.asked('first')).length === 3);
      assertEquals(await f.asked('first', 'failed'), []);
    } finally {
      LookupHost.prototype.start = start;
    }
  },
);

lookupTest(
  'a source for reference facts only works again after a failure',
  async (f) => {
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.scan('full');
    await lookupPlugin(
      `${f.dir}/lookups`,
      `export default { similar: () => ({ values: { 'artist.similar': [] } }) };`,
      'fixture',
      sourceManifest({
        capabilities: [{
          id: 'similar',
          accepts: 'artist',
          provides: ['artist.similar'],
          requires: [],
        }],
      }),
    );
    const runner = await f.start();
    await runner.afterScan();
    const [host] = runner.hosts;
    await eventually(() => host.state === 'ready');
    host.revoke('fixture', false);
    host.state = 'failed';
    const [artist] = await f.store.catalog.listArtists();
    await runner.reference.refresh('artist', artist.id);
    await eventually(async () => await f.jobs() === 1);
    await f.answered();
    assertEquals(await f.asked('fixture', 'done'), ['artist Ann']);
  },
);

lookupTest('rejected lyrics are looked for in the other sources', async (f) => {
  await f.song('Ann/Anns/Ann 1.mp3');
  await f.scan('full');
  const [song] = await f.store.catalog.listSongs({ offset: 0, size: 1 });
  const [candidate] = await f.store.candidates.addCandidates([{
    entityType: 'song',
    entityId: song.id,
    kind: 'lyrics',
    source: 'another',
    confidence: 'strong',
    imageHash: await lyricsCollectionHash(lookupLyrics),
    imageExt: 'lyrics',
    libraryId: f.libraryId,
    origin: 'https://provenance.invalid/song',
    details: {
      lyrics: {
        origin: 'https://provenance.invalid/song',
        entries: lookupLyrics,
      },
    },
  }]);
  await f.source();
  const runner = await f.start();
  await f.scanned('full');
  assertEquals(await f.asked(), ['album Anns', 'artist Ann']);
  await createDecisions(f.store).reject(candidate.id);
  await runner.afterScan();
  assert((await f.asked()).includes('song Ann 1'));
});

lookupTest(
  'an artist whose accepted photo is rejected is asked about again',
  async (f) => {
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.scan('full');
    const [artist] = await f.store.catalog.listArtists();
    const [candidate] = await f.store.candidates.addCandidates([{
      entityType: 'artist',
      entityId: artist.id,
      kind: 'cover',
      source: 'another',
      confidence: 'strong',
      imageHash: 'photo',
      imageExt: 'jpg',
      libraryId: null,
      origin: 'https://provenance.invalid/photo',
    }]);
    await f.store.candidates.setState(candidate.id, 'accepted');
    await f.source();
    const runner = await f.start();
    await f.scanned('full');
    assertEquals(await f.asked(), ['album Anns', 'song Ann 1']);
    await createDecisions(f.store).reject(candidate.id);
    await runner.afterScan();
    assert((await f.asked()).includes('artist Ann'));
  },
);

lookupTest(
  'another limit for lyrics decides again what is missing',
  async (f) => {
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.write('Ann/Anns/Ann 1.lrc', '[00:01.00]Words');
    await f.source();
    await f.start();
    await f.scanned('full');
    assertEquals(await f.asked(), ['album Anns', 'artist Ann']);
    await f.state.set('lyrics.maxBytes', '10');
    await f.scanned('quick');
    assertEquals(await f.asked(), ['album Anns', 'artist Ann', 'song Ann 1']);
  },
);

/** How many items were ever put on the list. */
async function listed(f: LookupLibrary): Promise<number> {
  const [{ n }] = await rawSql(f.store).all<{ n: bigint | null }>(
    `SELECT last_value AS n FROM duckdb_sequences()
    WHERE sequence_name = 'lookup_look_seq'`,
  );
  return Number(n ?? 0);
}

lookupTest(
  'what an older release scanned in between is asked about after the upgrade, by every source and once',
  async (f) => {
    await f.source('other');
    await twoAlbums(f);
    const pass = async () => {
      await (await f.start()).afterScan();
      await f.answered();
    };
    await f.stop();
    await f.song('New/News/New 1.mp3');
    await scanWithRelease(f.store);
    await f.forget();
    const before = await listed(f);
    await pass();
    const all = [...ANN, ...BOB, 'album News', 'artist New', 'song New 1'];
    assertEquals(await f.asked(), all.sort());
    assertEquals(await f.asked('other'), all);
    assertEquals(await listed(f) - before, 2 * all.length);
    await f.reopen();
    // The number itself moves by one when the database is opened again.
    const reopened = await listed(f);
    await pass();
    assertEquals(await listed(f), reopened, 'only once');
  },
);

lookupTest(
  'the first start after an older release puts everything on the list once, not twice',
  async (f) => {
    for (const track of [1, 2]) await f.song(`Ann/Anns/Ann ${track}.mp3`);
    await scanWithRelease(f.store);
    await f.source();
    assertEquals(await listed(f), 0, 'the older release has no list');
    await (await f.start()).afterScan();
    await f.answered();
    assertEquals(await f.asked(), ANN);
    assertEquals(await listed(f), ANN.length);
    await (await f.start()).afterScan();
    assertEquals(await listed(f), ANN.length);
  },
);

/** What a pass does between knowing what is missing and storing its jobs. */
type Step = 'rememberLyrics' | 'rememberPictures';
/** Looks at two songs which are new, and lets `meanwhile` happen right before
 * or after the first time the pass has files to remember, or has none. */
async function duringPass(
  f: LookupLibrary,
  [when, step, some]: ['before' | 'after', Step, boolean],
  prepare: () => Promise<unknown>,
  meanwhile: () => Promise<unknown>,
) {
  await f.source();
  const runner = await f.start();
  await runner.afterScan();
  for (const track of [1, 2]) await f.song(`Ann/Anns/Ann ${track}.mp3`);
  await f.scan('full');
  await prepare();
  const { catalog } = f.store;
  const remember = catalog[step] as (...args: unknown[]) => Promise<void>;
  let did = false;
  const once = async (files: unknown) => {
    if (did || (files as unknown[]).length > 0 !== some) return;
    did = true;
    await meanwhile();
  };
  Object.assign(catalog, {
    async [step](...args: unknown[]) {
      if (when === 'before') await once(args[0]);
      await remember(...args);
      if (when === 'after') await once(args[0]);
    },
  });
  try {
    await runner.afterScan();
    await f.answered();
  } finally {
    Object.assign(catalog, { [step]: remember });
  }
  assert(did);
}

lookupTest(
  'a song which gets lyrics and a new title during a pass is not asked about with that title',
  async (f) => {
    await duringPass(
      f,
      ['after', 'rememberLyrics', false],
      () => Promise.resolve(),
      async () => {
        await f.write('Ann/Anns/Ann 1.lrc', '[00:01.00]Words');
        for (const track of [1, 2]) {
          await f.song(`Ann/Anns/Ann ${track}.mp3`, { TIT2: `New ${track}` });
        }
        await f.scan('quick');
      },
    );
    const titles = (await rawSql(f.store).all<{ title: string }>(
      `SELECT DISTINCT f.title FROM lookup_jobs j
      JOIN files f ON f.id = j.entity_id ORDER BY f.title`,
    )).map(({ title }) => title);
    // The other one still has none.
    assertEquals(titles, ['New 2']);
  },
);

lookupTest(
  'lyrics, a cover and a photo which no scan has seen and which go during a pass are missing at once',
  async (f) => {
    for (
      const [step, file] of [
        ['rememberLyrics', 'Ann/Anns/Ann 1.lrc'],
        ['rememberPictures', 'Ann/Anns/cover.jpg'],
        ['rememberPictures', 'Ann/artist.jpg'],
      ] as const
    ) {
      await f.forget();
      await duringPass(
        f,
        ['before', step, true],
        () => f.write(file, '[00:01.00]Words'),
        async () => {
          await f.remove(file);
          // It has never known this file, so nothing has changed for it.
          await f.scan('quick');
        },
      );
      // No other scan helps out.
      assertEquals(await f.asked(), ANN, file);
    }
  },
);

/** Calls `each` before every look at the list of what is waiting, with the
 * number of looks so far. A pass without an end fails. */
function everyRound(
  f: LookupLibrary,
  each: (round: number, type: string) => Promise<unknown>,
) {
  const { lookups } = f.store;
  const { looks } = lookups;
  const seen = { rounds: 0 };
  lookups.looks = async (type, limit) => {
    assert(++seen.rounds < 100, 'the pass goes round and round');
    await each(seen.rounds, type);
    return await looks(type, limit);
  };
  return seen;
}
/** Every job ever stored: what it asked, and how often the source was called. */
const everyJob = async (f: LookupLibrary) =>
  (await rawSql(f.store).all<{ job: string }>(
    `SELECT entity_type || ' ' || attempts AS job FROM lookup_jobs ORDER BY job`,
  )).map(({ job }) => job);
const ONCE = ['album 1', 'artist 1', 'song 1'];

for (const what of ['come and go', 'change'] as const) {
  lookupTest(
    `a pass ends though new files ${what} during every round, and the source is asked once`,
    async (f) => {
      await f.source();
      const runner = await f.start();
      await runner.afterScan();
      await f.song('Ann/Anns/Ann 1.mp3');
      await f.scan('full');
      const files = [
        'Ann/Anns/Ann 1.lrc',
        'Ann/Anns/cover.jpg',
        'Ann/artist.jpg',
      ];
      let isChanging = true;
      const seen = everyRound(f, async (round) => {
        for (const file of files) {
          if (isChanging && (round % 2 || what === 'change')) {
            await f.write(file, '[00:01.00]Words');
          } else await f.remove(file).catch(() => {});
        }
      });
      // Also after further scans.
      for (let n = 0; n < 4; n++) {
        seen.rounds = 0;
        await runner.afterScan();
        // For each kind one round, one more because of a new file, and an empty
        // one. Then a second pass, since that was announced, with nothing to do.
        assert(seen.rounds <= 12, `${seen.rounds} rounds`);
        await f.scan('quick');
      }
      isChanging = false;
      seen.rounds = 0;
      await runner.afterScan();
      await f.scanned('quick');
      assertEquals(await everyJob(f), ONCE);
    },
  );
}

lookupTest(
  'an item which is marked again in every round is asked about once, as soon as that stops',
  async (f) => {
    await f.source();
    // Its answer is stored with the song, which marks that once more.
    await f.state.set('lookups.plugin.fixture.settings.finding', 'Ann 1');
    const runner = await f.start();
    await runner.afterScan();
    await f.song('Ann/Anns/Ann 1.mp3');
    await f.scan('full');
    const { finishLooks } = f.store.lookups;
    const marks = { album: 0, artist: 0, song: 0 };
    const tables = { album: 'albums', artist: 'artists', song: 'files' };
    f.store.lookups.finishLooks = async (batch, jobs, unwritable) => {
      const type = batch.type as keyof typeof marks;
      const isMarked = marks[type] < 10;
      if (isMarked) {
        marks[type]++;
        await rawSql(f.store).run(`INSERT INTO lookup_looks
          (entity_type, entity_id, plugin, scanned)
          SELECT '${type}', id, '', false FROM ${tables[type]}`);
      }
      await finishLooks(batch, jobs, unwritable);
      const asked = (await everyJob(f)).some((job) => job.startsWith(type));
      assertEquals(asked, !isMarked);
    };
    const seen = everyRound(f, () => Promise.resolve());
    await runner.afterScan();
    // One round for each mark, the one which counts, and an empty one. If the
    // answer comes early, one more for its mark and another pass.
    assertEquals(marks, { album: 10, artist: 10, song: 10 });
    assert(seen.rounds <= 3 * 12 + 5, `${seen.rounds} rounds`);
    await f.answered();
    // Neither the answer nor another pass asks anything again.
    for (let n = 0; n < 3; n++) await runner.afterScan();
    await f.answered();
    assertEquals(await everyJob(f), ONCE);
  },
);
