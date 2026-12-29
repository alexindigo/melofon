// tests/media.test.ts — M3 media-retrieval leftovers over the opensubsonic
// hat: getScanStatus/startScan (with Navidrome's folderCount/lastScan
// extras), download (stream bytes + Content-Disposition), getLyrics
// (embedded USLT only), and the bookmark trio.
import { assert, assertEquals } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { seedFirstUser } from '../src/users.ts';
import { createScan } from '../src/scan.ts';
import { createLibraries } from '../src/libraries.ts';
import { createUserService } from '../src/user.ts';
import { createLibrary } from '../src/library.ts';
import { createAnnotation } from '../src/annotation.ts';
import { createListens } from '../src/listens.ts';
import { createBookmarks } from '../src/bookmarks.ts';
import { createPodcastProgress } from '../src/podcast-progress.ts';
import { createNotify } from '../src/notify.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createStream } from '../src/stream.ts';
import { createFileSource } from '../src/file-source.ts';
import { createMedia, imagePixels, movingVideoStream } from '../src/media.ts';
import {
  AV_DISPOSITION_ATTACHED_PIC,
  AV_DISPOSITION_DEFAULT,
  AVMEDIA_TYPE_AUDIO,
  AVMEDIA_TYPE_VIDEO,
} from 'node-av';
import { parseFile } from 'music-metadata';
import { attachedPictureFixture } from './helpers/attached-picture.ts';
import { pixelPng, twoFrameGif } from './helpers/pixel-image.ts';
import { createZip } from '../src/zip.ts';
import { BlobReader, Uint8ArrayWriter, ZipReader } from '@zip-js/zip-js';
import { loadLayers } from '../src/layers.ts';
import { createState } from '../src/state.ts';
import { facade } from '../src/facade.ts';

const AUTH = 'u=admin&p=test&v=1.16.1&c=melofon-test';

Deno.test('moving video selection excludes attachments and preserves genuine stream order', () => {
  const cover = {
    codecpar: { codecType: AVMEDIA_TYPE_VIDEO },
    disposition: AV_DISPOSITION_ATTACHED_PIC | AV_DISPOSITION_DEFAULT,
  };
  const audio = { codecpar: { codecType: AVMEDIA_TYPE_AUDIO }, disposition: 0 };
  const first = { codecpar: { codecType: AVMEDIA_TYPE_VIDEO }, disposition: 0 };
  const second = { ...first, disposition: AV_DISPOSITION_DEFAULT };
  assertEquals(movingVideoStream([]), undefined);
  assertEquals(movingVideoStream([audio, cover]), undefined);
  assert(movingVideoStream([cover, audio, first, second]) === first);
  assert(movingVideoStream([second, cover, first]) === second);
});

Deno.test('probe distinguishes real attached pictures from moving video and preserves artwork', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-attached-picture-' });
  const media = createMedia();
  try {
    for (const kind of ['mp3', 'flac', 'audio', 'video', 'cover'] as const) {
      const suffix = kind === 'mp3' || kind === 'flac' ? kind : 'mp4';
      const path = `${dir}/${kind}.${suffix}`;
      const picture = await attachedPictureFixture(path, kind);
      const probe = await media.probe(path);
      assertEquals(probe.hasAudio, kind !== 'cover');
      assertEquals(probe.hasVideo, kind === 'video');
      if (kind === 'video') {
        assertEquals([probe.videoWidth, probe.videoHeight], [160, 120]);
        assertEquals(probe.audioStreams?.length, 1);
      } else {
        assertEquals(probe.videoWidth, undefined);
        assertEquals(probe.videoHeight, undefined);
        assertEquals(probe.audioStreams, undefined);
        assertEquals(probe.subtitleStreams, undefined);
      }
      if (kind !== 'cover') {
        assertEquals((await parseFile(path)).common.picture?.[0].data, picture);
      }
      assert((await imagePixels(picture, 2, 2)).length === 16);
    }
  } finally {
    await media.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('native image pixels pack odd-width rows and own straight RGBA after disposal', async () => {
  const expected = new Uint8Array([
    255,
    0,
    0,
    255,
    0,
    255,
    0,
    128,
    0,
    0,
    255,
    0,
    19,
    37,
    71,
    64,
    127,
    89,
    53,
    200,
    251,
    241,
    231,
    255,
  ]);
  const bytes = pixelPng(3, 2, expected);
  const pixels = await imagePixels(bytes, 3, 2);
  assertEquals(pixels, expected);
  for (let n = 0; n < 8; n++) {
    const next = await imagePixels(
      pixelPng(3, 2, new Uint8Array(24).fill(n)),
      3,
      2,
    );
    next.fill(99);
  }
  assertEquals(pixels, expected);
  pixels.fill(0);
  assertEquals(await imagePixels(bytes, 3, 2), expected);
});

Deno.test('native image pixels sample the first animation frame', async () => {
  assertEquals(
    await imagePixels(twoFrameGif(), 2, 1),
    new Uint8Array([
      255,
      0,
      0,
      255,
      0,
      0,
      255,
      255,
    ]),
  );
});

async function setup() {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-media-' });
  const store = await openStore(dir);
  const db = store;
  const cfg = {
    listen: undefined,
    dataDir: dir,
    user: 'admin',
    password: 'test',
    secret: 's3cret',
    version: '0.0.0-test',
  };
  await seedFirstUser(store, cfg);
  const libraries = createLibraries(store);
  await libraries.add('Music', await Deno.realPath('tests/fixtures/library'));
  const scan = createScan(store);
  await scan.run();
  const library = createLibrary(store);
  const podcastProgress = createPodcastProgress(store, createNotify());
  const bag = {
    state: createState(store),
    cfg,
    libraries,
    scan,
    user: createUserService(store, cfg),
    library,
    annotation: createAnnotation(store),
    listens: createListens(store),
    bookmarks: createBookmarks(store),
    podcastProgress,
    playlists: createPlaylists(store),
    stream: createStream(
      createMedia(),
      undefined,
      undefined,
      createFileSource(library),
    ),
    zip: createZip(),
  };
  const core = await pathfinder({ roots: ['core/'], app: { store, cfg } });
  const app = facade(core, await loadLayers({ app: bag }));
  const songIds = (await rawSql(db).all(
    "SELECT id, title FROM files WHERE title = 'First Song'",
  )) as { id: string; title: string }[];
  return {
    db,
    app,
    scan,
    songIds,
    close: async () => {
      await podcastProgress.close();
      await db.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

type Envelope = Record<string, unknown> & { status: string };

async function get(
  app: (req: Request) => Promise<Response>,
  op: string,
  extra = '',
): Promise<Envelope> {
  const res = await app(
    new Request(`http://x/rest/${op}?${AUTH}&f=json${extra}`),
  );
  assertEquals(res.status, 200);
  const body = await res.json();
  return (body as Record<string, Envelope>)['subsonic-response'];
}

Deno.test('getScanStatus reports the boot scan; startScan rescans', async () => {
  const { app, scan, close } = await setup();
  try {
    const before = await get(app, 'getScanStatus');
    const beforeStatus = before.scanStatus as Record<string, unknown>;
    assertEquals(beforeStatus.scanning, false);
    assertEquals(beforeStatus.count, 4);
    assertEquals(beforeStatus.folderCount, 1);
    assertEquals(typeof beforeStatus.lastScan, 'string');

    const kicked = await get(app, 'startScan');
    assertEquals((kicked.scanStatus as { scanning: boolean }).scanning, true);
    for (let i = 0; i < 200; i++) {
      if (!(await scan.status()).scanning) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const after = await get(app, 'getScanStatus');
    const afterStatus = after.scanStatus as Record<string, unknown>;
    assertEquals(afterStatus.scanning, false);
    assertEquals(afterStatus.count, 4);
  } finally {
    await close();
  }
});

Deno.test('download serves the original bytes as an attachment', async () => {
  const { app, songIds, close } = await setup();
  try {
    const song = songIds[0];
    const res = await app(
      new Request(`http://x/rest/download?${AUTH}&id=${song.id}`),
    );
    assertEquals(res.status, 200);
    const disposition = res.headers.get('content-disposition') ?? '';
    assert(disposition.startsWith('attachment; filename="'));
    assert(disposition.endsWith('.mp3"'));
    const original = await Deno.readFile(
      `tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3`,
    );
    assertEquals(new Uint8Array(await res.arrayBuffer()), original);

    const bogus = await get(app, 'download', '&id=no-such-song');
    assertEquals((bogus.error as { code: number }).code, 70);
  } finally {
    await close();
  }
});

Deno.test('download zips albums, artists, and playlists', async () => {
  const { app, db, songIds, close } = await setup();
  try {
    const unzip = async (res: Response) => {
      const blob = await res.blob();
      const reader = new ZipReader(new BlobReader(blob));
      const entries = await reader.getEntries();
      const out: { name: string; bytes: Uint8Array }[] = [];
      for (const entry of entries) {
        if (entry.directory) continue;
        out.push({
          name: entry.filename,
          bytes: await entry.getData(new Uint8ArrayWriter()),
        });
      }
      await reader.close();
      return out;
    };

    const albumId = (await rawSql(db).all(
      "SELECT id FROM albums WHERE name = 'Fixture Album'",
    )) as { id: string }[];
    const albumRes = await app(
      new Request(`http://x/rest/download?${AUTH}&id=${albumId[0].id}`),
    );
    assertEquals(albumRes.status, 200);
    assertEquals(albumRes.headers.get('content-type'), 'application/zip');
    assertEquals(
      albumRes.headers.get('content-disposition'),
      'attachment; filename="Fixture Album.zip"',
    );
    const albumEntries = await unzip(albumRes);
    assertEquals(
      albumEntries.map((e) => e.name),
      [
        'Fixture Artist/Fixture Album/01 - First Song.mp3',
        'Fixture Artist/Fixture Album/02 - Second Song.mp3',
        'Fixture Artist/Fixture Album/03 - Clip.mp4',
      ],
    );
    const original = await Deno.readFile(
      `tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3`,
    );
    assertEquals(albumEntries[0].bytes, original);

    const artistId = (await rawSql(db).all(
      "SELECT id FROM artists WHERE name = 'Various Artists'",
    )) as { id: string }[];
    const artistRes = await app(
      new Request(`http://x/rest/download?${AUTH}&id=${artistId[0].id}`),
    );
    const artistEntries = await unzip(artistRes);
    assertEquals(
      artistEntries.map((e) => e.name),
      ['Various Artists/Fixture OST/01 - Probe Performer - Theme.mp3'],
    );

    const created = await get(
      app,
      'createPlaylist',
      `&name=dl&songId=${songIds[0].id}`,
    );
    const playlistId = (created.playlist as { id: string }).id;
    const playlistRes = await app(
      new Request(`http://x/rest/download?${AUTH}&id=${playlistId}`),
    );
    assertEquals(
      playlistRes.headers.get('content-disposition'),
      'attachment; filename="dl.zip"',
    );
    const playlistEntries = await unzip(playlistRes);
    assertEquals(playlistEntries.length, 1);
    assertEquals(
      playlistEntries[0].name,
      'Fixture Artist/Fixture Album/01 - First Song.mp3',
    );
  } finally {
    await close();
  }
});

Deno.test('getLyrics returns embedded lyrics, empty value when none', async () => {
  const { app, close } = await setup();
  try {
    const body = await get(
      app,
      'getLyrics',
      '&artist=Probe%20Performer&title=Theme',
    );
    assertEquals(body.lyrics, {
      artist: 'Probe Performer',
      title: 'Theme',
      value: 'Line one of the theme\nLine two of the theme',
    });

    const noTag = await get(app, 'getLyrics', '&title=First%20Song');
    assertEquals(noTag.lyrics, { value: '' });
    const noSong = await get(app, 'getLyrics', '&title=No%20Such%20Song');
    assertEquals(noSong.lyrics, { value: '' });

    const res = await app(
      new Request(
        `http://x/rest/getLyrics?${AUTH}&artist=Probe%20Performer&title=Theme`,
      ),
    );
    const xml = await res.text();
    assert(
      xml.includes(
        '<lyrics artist="Probe Performer" title="Theme">Line one of the theme',
      ),
      `lyrics is mixed content in XML, got: ${xml}`,
    );
  } finally {
    await close();
  }
});

Deno.test('bookmarks: create, list, update, delete', async () => {
  const { app, songIds, close } = await setup();
  try {
    const song = songIds[0];
    await get(
      app,
      'createBookmark',
      `&id=${song.id}&position=42000&comment=good%20part`,
    );
    const listed = await get(app, 'getBookmarks');
    const first = (listed.bookmarks as {
      bookmark: Record<string, unknown>[];
    }).bookmark;
    assertEquals(first.length, 1);
    assertEquals(first[0].position, 42000);
    assertEquals(first[0].comment, 'good part');
    assertEquals(first[0].username, 'admin');
    assertEquals((first[0].entry as { title: string }).title, song.title);
    assertEquals(typeof first[0].created, 'string');

    // Upsert: same track moves position, keeps one row.
    await get(app, 'createBookmark', `&id=${song.id}&position=99000`);
    const updated = await get(app, 'getBookmarks');
    const rows = (updated.bookmarks as { bookmark: Record<string, unknown>[] })
      .bookmark;
    assertEquals(rows.length, 1);
    assertEquals(rows[0].position, 99000);
    assertEquals(rows[0].created, first[0].created);

    await get(app, 'deleteBookmark', `&id=${song.id}`);
    const empty = await get(app, 'getBookmarks');
    assertEquals(
      (empty.bookmarks as { bookmark: unknown[] }).bookmark.length,
      0,
    );
    // Idempotent delete of an unknown id is ok, not an error.
    const again = await get(app, 'deleteBookmark', '&id=no-such-track');
    assertEquals(again.status, 'ok');
  } finally {
    await close();
  }
});
