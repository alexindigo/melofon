import { assert, assertEquals, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import { parseFile } from 'music-metadata';
import { Demuxer, Dictionary, Muxer } from 'node-av';
import { pathfinder } from '@pathfinder/pathfinder';
import { openStore } from '../src/store/index.ts';
import { seedFirstUser } from '../src/users.ts';
import { createUserService } from '../src/user.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import {
  createLyrics,
  embeddedLyrics,
  lyricsCollectionHash,
  type LyricsEntry,
  lyricsHash,
  lyricsSidecarPath,
  lyricsSidecars,
  type LyricsSource,
  sameLyricsVariants,
  serializeLyrics,
} from '../src/lyrics.ts';
import { createState } from '../src/state.ts';
import { scanLibrary } from '../src/scan.ts';
import { facade } from '../src/facade.ts';
import { loadLayers } from '../src/layers.ts';
import { lyricMp3 } from './helpers/lyrics.ts';
import { createMedia } from '../src/media.ts';
import { writeTags } from '../src/tags.ts';
import { createUnify } from '../src/unify.ts';
import { createDecisions } from '../src/decisions.ts';
import { createLookupRunner } from '../src/lookups/runner.ts';
import { appLogger, installLogger } from '../src/logging.ts';
import { rawSql } from '../src/store/testing.ts';
import { eventually } from './helpers/lookup.ts';
import { captureLogs } from './helpers/logging.ts';
import { vorbisVendor } from './helpers/vorbis-vendor.ts';
import { lookupLyrics, lyricsLookupPlugin } from './helpers/lyrics-lookup.ts';
import { apiFixture } from './helpers/api.ts';

type WireLyrics = {
  lang: string;
  synced: boolean;
  offset?: number;
  kind?: string;
  line: { start?: number; value: string }[];
  cueLine?: {
    index: number;
    value: string;
    start?: number;
    agentId?: string;
    cue: {
      start: number;
      end?: number;
      value: string;
      byteStart: number;
      byteEnd: number;
    }[];
  }[];
  agents?: { id: string; role: string }[];
};

async function setup(prepare: (root: string) => Promise<unknown>) {
  const dir = await Deno.makeTempDir({ prefix: 'lyrics-h6-' });
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  const store = await openStore(`${dir}/data`);
  const state = createState(store);
  const cfg = {
    listen: undefined,
    dataDir: `${dir}/data`,
    user: 'admin',
    password: 'test',
    secret: 'secret',
  };
  await seedFirstUser(store, cfg);
  const libraries = createLibraries(store);
  await libraries.add('Music', root);
  await prepare(root);
  const lyricsService = createLyrics(store, state);
  await scanLibrary(store, undefined, undefined, lyricsService);
  const library = createLibrary(store, lyricsService);
  const core = await pathfinder({
    roots: ['core/'],
    app: { store, cfg, state },
  });
  const app = facade(
    core,
    await loadLayers({
      app: {
        cfg,
        state,
        library,
        libraries,
        user: createUserService(store, cfg),
      },
    }),
  );
  const request = (
    op: string,
    params: Record<string, string> = {},
    xml = false,
    method = 'GET',
  ) => {
    const query = new URLSearchParams({
      u: 'admin',
      p: 'test',
      v: '1.16.1',
      c: 'h6',
      ...(!xml ? { f: 'json' } : {}),
      ...(method === 'POST' ? {} : params),
    });
    return app(
      new Request(`http://x/rest/${op}?${query}`, {
        method,
        ...(method === 'POST' ? { body: new URLSearchParams(params) } : {}),
      }),
    );
  };
  const get = async (op: string, params: Record<string, string> = {}) =>
    (await (await request(op, params)).json())['subsonic-response'];
  const songs = () => store.catalog.listSongs({ offset: 0, size: 100 });
  const lyrics = async (
    id: string,
    enhanced?: string,
  ): Promise<WireLyrics[]> => {
    const reply = await get('getLyricsBySongId', {
      id,
      ...(enhanced ? { enhanced } : {}),
    });
    assertEquals(reply.status, 'ok', JSON.stringify(reply));
    return reply.lyricsList.structuredLyrics;
  };
  return {
    dir,
    root,
    store,
    state,
    library,
    request,
    get,
    songs,
    lyrics,
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('H6 embedded default returns every native USLT language in JSON and XML', async () => {
  const s = await setup((root) =>
    lyricMp3(`${root}/song.mp3`, [{ lang: 'eng', text: 'First\nSecond' }, {
      lang: 'rus',
      text: 'Привет 🌍',
    }])
  );
  try {
    const [song] = await s.songs();
    const lyrics = await s.lyrics(song.id);
    assertEquals(
      lyrics.map((entry) => [entry.lang, entry.synced, entry.line]),
      [
        ['eng', false, [{ value: 'First' }, { value: 'Second' }]],
        ['rus', false, [{ value: 'Привет 🌍' }]],
      ],
    );
    assert(
      lyrics.every((entry) =>
        !('kind' in entry) && !('cueLine' in entry) && !('agents' in entry)
      ),
    );
    const xml =
      await (await s.request('getLyricsBySongId', { id: song.id }, true))
        .text();
    assert(xml.includes('lang="eng"') && xml.includes('lang="rus"'));
    assert(xml.includes('<line>Привет 🌍</line>'));
    assert(!xml.includes('start=') && !xml.includes('kind='));
  } finally {
    await s.close();
  }
});

Deno.test('H6 sidecar order, case-sensitive stem, BOMs, plain text and empty lyrics', async () => {
  const s = await setup(async (root) => {
    await lyricMp3(`${root}/Song.mp3`);
    await Deno.writeTextFile(`${root}/song.elrc`, '[00:00.00]wrong stem');
    await Deno.writeTextFile(`${root}/Song.TXT`, '\ufeffPlain\r\n\r\nLast');
  });
  try {
    const [song] = await s.songs();
    assertEquals((await s.lyrics(song.id))[0].line, [{ value: 'Plain' }, {
      value: '',
    }, { value: 'Last' }]);
    const utf16 = new Uint8Array([
      255,
      254,
      ...Array.from('[00:01.25]UTF16', (c) => [c.charCodeAt(0), 0]).flat(),
    ]);
    await Deno.writeFile(`${s.root}/Song.LRC`, utf16);
    assertEquals((await s.lyrics(song.id))[0].line, [{
      start: 1250,
      value: 'UTF16',
    }]);
    await Deno.writeTextFile(`${s.root}/Song.ELRC`, '[00:02.00]ELRC');
    assertEquals((await s.lyrics(song.id))[0].line, [{
      start: 2000,
      value: 'ELRC',
    }]);
    assertEquals(await s.lyrics('missing'), []);
    assertEquals((await s.get('getLyricsBySongId')).error.code, 10);
  } finally {
    await s.close();
  }
});

Deno.test('H6 enhanced LRC offsets, repeated timestamps and final UTF8 cue positions; v1 gating', async () => {
  const s = await setup(async (root) => {
    await lyricMp3(`${root}/song.mp3`);
    await Deno.writeTextFile(
      `${root}/song.elrc`,
      '[offset:-75]\n[00:01.00][00:03.00]<00:01.00>Привет <00:01.50>🌍<00:02.00>\n[00:04.00]\n[00:05.00]<00:05.00>Start <00:05.50>only',
    );
  });
  try {
    const [song] = await s.songs();
    const [plain] = await s.lyrics(song.id);
    assertEquals(plain.offset, -75);
    assertEquals(plain.line.map((line) => line.start), [
      1000,
      3000,
      4000,
      5000,
    ]);
    assertEquals(plain.line[2].value, '');
    assert(!('kind' in plain) && !('cueLine' in plain));
    assertEquals(await s.lyrics(song.id, 'false'), [plain]);
    const [enhanced] = await s.lyrics(song.id, 'true');
    assertEquals(enhanced.line, plain.line);
    assertEquals(enhanced.kind, 'main');
    assertEquals(enhanced.agents?.filter((a) => a.role === 'main').length, 1);
    assertEquals(enhanced.cueLine?.[0].cue, [
      { start: 1000, end: 1500, value: 'Привет ', byteStart: 0, byteEnd: 12 },
      { start: 1500, end: 2000, value: '🌍', byteStart: 13, byteEnd: 16 },
    ]);
    assertEquals(enhanced.cueLine?.[1].cue.map((cue) => cue.start), [
      3000,
      3500,
    ]);
    for (const line of enhanced.cueLine ?? []) {
      assert(enhanced.agents?.some((agent) => agent.id === line.agentId));
      const bytes = new TextEncoder().encode(line.value);
      for (const cue of line.cue) {
        assertEquals(
          new TextDecoder().decode(bytes.slice(cue.byteStart, cue.byteEnd + 1)),
          cue.value,
        );
      }
    }
    assert(enhanced.cueLine?.at(-1)?.cue.every((cue) => !('end' in cue)));
    const xml = await (await s.request('getLyricsBySongId', {
      id: song.id,
      enhanced: 'true',
    }, true)).text();
    assert(xml.includes('value="Привет 🌍"'));
    assert(xml.includes('<agent id="main" role="main"/>'));
    assert(
      /<cue\b[^>]*byteStart="13"[^>]*byteEnd="16"[^>]*>🌍<\/cue>/.test(xml),
      xml,
    );
  } finally {
    await s.close();
  }
});

for (const format of [1, 2]) {
  Deno.test(`H6 SYLT timestamp format ${format} ${format === 1 ? 'never invents milliseconds' : 'returns native sync and word cues'}`, async () => {
    const s = await setup((root) =>
      lyricMp3(`${root}/song.mp3`, [{
        lang: 'rus',
        format,
        sylt: [{ text: '\nПривет ', timestamp: 1000 }, {
          text: '🌍',
          timestamp: 1500,
        }, { text: '\nSecond', timestamp: 2000 }],
      }])
    );
    try {
      const [song] = await s.songs();
      const [entry] = await s.lyrics(song.id, 'true');
      assertEquals(entry.lang, 'rus');
      assertEquals(entry.synced, format === 2);
      if (format === 1) {
        assertEquals(entry.line, [{ value: 'Привет 🌍' }, { value: 'Second' }]);
        assert(entry.line.every((line) => !('start' in line)));
        assert(!('cueLine' in entry) && !('agents' in entry));
      } else {
        assertEquals(entry.line, [{ start: 1000, value: 'Привет 🌍' }, {
          start: 2000,
          value: 'Second',
        }]);
        assertEquals(entry.cueLine?.[0].cue.map((cue) => cue.start), [
          1000,
          1500,
        ]);
      }
    } finally {
      await s.close();
    }
  });
}

Deno.test('H6 corrupt and oversized structured sources fall through; maxBytes changes live', async () => {
  const s = await setup(async (root) => {
    await lyricMp3(`${root}/song.mp3`, [{ text: 'x'.repeat(1048600) }]);
    await Deno.writeTextFile(`${root}/song.elrc`, '[00:broken]bad');
    await Deno.writeTextFile(
      `${root}/song.lrc`,
      '[00:01.00]' + 'x'.repeat(1048576),
    );
    await Deno.writeTextFile(`${root}/song.txt`, 'fallback');
  });
  try {
    const [song] = await s.songs();
    assertEquals((await s.lyrics(song.id))[0].line, [{ value: 'fallback' }]);
    await s.state.set('lyrics.maxBytes', '4');
    assertEquals(await s.lyrics(song.id), []);
    await s.state.set('lyrics.maxBytes', '1048576');
    await Deno.writeFile(
      `${s.root}/song.elrc`,
      new Uint8Array([0xff, 0xfe, 1]),
    );
    assertEquals((await s.lyrics(song.id))[0].line, [{ value: 'fallback' }]);
  } finally {
    await s.close();
  }
});

Deno.test('H6 legacy exact literal title, album artist, duplicates with lyrics first and requested echoes', async () => {
  const s = await setup(async (root) => {
    await lyricMp3(`${root}/a.mp3`, [{ text: 'older match' }], {
      TIT2: '100%_Song',
    });
    await lyricMp3(`${root}/b.mp3`, [], { TIT2: '100%_Song' });
    await lyricMp3(`${root}/c.mp3`, [{ text: 'must not match wildcard' }], {
      TIT2: '100xxSong',
    });
    const date = new Date('2020-01-01');
    await Deno.utime(`${root}/a.mp3`, date, date);
  });
  try {
    const response = await s.get('getLyrics', {
      artist: 'album artist',
      title: '100%_song',
    });
    assertEquals(response.lyrics, {
      artist: 'album artist',
      title: '100%_song',
      value: 'older match',
    });
    assertEquals(
      (await s.get('getLyrics', { artist: 'wrong', title: '100%_Song' }))
        .lyrics,
      { value: '' },
    );
  } finally {
    await s.close();
  }
});

Deno.test('H6 embedded stays displayed through conflicts; reject is remembered on rescan', async () => {
  const s = await setup(async (root) => {
    await lyricMp3(`${root}/song.mp3`, [{ text: 'embedded' }]);
    await Deno.writeTextFile(`${root}/song.txt`, 'different sidecar');
  });
  try {
    const [song] = await s.songs();
    const local = (await s.store.candidates.candidatesFor('song', song.id))
      .filter((c) => String(c.kind) === 'lyrics');
    assertEquals(local.length, 2);
    assert(
      local.every((candidate) =>
        candidate.source === 'local' && candidate.origin
      ),
    );
    assertEquals((await s.lyrics(song.id))[0].line, [{ value: 'embedded' }]);
    await createDecisions(s.store).reject(local[0].id);
    await scanLibrary(s.store);
    const after = await s.store.candidates.candidatesFor('song', song.id);
    assertEquals(after.length, 2);
    assertEquals(after.find((c) => c.id === local[0].id)?.state, 'rejected');
    await Deno.writeTextFile(`${s.root}/song.txt`, 'embedded');
    await scanLibrary(s.store);
    assertEquals(
      (await s.store.candidates.candidatesFor('song', song.id)).filter((c) =>
        c.state === 'open'
      ),
      [],
    );
  } finally {
    await s.close();
  }
});

Deno.test('H6 an early sidecar cue is never offered for apply and valid local lyrics still publish', async () => {
  const malformed = '[00:01.000]<00:00.999>Unapplicable sidecar';
  const s = await setup(async (root) => {
    await writableFixture(root, 'mp3', false);
    await Deno.writeTextFile(`${root}/song.ELRC`, malformed);
  });
  try {
    const [song] = await s.songs();
    const choices = await s.store.candidates.candidatesFor('song', song.id);
    assertEquals(
      choices.some((choice) => choice.origin === 'song.ELRC'),
      false,
    );
    const valid = choices.find((choice) => choice.origin === 'song.TXT');
    assert(valid);
    await createDecisions(s.store).accept(valid.id);
    const job = await s.store.lookups.claimNext('core.unify');
    assert(job);
    await createUnify(s.store)(job, new AbortController().signal);
    assertEquals((await s.store.candidates.byId(valid.id))?.state, 'accepted');
    assertEquals((await s.lyrics(song.id))[0].line, [
      { value: 'Chosen plain' },
      { value: '' },
      { value: 'Last' },
    ]);
    assertEquals(
      await Deno.readTextFile(`${s.root}/song.txt`),
      'Chosen plain\n\nLast',
    );
  } finally {
    await s.close();
  }
});

Deno.test('H6 legacy ranks newest lyrics first and enforces its live owner-declared candidate cap', async () => {
  const s = await setup(async (root) => {
    for (let i = 0; i < 12; i++) {
      const path = `${root}/${i}.mp3`;
      await lyricMp3(path, [{ text: `rank-${i}` }]);
      const date = new Date(Date.UTC(2020, 0, i + 1));
      await Deno.utime(path, date, date);
    }
  });
  try {
    const query = { title: 'Song' };
    assertEquals((await s.get('getLyrics', query)).lyrics.value, 'rank-11');
    // The scan's lyrics fact ranks candidates, while reads see current files.
    await lyricMp3(`${s.root}/11.mp3`);
    await s.state.set('lyrics.legacyCandidates', '1');
    assertEquals((await s.get('getLyrics', query)).lyrics, { value: '' });
    await s.state.set('lyrics.legacyCandidates', '2');
    assertEquals((await s.get('getLyrics', query)).lyrics.value, 'rank-10');
    await s.state.set('lyrics.legacyCandidates', '10');
    for (let i = 2; i < 11; i++) await lyricMp3(`${s.root}/${i}.mp3`);
    // The eleventh/twelfth matching song must not escape the ten-song cap.
    assertEquals((await s.get('getLyrics', query)).lyrics, { value: '' });
    await assertRejects(() => s.state.set('lyrics.legacyCandidates', '11'));
  } finally {
    await s.close();
  }
});

Deno.test('H6 advertises songLyrics versions 1 and 2', async () => {
  const s = await setup((root) => lyricMp3(`${root}/song.mp3`));
  try {
    assertEquals(
      (await s.get('getOpenSubsonicExtensions')).openSubsonicExtensions.find((
        e: { name: string },
      ) => e.name === 'songLyrics'),
      { name: 'songLyrics', versions: [1, 2] },
    );
  } finally {
    await s.close();
  }
});

/** Fresh services and real HTTP listeners over the closed, persisted store. */
async function reopenedLyricsHttp(storeDir: string) {
  return await apiFixture({
    storeDir,
    allLayers: true,
    services: async ({ store, state, cfg }) => {
      // Reuse setup's encryption key; reopening must not reseed credentials.
      cfg.secret = 'secret';
      cfg.password = 'test';
      const lyrics = createLyrics(store, state);
      await scanLibrary(store, undefined, undefined, lyrics);
      return {
        library: createLibrary(store, lyrics),
        libraries: createLibraries(store),
        user: createUserService(store, cfg),
      };
    },
  });
}

function richSelection(): LyricsEntry[] {
  return [1000, 4000].map((start, index) => ({
    language: 'en-US',
    synced: true,
    kind: index === 0 ? 'translation' : 'pronunciation',
    agents: [
      { id: 'lead', role: 'main', name: 'Lead' },
      { id: 'backing', role: 'bg', name: 'Backing' },
    ],
    offset: -75,
    artist: 'Original Artist',
    title: 'Original Title',
    lines: [{
      text: 'Same words',
      start,
      end: start + 2000,
      vocals: [{
        agentId: 'lead',
        text: 'Same',
        start,
        end: start + 900,
        cues: [{
          start,
          end: start + 800,
          text: 'Same',
          byteStart: 0,
          byteEnd: 3,
        }],
      }, {
        agentId: 'backing',
        text: 'words',
        start: start + 1000,
        end: start + 1900,
        cues: [{
          start: start + 1100,
          end: start + 1800,
          text: 'words',
          byteStart: 0,
          byteEnd: 4,
        }],
      }],
    }],
  }));
}

async function assertRichHttp(
  http: Awaited<ReturnType<typeof reopenedLyricsHttp>>,
  songId: string,
  count = 2,
) {
  const { credential } = await http.login('bearer', 'admin', 'test');
  const response = await http.get(`/api/v1/songs/${songId}/lyrics`, credential);
  assertEquals(response.status, 200);
  const native = (await response.json()).lyrics;
  // Explicit fixture expectations, independent of either production projector.
  const expected = [1000, 4000].slice(0, count).map((start, index) => ({
    language: 'en-US',
    isSynced: true,
    offsetMs: -75,
    artist: 'Original Artist',
    title: 'Original Title',
    kind: index === 0 ? 'translation' : 'pronunciation',
    agents: [
      { id: 'lead', role: 'main', name: 'Lead' },
      { id: 'backing', role: 'bg', name: 'Backing' },
    ],
    lines: [{
      text: 'Same words',
      startMs: start,
      endMs: start + 2000,
      cues: null,
      vocals: [{
        agentId: 'lead',
        text: 'Same',
        startMs: start,
        endMs: start + 900,
        cues: [{
          startMs: start,
          endMs: start + 800,
          text: 'Same',
          byteStart: 0,
          byteEnd: 3,
        }],
      }, {
        agentId: 'backing',
        text: 'words',
        startMs: start + 1000,
        endMs: start + 1900,
        cues: [{
          startMs: start + 1100,
          endMs: start + 1800,
          text: 'words',
          byteStart: 0,
          byteEnd: 4,
        }],
      }],
    }],
  }));
  assertEquals(
    native.toSorted((a: { kind: string }, b: { kind: string }) =>
      a.kind.localeCompare(b.kind)
    ),
    expected.toSorted((a, b) => a.kind.localeCompare(b.kind)),
  );
  const query = new URLSearchParams({
    u: 'admin',
    p: 'test',
    v: '1.16.1',
    c: 'r14',
    f: 'json',
    id: songId,
    enhanced: 'true',
  });
  const subsonic = await http.get(`/rest/getLyricsBySongId?${query}`);
  assertEquals(subsonic.status, 200);
  const body = (await subsonic.json())['subsonic-response'];
  assertEquals(body.status, 'ok');
  const projected = [1000, 4000].slice(0, count).map((start, index) => ({
    lang: 'en-US',
    synced: true,
    offset: -75,
    displayArtist: 'Original Artist',
    displayTitle: 'Original Title',
    kind: index === 0 ? 'translation' : 'pronunciation',
    agents: expected[index].agents,
    line: [{ start, end: start + 2000, value: 'Same words' }],
    cueLine: [{
      index: 0,
      agentId: 'lead',
      start,
      end: start + 900,
      value: 'Same',
      cue: [{
        start,
        end: start + 800,
        value: 'Same',
        byteStart: 0,
        byteEnd: 3,
      }],
    }, {
      index: 0,
      agentId: 'backing',
      start: start + 1000,
      end: start + 1900,
      value: 'words',
      cue: [{
        start: start + 1100,
        end: start + 1800,
        value: 'words',
        byteStart: 0,
        byteEnd: 4,
      }],
    }],
  }));
  assertEquals(
    body.lyricsList.structuredLyrics.toSorted(
      (a: { kind: string }, b: { kind: string }) =>
        a.kind.localeCompare(b.kind),
    ),
    projected.toSorted((a, b) => a.kind.localeCompare(b.kind)),
  );
  assert(http.peers.every((peer) => peer !== '127.0.0.1' && peer !== '::1'));
}

for (const format of ['mp3', 'flac', 'm4a']) {
  for (
    const selection of [
      'omitted',
      'explicit-full',
      'duplicate-omitted',
      'duplicate-full',
      'duplicate-subset',
      'duplicate-single',
    ] as const
  ) {
    Deno.test(`R14 ${selection} rich collection survives ${format} native tags and reopened HTTP consumers`, async () => {
      const s = await setup((root) => writableFixture(root, format, true));
      let runner: Awaited<ReturnType<typeof createLookupRunner>> | undefined;
      const rename = Deno.rename;
      const publications = new Map<string, number>();
      try {
        const [song] = await s.songs();
        const beforeFingerprint = await createMedia().fingerprint(song.path);
        assert(beforeFingerprint.fingerprint);
        const beforeTags = await otherTags(song.path);
        const originals = Object.values((await parseFile(song.path)).native)
          .flat()
          .filter((tag) => /^(USLT|ULT|SYLT|LYRICS|©lyr)$/i.test(tag.id));
        assert(originals.length > 0);
        const oldSides = await Promise.all(
          (await lyricsSidecars(song.path)).map(async (origin) => ({
            origin,
            bytes: Buffer.from(await Deno.readFile(origin)).toString('base64'),
          })),
        );
        const entries = richSelection().slice(
          0,
          selection === 'duplicate-single' ? 1 : 2,
        );
        const duplicates = selection.startsWith('duplicate-');
        const proposed = duplicates
          ? [entries[0], structuredClone(entries[0]), ...entries.slice(1)]
          : entries;
        if (selection === 'duplicate-subset') {
          proposed.push({
            language: 'fra',
            synced: false,
            lines: [{ text: 'Unselected alternative' }],
          });
        }
        const builtin = `${s.dir}/rich-plugins`;
        await lyricsLookupPlugin(builtin, 'lyrics-fixture', [], proposed);
        await s.state.set('lookups.maxAttempts', '1');
        runner = await createLookupRunner({
          store: s.store,
          state: s.state,
          dataDir: `${s.dir}/data`,
          builtin,
        });
        await runner.request({ type: 'song', id: song.id }, 'all');
        await eventually(async () =>
          (await s.store.lookups.stats('lyrics-fixture')).done === 1
        );
        const proposal =
          (await s.store.candidates.candidatesFor('song', song.id))
            .find((candidate) => candidate.source === 'lyrics-fixture')!;
        assert(proposal);
        assertEquals(proposal.imageHash, await lyricsCollectionHash(proposed));
        if (duplicates) {
          await assertRejects(() =>
            createDecisions(s.store).accept(proposal.id, {
              lyricsEntries: [0, 0],
            })
          );
          assertEquals((await s.store.lookups.stats('core.unify')).waiting, 0);
          assertEquals(await s.store.candidates.byId(proposal.id), proposal);
          // Serial fixture-scoped seam observes actual publication, not just final filenames.
          Deno.rename = async (from, to) => {
            const destination = String(to);
            if (
              String(from).startsWith(`${s.root}/.unify-`) &&
              (destination.startsWith(`${s.root}/song.lyrics-`) ||
                destination === `${s.root}/song.lrc`)
            ) {
              publications.set(
                destination,
                (publications.get(destination) ?? 0) + 1,
              );
            }
            await rename(from, to);
          };
        }
        if (
          selection === 'omitted' || selection === 'duplicate-omitted' ||
          selection === 'duplicate-single'
        ) {
          await createDecisions(s.store).accept(proposal.id);
        } else {await createDecisions(s.store).accept(proposal.id, {
            lyricsEntries: duplicates ? [2, 1, 0] : [1, 0],
          });}
        await eventually(async () => {
          const stats = await s.store.lookups.stats('core.unify');
          return stats.done === 1 || stats.failed === 1;
        });
        assertEquals(
          await rawSql(s.store).all(
            "SELECT state, last_error FROM lookup_jobs WHERE plugin='core.unify'",
          ),
          [{ state: 'done', last_error: null }],
        );
        assert(
          sameLyricsVariants(
            embeddedLyrics(await parseFile(song.path)).map((source) =>
              source.entry
            ),
            entries,
          ),
        );
        assertEquals(
          await createMedia().fingerprint(song.path),
          beforeFingerprint,
        );
        assertEquals(await otherTags(song.path), beforeTags);
        const lyrics = createLyrics(s.store);
        assert(
          sameLyricsVariants(
            lyrics.shown(await lyrics.sources(song.path, [])),
            entries,
          ),
        );
        const sides = await lyricsSidecars(song.path);
        assertEquals(sides.length, entries.length);
        if (duplicates) {
          assertEquals([...publications.keys()].sort(), [...sides].sort());
          assertEquals([...publications.values()], entries.map(() => 1));
          if (entries.length === 1) assertEquals(sides, [`${s.root}/song.lrc`]);
          else {assert(sides.every((path) =>
              /\.lyrics-[a-f0-9]{64}\.lrc$/.test(path)
            ));}
        }
        const candidates = await s.store.candidates.candidatesFor(
          'song',
          song.id,
        );
        const selections = candidates.filter((candidate) =>
          candidate.details.selectedFrom === proposal.id
        );
        assertEquals(selections.length, duplicates ? 1 : 0);
        const acceptedId = duplicates ? selections[0].id : proposal.id;
        if (duplicates) {
          assertEquals(selections[0].details, {
            selectedFrom: proposal.id,
            lyrics: { origin: proposal.origin, entries },
          });
          assertEquals(
            selections[0].imageHash,
            await lyricsCollectionHash(entries),
          );
          assertEquals(await s.store.candidates.byId(proposal.id), proposal);
          assertEquals(
            await rawSql(s.store).all(
              "SELECT facts_hash FROM lookup_jobs WHERE plugin='core.unify'",
            ),
            [{ facts_hash: acceptedId }],
          );
        }
        const backups = candidates.flatMap((candidate) =>
          Array.isArray(candidate.details.backups)
            ? candidate.details.backups
            : []
        );
        for (const original of originals) {
          assert(
            backups.some((backup) =>
              JSON.stringify(backup.native) === JSON.stringify(original)
            ),
          );
        }
        for (const old of oldSides) {
          assert(
            backups.some((backup) =>
              backup.origin === old.origin && backup.bytes === old.bytes
            ),
          );
        }
        const accepted = await s.store.candidates.byId(acceptedId);
        assertEquals(accepted?.state, 'accepted');
        if (!duplicates) assertEquals(accepted?.details, proposal.details);
        Deno.rename = rename;
        await runner.close();
        await s.store.close();
        const reopened = await reopenedLyricsHttp(`${s.dir}/data`);
        try {
          await assertRichHttp(reopened, song.id, entries.length);
          assertEquals(
            await reopened.store.candidates.byId(acceptedId),
            accepted,
          );
          assertEquals(
            await reopened.store.candidates.byId(proposal.id),
            duplicates ? proposal : accepted,
          );
          assertEquals(
            (await reopened.store.catalog.getSong(song.id))?.firstSeenMs,
            song.firstSeenMs,
          );
        } finally {
          await reopened.close();
        }
      } finally {
        Deno.rename = rename;
        await runner?.close();
        await s.close();
      }
    });
  }
}

for (const format of ['mp3', 'flac', 'm4a']) {
  Deno.test(`R14 online selection publishes two exact variants through ${format}, sidecars and OpenSubsonic`, async () => {
    const s = await setup((root) => writableFixture(root, format, true));
    let runner: Awaited<ReturnType<typeof createLookupRunner>> | undefined;
    try {
      const [song] = await s.songs();
      const before = await createMedia().fingerprint(song.path);
      const tags = await otherTags(song.path);
      const builtin = `${s.dir}/lyrics-plugins`;
      await lyricsLookupPlugin(builtin);
      await s.state.set('lookups.maxAttempts', '1');
      runner = await createLookupRunner({
        store: s.store,
        state: s.state,
        dataDir: `${s.dir}/data`,
        builtin,
      });
      await runner.request({ type: 'song', id: song.id }, 'all');
      await eventually(async () =>
        (await s.store.lookups.stats('lyrics-fixture')).done === 1
      );
      const proposal = (await s.store.candidates.candidatesFor('song', song.id))
        .find((candidate) => candidate.source === 'lyrics-fixture')!;
      assert(proposal);
      assertEquals(
        proposal.imageHash,
        await lyricsCollectionHash(lookupLyrics),
      );
      for (const lyricsEntries of [[], [0, 0], [-1], [3]]) {
        await assertRejects(() =>
          createDecisions(s.store).accept(proposal.id, { lyricsEntries })
        );
      }
      assertEquals((await s.store.lookups.stats('core.unify')).waiting, 0);
      // The caller's order does not rearrange the producer's collection.
      await createDecisions(s.store).accept(proposal.id, {
        lyricsEntries: [1, 0],
      });
      await eventually(async () => {
        const stats = await s.store.lookups.stats('core.unify');
        return stats.done === 1 || stats.failed === 1;
      });
      assertEquals(
        await rawSql(s.store).all(
          "SELECT state, last_error FROM lookup_jobs WHERE plugin='core.unify'",
        ),
        [{ state: 'done', last_error: null }],
      );
      const entries = lookupLyrics.slice(0, 2);
      assert(
        sameLyricsVariants(await s.library.lyricsBySongId(song.id), entries),
      );
      assertEquals(
        (await s.lyrics(song.id, 'true')).map((entry) => entry.lang).sort(),
        ['eng', 'rus'],
      );
      assertEquals(
        (await s.lyrics(song.id, 'true')).length,
        2,
        'generated SYLT is not an extra variant',
      );
      assertEquals(await createMedia().fingerprint(song.path), before);
      assertEquals(await otherTags(song.path), tags);
      const sides = await lyricsSidecars(song.path);
      assertEquals(sides.length, 2);
      assert(
        sides.every((path) => /\.lyrics-[a-f0-9]{64}\.(lrc|txt)$/.test(path)),
      );
      const service = createLyrics(s.store);
      assert(
        sameLyricsVariants(
          service.shown(await service.sources(song.path, [])),
          entries,
        ),
      );
      const candidates = await s.store.candidates.candidatesFor(
        'song',
        song.id,
      );
      assertEquals(
        candidates.find((candidate) => candidate.id === proposal.id),
        proposal,
      );
      assertEquals(
        candidates.find((candidate) =>
          candidate.details.selectedFrom === proposal.id
        )?.state,
        'accepted',
      );
      const backups = candidates.flatMap((candidate) =>
        Array.isArray(candidate.details.backups)
          ? candidate.details.backups
          : []
      );
      assert(backups.some((backup) => backup.native));
      assert(
        backups.some((backup) =>
          backup.origin.endsWith('song.ELRC') && backup.bytes
        ),
      );
      assert(
        backups.some((backup) =>
          backup.origin.endsWith('song.TXT') && backup.bytes
        ),
      );
      await runner.close();
      await s.store.close();
      const reopened = await reopenedLyricsHttp(`${s.dir}/data`);
      try {
        assert(
          sameLyricsVariants(
            await createLibrary(reopened.store).lyricsBySongId(song.id),
            entries,
          ),
        );
        const { credential } = await reopened.login('bearer', 'admin', 'test');
        const nativeResponse = await reopened.get(
          `/api/v1/songs/${song.id}/lyrics`,
          credential,
        );
        assertEquals(nativeResponse.status, 200);
        const native = (await nativeResponse.json()).lyrics;
        assertEquals(native.length, 2);
        assertEquals(
          native.map((entry: { language: string }) => entry.language).sort(),
          ['eng', 'rus'],
        );
        assertEquals(
          native.find((entry: { language: string }) => entry.language === 'rus')
            .lines,
          [{
            text: 'Привет 🌍',
            startMs: 1000,
            endMs: null,
            vocals: null,
            cues: [
              {
                startMs: 1000,
                endMs: 1500,
                text: 'Привет ',
                byteStart: 0,
                byteEnd: 12,
              },
              {
                startMs: 1500,
                endMs: null,
                text: '🌍',
                byteStart: 13,
                byteEnd: 16,
              },
            ],
          }],
        );
        const query = new URLSearchParams({
          u: 'admin',
          p: 'test',
          v: '1.16.1',
          c: 'r14',
          f: 'json',
          id: song.id,
          enhanced: 'true',
        });
        const subsonicResponse = await reopened.get(
          `/rest/getLyricsBySongId?${query}`,
        );
        assertEquals(subsonicResponse.status, 200);
        const subsonic = (await subsonicResponse.json())['subsonic-response'];
        assertEquals(subsonic.status, 'ok');
        assertEquals(subsonic.lyricsList.structuredLyrics.length, 2);
        assertEquals(
          subsonic.lyricsList.structuredLyrics.map((entry: WireLyrics) =>
            entry.lang
          ).sort(),
          ['eng', 'rus'],
        );
        assertEquals(
          subsonic.lyricsList.structuredLyrics.find((entry: WireLyrics) =>
            entry.lang === 'rus'
          ).line,
          [{ start: 1000, value: 'Привет 🌍' }],
        );
        assertEquals(
          await reopened.store.candidates.byId(proposal.id),
          proposal,
        );
        assertEquals(
          (await reopened.store.catalog.getSong(song.id))?.firstSeenMs,
          song.firstSeenMs,
        );
      } finally {
        await reopened.close();
      }
    } finally {
      await runner?.close();
      await s.close();
    }
  });
}

async function lyricsFixtureFiles(
  root: string,
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for await (const entry of Deno.readDir(root)) {
    const path = `${root}/${entry.name}`;
    if (entry.isDirectory) {
      files[`${path}/`] = 'directory';
      Object.assign(files, await lyricsFixtureFiles(path));
    } else {files[path] = Buffer.from(await Deno.readFile(path)).toString(
        'base64',
      );}
  }
  return files;
}

for (
  const reason of [
    'non-lyrics',
    'modified-hash',
    'live-budget',
    'read-only',
  ] as const
) {
  Deno.test(`R14 facade rejects ${reason} multi-selection without a job or filesystem mutation`, async () => {
    const s = await setup((root) => writableFixture(root, 'mp3', true));
    let runner: Awaited<ReturnType<typeof createLookupRunner>> | undefined;
    try {
      const [song] = await s.songs();
      const entries = richSelection();
      const builtin = `${s.dir}/rejection-plugins`;
      await lyricsLookupPlugin(builtin, 'lyrics-fixture', [], entries);
      runner = await createLookupRunner({
        store: s.store,
        state: s.state,
        dataDir: `${s.dir}/data`,
        builtin,
      });
      await runner.request({ type: 'song', id: song.id }, 'all');
      await eventually(async () =>
        (await s.store.lookups.stats('lyrics-fixture')).done === 1
      );
      await runner.close();
      let proposal = (await s.store.candidates.candidatesFor('song', song.id))
        .find((candidate) => candidate.source === 'lyrics-fixture')!;
      assert(proposal);
      let message: string | undefined;
      if (reason === 'non-lyrics') {
        [proposal] = await s.store.candidates.addCandidates([{
          ...proposal,
          kind: 'fields',
          source: 'non-lyrics-fixture',
        }]);
        message = 'Lyrics selection requires a lyrics candidate';
      } else if (reason === 'modified-hash') {
        await rawSql(s.store).run(
          `UPDATE candidates SET image_hash='modified' WHERE id='${proposal.id}'`,
        );
        message = 'Candidate lyrics hash differs';
      } else if (reason === 'live-budget') {
        const size = (text: string) => new TextEncoder().encode(text).length;
        const serialized = entries.map((entry) => size(serializeLyrics(entry)));
        const limit = Math.max(
          size(JSON.stringify(proposal.details.lyrics)),
          ...serialized,
        );
        assert(serialized.every((bytes) => bytes <= limit));
        assert(serialized.reduce((sum, bytes) => sum + bytes, 0) > limit);
        assert(limit < await createLyrics(s.store).maxBytes());
        // Acquired under the old limit; both entries fit individually under the new one.
        await s.state.set('lyrics.maxBytes', String(limit));
        message = 'Chosen lyrics exceed lyrics.maxBytes';
      } else await Deno.chmod(s.root, 0o555);
      const candidates = await s.store.candidates.candidatesFor(
        'song',
        song.id,
      );
      const jobs = await rawSql(s.store).all(
        'SELECT * FROM lookup_jobs ORDER BY seq',
      );
      const files = await lyricsFixtureFiles(s.root);
      await assertRejects(
        () =>
          createDecisions(s.store).accept(proposal.id, {
            lyricsEntries: [0, 1],
          }),
        Error,
        message,
      );
      assertEquals(
        await s.store.candidates.candidatesFor('song', song.id),
        candidates,
      );
      assertEquals(
        await rawSql(s.store).all('SELECT * FROM lookup_jobs ORDER BY seq'),
        jobs,
      );
      assertEquals(await lyricsFixtureFiles(s.root), files);
    } finally {
      await Deno.chmod(s.root, 0o755);
      await runner?.close();
      await s.close();
    }
  });
}

Deno.test('lyrics publication checks for rejection after staging and before the first live rename', async () => {
  const s = await setup((root) => writableFixture(root, 'mp3', false));
  const readDir = Deno.readDir;
  const rename = Deno.rename;
  try {
    const [song] = await s.songs();
    const before = await lyricsFixtureFiles(s.root);
    const candidate = (await s.store.candidates.candidatesFor('song', song.id))
      .find((choice) => choice.origin === 'song.TXT');
    assert(candidate);
    const decisions = createDecisions(s.store);
    await decisions.accept(candidate.id);
    const job = await s.store.lookups.claimNext('core.unify');
    assert(job);
    let rejected = false;
    let renamedMedia = false;
    Deno.readDir = async function* rejectAfterStaging(path) {
      for await (const entry of readDir(path)) {
        if (
          !rejected && path === s.root && entry.name.startsWith('.unify-') &&
          entry.name.endsWith('.txt')
        ) {
          await decisions.reject(candidate.id);
          rejected = true;
        }
        yield entry;
      }
    };
    Deno.rename = function observeLiveRename(from, to) {
      if (to === song.path) renamedMedia = true;
      return rename(from, to);
    };
    await assertRejects(
      () => createUnify(s.store)(job, new AbortController().signal),
      Error,
      'changed during publication',
    );
    assertEquals([rejected, renamedMedia], [true, false]);
    assertEquals(await lyricsFixtureFiles(s.root), before);
  } finally {
    Deno.readDir = readDir;
    Deno.rename = rename;
    await s.close();
  }
});

Deno.test('lyrics publication preserves a song edited during the final selection lookup', async () => {
  const s = await setup((root) => writableFixture(root, 'mp3', false));
  const assertCurrent = s.store.candidates.assertLyricsSelectionCurrent;
  try {
    const [song] = await s.songs();
    const before = await lyricsFixtureFiles(s.root);
    const edit = Buffer.concat([
      Buffer.from(before[song.path], 'base64'),
      Buffer.from([1, 2, 3]),
    ]);
    const job = await claimPlainLyrics(s, song.id);
    s.store.candidates.assertLyricsSelectionCurrent = async function editSong(
      candidate,
    ) {
      await assertCurrent(candidate);
      await Deno.writeFile(song.path, edit);
    };
    await assertRejects(
      () => createUnify(s.store)(job, new AbortController().signal),
      Error,
      'File changed before lyrics publication',
    );
    assertEquals(await lyricsFixtureFiles(s.root), {
      ...before,
      [song.path]: edit.toString('base64'),
    });
    assertEquals((await s.store.candidates.byId(job.factsHash))?.state, 'open');
  } finally {
    s.store.candidates.assertLyricsSelectionCurrent = assertCurrent;
    await s.close();
  }
});

async function claimPlainLyrics(
  s: Awaited<ReturnType<typeof setup>>,
  songId: string,
) {
  const candidate = (await s.store.candidates.candidatesFor('song', songId))
    .find((choice) => choice.origin === 'song.TXT');
  assert(candidate);
  await createDecisions(s.store).accept(candidate.id);
  const job = await s.store.lookups.claimNext('core.unify');
  assert(job);
  return job;
}

Deno.test('lyrics publication rolls back when aborted during published sidecar readback', async () => {
  const s = await setup((root) => writableFixture(root, 'mp3', false));
  const open = Deno.open;
  try {
    const [song] = await s.songs();
    const before = await lyricsFixtureFiles(s.root);
    const job = await claimPlainLyrics(s, song.id);
    const controller = new AbortController();
    const reason = new Error('Aborted during published sidecar readback');
    Deno.open = async function abortDuringReadback(path, options) {
      const file = await open(path, options);
      if (path === `${s.root}/song.txt` && options?.read) {
        controller.abort(reason);
      }
      return file;
    };
    await assertRejects(
      () => createUnify(s.store)(job, controller.signal),
      Error,
      reason.message,
    );
    assertEquals(controller.signal.reason, reason);
    assertEquals(await lyricsFixtureFiles(s.root), before);
    assertEquals((await s.store.candidates.byId(job.factsHash))?.state, 'open');
  } finally {
    Deno.open = open;
    await s.close();
  }
});

Deno.test('lyrics publication succeeds and logs a backup cleanup failure after commit', async () => {
  const s = await setup((root) => writableFixture(root, 'mp3', false));
  const remove = Deno.remove;
  const previousLog = appLogger();
  const logs = captureLogs();
  installLogger(logs.log);
  try {
    const [song] = await s.songs();
    const job = await claimPlainLyrics(s, song.id);
    let failedBackup: string | undefined;
    const error = new Error('Injected backup removal failure');
    Deno.remove = async function failCommittedBackupRemoval(path, options) {
      if (
        !failedBackup && String(path).startsWith(`${s.root}/.unify-backup-`)
      ) {
        failedBackup = String(path);
        const candidate = await s.store.candidates.byId(job.factsHash);
        assertEquals(candidate?.state, 'accepted');
        throw error;
      }
      await remove(path, options);
    };
    await createUnify(s.store)(job, new AbortController().signal);
    assert(failedBackup);
    assert((await Deno.stat(failedBackup)).isFile);
    assertEquals(
      (await s.store.candidates.byId(job.factsHash))?.state,
      'accepted',
    );
    assertEquals(
      await Deno.readTextFile(`${s.root}/song.txt`),
      'Chosen plain\n\nLast',
    );
    const [report] = logs.records().filter((record) =>
      record.event === 'lyrics_cleanup_failed'
    );
    assertEquals(report?.path, failedBackup);
    assertEquals(JSON.parse(report.error).message, error.message);
  } finally {
    Deno.remove = remove;
    installLogger(previousLog);
    await s.close();
  }
});

Deno.test('lyrics publication accepts a local sidecar whose archived bytes exceed the proposal budget', async () => {
  const text = 'A line of local lyrics\n'.repeat(24).trimEnd();
  const s = await setup(async (root) => {
    await writableFixture(root, 'mp3', false);
    await Deno.writeTextFile(`${root}/song.TXT`, text);
  });
  try {
    const [song] = await s.songs();
    const candidate = (await s.store.candidates.candidatesFor('song', song.id))
      .find((choice) => choice.origin === 'song.TXT');
    assert(candidate);
    const { bytes, ...payload } = candidate.details.lyrics as LyricsSource;
    assertEquals(bytes, Buffer.from(text).toString('base64'));
    const size = (value: unknown) =>
      new TextEncoder().encode(JSON.stringify(value)).length;
    const limit = size(payload);
    assert(size(candidate.details.lyrics) > limit);
    await s.state.set('lyrics.maxBytes', String(limit));
    const job = await claimPlainLyrics(s, song.id);
    await createUnify(s.store)(job, new AbortController().signal);
    assertEquals(
      (await s.store.candidates.byId(job.factsHash))?.state,
      'accepted',
    );
    assertEquals(await Deno.readTextFile(`${s.root}/song.txt`), text);
    assertEquals(
      (await s.library.lyricsBySongId(song.id))[0].lines.map((line) =>
        line.text
      )
        .join('\n'),
      text,
    );
  } finally {
    await s.close();
  }
});

Deno.test('lyrics publication restores overwritten and deleted files and removes new files if the selection is rejected', async () => {
  const s = await setup((root) => writableFixture(root, 'mp3', false));
  const finalizing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const finish = s.store.candidates.finishLyricsSelection;
  let publication: Promise<void> | undefined;
  try {
    const [song] = await s.songs();
    const entries = richSelection();
    const existing = await lyricsSidecarPath(song.path, entries[0], true);
    const added = await lyricsSidecarPath(song.path, entries[1], true);
    await Deno.writeTextFile(existing, '[00:03.000]Original managed sidecar');
    const before = await lyricsFixtureFiles(s.root);
    const [proposal] = await s.store.candidates.addCandidates([{
      entityType: 'song',
      entityId: song.id,
      kind: 'lyrics',
      source: 'fixture',
      confidence: 'strong',
      imageHash: await lyricsCollectionHash(entries),
      imageExt: 'lyrics',
      libraryId: song.libraryId,
      origin: 'https://fixture.invalid/lyrics',
      details: { lyrics: { entries } },
    }]);
    const decisions = createDecisions(s.store);
    await decisions.accept(proposal.id);
    const job = await s.store.lookups.claimNext('core.unify');
    assert(job);
    s.store.candidates.finishLyricsSelection = async function pause(expected) {
      finalizing.resolve();
      await resume.promise;
      await finish(expected);
    };
    publication = createUnify(s.store)(job, new AbortController().signal);
    await Promise.race([publication, finalizing.promise]);
    assert(sameLyricsVariants(
      embeddedLyrics(await parseFile(song.path)).map((source) => source.entry),
      entries,
    ));
    assertEquals(
      await Deno.readTextFile(existing),
      serializeLyrics(entries[0]),
    );
    assertEquals(await Deno.readTextFile(added), serializeLyrics(entries[1]));
    await assertRejects(
      () => Deno.stat(`${s.root}/song.TXT`),
      Deno.errors.NotFound,
    );
    await decisions.reject(proposal.id);
    resume.resolve();
    await assertRejects(
      () => publication!,
      Error,
      'changed during publication',
    );
    assertEquals(
      (await s.store.candidates.byId(proposal.id))?.state,
      'rejected',
    );
    assertEquals(await lyricsFixtureFiles(s.root), before);
  } finally {
    resume.resolve();
    await publication?.catch(() => {});
    s.store.candidates.finishLyricsSelection = finish;
    await s.close();
  }
});

Deno.test('R14 duplicate selection failed, cancelled and interrupted publication retains backups and retries without an accepted lie', async () => {
  const s = await setup(async (root) => {
    await writableFixture(root, 'mp3', true);
    await lyricMp3(`${root}/song.mp3`, [
      { lang: 'eng', text: '[00:01.000]Old embedded words' },
      { lang: 'eng', text: '[00:02.000]Old embedded words' },
    ]);
  });
  try {
    const [song] = await s.songs();
    const original = await Deno.readFile(song.path);
    const nativeOriginals = embeddedLyrics(await parseFile(song.path));
    assertEquals(nativeOriginals.length, 2);
    assertEquals(
      await lyricsHash(nativeOriginals[0].entry),
      await lyricsHash(nativeOriginals[1].entry),
    );
    assertEquals(nativeOriginals.map((source) => source.entry.lines[0].start), [
      1000,
      2000,
    ]);
    const malformed = new Uint8Array([255, 254, 1]);
    await Deno.writeFile(`${s.root}/song.lrc`, malformed);
    const proposed = [
      lookupLyrics[0],
      structuredClone(lookupLyrics[0]),
      ...lookupLyrics.slice(1),
    ];
    const [proposal] = await s.store.candidates.addCandidates([{
      entityType: 'song',
      entityId: song.id,
      kind: 'lyrics',
      source: 'fixture',
      confidence: 'strong',
      imageHash: await lyricsCollectionHash(proposed),
      imageExt: 'lyrics',
      libraryId: song.libraryId,
      origin: 'https://fixture.invalid/lyrics',
      details: { lyrics: { entries: proposed } },
    }]);
    await createDecisions(s.store).accept(proposal.id, {
      lyricsEntries: [2, 1, 0],
    });
    const job = await s.store.lookups.claimNext('core.unify');
    assert(job);
    const selected = await s.store.candidates.byId(job.factsHash);
    assert(selected);
    assertEquals(selected.details, {
      selectedFrom: proposal.id,
      lyrics: { origin: proposal.origin, entries: lookupLyrics.slice(0, 2) },
    });
    // Equivalent index choices resolve to the immutable selection and must
    // not change it or queue a duplicate while that job is active.
    await assertRejects(
      () =>
        createDecisions(s.store).accept(proposal.id, { lyricsEntries: [2, 0] }),
      Error,
      'Proposal publication is already pending',
    );
    assertEquals(await s.store.candidates.byId(job.factsHash), selected);
    assertEquals(
      await rawSql(s.store).all(
        "SELECT facts_hash, state FROM lookup_jobs WHERE plugin='core.unify'",
      ),
      [{ facts_hash: job.factsHash, state: 'active' }],
    );
    const unsupported = createUnify(s.store, {
      writeTags: () =>
        Promise.reject(new Error('Unsupported native lyrics collection')),
    });
    await assertRejects(
      () => unsupported(job, new AbortController().signal),
      Error,
      'Unsupported native lyrics collection',
    );
    assertEquals(await Deno.readFile(song.path), original);
    assertEquals((await s.store.candidates.byId(job.factsHash))?.state, 'open');
    const controller = new AbortController();
    const cancelled = createUnify(s.store, {
      writeTags: async (...args) => {
        await writeTags(...args);
        controller.abort();
      },
    });
    await assertRejects(() => cancelled(job, controller.signal));
    assert(
      controller.signal.aborted,
      'cancellation must occur after the native write seam',
    );
    assertEquals(await Deno.readFile(song.path), original);
    assertEquals(await Deno.readFile(`${s.root}/song.lrc`), malformed);
    assertEquals((await s.store.candidates.byId(job.factsHash))?.state, 'open');
    assertEquals(
      (await lyricsSidecars(song.path)).filter((path) =>
        path.includes('.lyrics-')
      ),
      [],
    );
    const rename = Deno.rename;
    let published = 0;
    try {
      // This serial test alone owns the seam; affect only this fixture's staged sidecars.
      Deno.rename = async (from, to) => {
        if (
          String(from).startsWith(`${s.root}/.unify-`) &&
          String(to).startsWith(`${s.root}/song.lyrics-`) && ++published === 2
        ) {
          throw new Error('Interrupted second sidecar publication');
        }
        await rename(from, to);
      };
      await assertRejects(() =>
        createUnify(s.store)(job, new AbortController().signal)
      );
    } finally {
      Deno.rename = rename;
    }
    assertEquals(published, 2);
    assertEquals(await Deno.readFile(song.path), original);
    assertEquals(await Deno.readFile(`${s.root}/song.lrc`), malformed);
    assertEquals(
      (await lyricsSidecars(song.path)).filter((path) =>
        path.includes('.lyrics-')
      ).length,
      0,
    );
    assertEquals((await s.store.candidates.byId(job.factsHash))?.state, 'open');
    const backups = (await s.store.candidates.candidatesFor('song', song.id))
      .flatMap((candidate) =>
        Array.isArray(candidate.details.backups)
          ? candidate.details.backups
          : []
      );
    assert(
      backups.some((backup) =>
        backup.bytes === Buffer.from(malformed).toString('base64')
      ),
    );
    for (const source of nativeOriginals) {
      assert(
        backups.some((backup) =>
          JSON.stringify(backup.native) === JSON.stringify(source.native)
        ),
        'same-word/different-timing native originals must both remain archived',
      );
    }
    await createUnify(s.store)(job, new AbortController().signal);
    assertEquals(
      (await s.store.candidates.byId(job.factsHash))?.state,
      'accepted',
    );
    assert(
      sameLyricsVariants(
        await s.library.lyricsBySongId(song.id),
        lookupLyrics.slice(0, 2),
      ),
    );
    assertEquals((await lyricsSidecars(song.path)).length, 2);
    const afterRetry = (await s.store.candidates.candidatesFor('song', song.id))
      .flatMap((candidate) =>
        Array.isArray(candidate.details.backups)
          ? candidate.details.backups
          : []
      );
    for (const backup of backups) {
      assert(
        afterRetry.some((kept) =>
          JSON.stringify(kept) === JSON.stringify(backup)
        ),
        'retry must retain every already archived source',
      );
    }
    await assertRejects(
      () => Deno.stat(`${s.root}/song.lrc`),
      Deno.errors.NotFound,
    );
    assertEquals(await s.store.candidates.byId(proposal.id), proposal);
    await s.store.close();
    const reopened = await reopenedLyricsHttp(`${s.dir}/data`);
    try {
      assertEquals(await reopened.store.candidates.byId(proposal.id), proposal);
      assertEquals(
        (await reopened.store.candidates.byId(selected.id))?.details,
        selected.details,
      );
      assertEquals(
        (await reopened.store.candidates.byId(selected.id))?.state,
        'accepted',
      );
      assert(
        sameLyricsVariants(
          await createLibrary(reopened.store).lyricsBySongId(song.id),
          lookupLyrics.slice(0, 2),
        ),
      );
      const lyrics = createLyrics(reopened.store);
      assert(
        sameLyricsVariants(
          lyrics.shown(await lyrics.sources(song.path, [])),
          lookupLyrics.slice(0, 2),
        ),
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await s.close();
  }
});

const JPEG = 'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg';
const MP3 =
  'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3';
// Seed through the bundled muxer; fixture preparation is not a product tag writer.
async function writableFixture(
  root: string,
  format: string,
  art: boolean,
  encoder = true,
) {
  const path = `${root}/song.${format}`;
  const seed = `${root}/.seed`;
  if (format === 'mp3') {
    await lyricMp3(path, [{ lang: 'eng', text: 'Old embedded words' }], {
      TSSE: 'Original tool',
      TXXX: 'Keep this native comment',
    });
  } else {
    if (format === 'ogg' || format === 'opus') {
      const encoded = (await createMedia().transcodeAudio(MP3, format))!;
      await Deno.writeFile(
        seed,
        new Uint8Array(await new Response(encoded.stream).arrayBuffer()),
      );
    } else await Deno.copyFile(`tests/fixtures/media/clip.${format}`, seed);
    await using input = await Demuxer.open(seed);
    await using mux = await Muxer.open(path, {
      input,
      format: format === 'm4a' ? 'mp4' : format === 'opus' ? 'ogg' : format,
      options: format === 'flac' && !encoder ? { fflags: '+bitexact' } : {},
      configure(ctx) {
        using dict = Dictionary.fromObject({
          ...input.metadata,
          lyrics: 'Old embedded words',
          comment: 'Keep this native comment',
        });
        ctx.metadata = dict;
      },
    });
    const mapping = new Map(input.streams.map((stream) => {
      const index = mux.addStream(stream);
      if (format === 'ogg' || format === 'opus') {
        using original = stream.metadata;
        using dict = Dictionary.fromObject({
          ...original?.getAll(),
          encoder: 'Original tool',
          lyrics: 'Old embedded words',
          H6_KEEP: 'Unknown native tag',
        });
        mux.getStream(index)!.metadata = dict;
      }
      return [stream.index, index];
    }));
    for await (const packet of input.packets()) {
      if (!packet) continue;
      try {
        await mux.writePacket(packet, mapping.get(packet.streamIndex)!);
      } finally {
        packet.free();
      }
    }
    await mux.close();
  }
  if (art) {
    await writeTags(path, {
      picture: { bytes: await Deno.readFile(JPEG), mime: 'image/jpeg' },
    });
  }
  if (encoder && (format === 'flac' || format === 'm4a')) {
    const bytes = Buffer.from(await Deno.readFile(path));
    const old = Buffer.from('Lavf62.19.101');
    let count = 0;
    for (
      let at = bytes.indexOf(old);
      at >= 0;
      at = bytes.indexOf(old, at + old.length)
    ) {
      bytes.set(Buffer.from('Original tool'), at);
      count++;
    }
    assert(count > 0);
    await Deno.writeFile(path, bytes);
  }
  if (format !== 'mp3') await Deno.remove(seed);
  await Deno.writeTextFile(
    `${root}/song.ELRC`,
    '[lang:rus]\n[offset:-10]\n[00:01.000]<00:01.000>Привет <00:01.500>🌍<00:02.000>',
  );
  await Deno.writeTextFile(`${root}/song.TXT`, 'Chosen plain\n\nLast');
}

async function otherTags(path: string) {
  const metadata = await parseFile(path);
  const { lyrics: _lyrics, ...common } = metadata.common;
  const native = Object.values(metadata.native).flat().filter((tag) =>
    !/^(USLT|ULT|SYLT|LYRICS|©lyr)$/i.test(tag.id)
  ).map((tag) => JSON.stringify(tag)).sort();
  return { common, native };
}

for (
  const [format, art, encoder] of [
    ['mp3', false, true],
    ['flac', true, true],
    ['flac', false, false],
    ['flac', false, true],
    ['m4a', true, true],
    ['ogg', true, true],
    ['opus', true, true],
  ] as const
) {
  for (const synced of [true, false]) {
    Deno.test(`H6 queued lyrics unify ${format} art=${art} encoder=${encoder} synced=${synced}: HTTP, sidecar, backups, all tags, afp/1 and kept identity`, async () => {
      const s = await setup((root) =>
        writableFixture(root, format, art, encoder)
      );
      let runner: Awaited<ReturnType<typeof createLookupRunner>> | undefined;
      try {
        const [song] = await s.songs();
        const path = `${s.root}/song.${format}`;
        const beforeTags = await otherTags(path);
        const beforeFingerprint = await createMedia().fingerprint(path);
        const vendor = await vorbisVendor(path);
        if (format === 'ogg' || format === 'opus') assert(vendor?.length);
        const beforeIdentity = await s.store.catalog.identitySnapshot();
        const oldSidecars = await Promise.all(
          ['ELRC', 'TXT'].map(async (ext) => ({
            origin: `${s.root}/song.${ext}`,
            bytes: Buffer.from(await Deno.readFile(`${s.root}/song.${ext}`))
              .toString('base64'),
          })),
        );
        const candidates =
          (await s.store.candidates.candidatesFor('song', song.id)).filter((
            c,
          ) => c.kind === 'lyrics');
        assertEquals(candidates.length, 3);
        const chosen = candidates.find((c) =>
          c.origin.endsWith(synced ? '.ELRC' : '.TXT')
        )!;
        const expected = synced
          ? [{ start: 1000, value: 'Привет 🌍' }]
          : [{ value: 'Chosen plain' }, { value: '' }, { value: 'Last' }];
        await s.state.set('lookups.maxAttempts', '1');
        await createDecisions(s.store).accept(chosen.id);
        runner = await createLookupRunner({
          store: s.store,
          state: s.state,
          dataDir: `${s.dir}/data`,
          builtin: `${s.dir}/no-plugins`,
        });
        await eventually(async () => {
          const stats = await s.store.lookups.stats('core.unify');
          return stats.done === 1 || stats.failed === 1;
        });
        assertEquals(
          await rawSql(s.store).all(
            'SELECT state, last_error FROM lookup_jobs',
          ),
          [{ state: 'done', last_error: null }],
        );
        assertEquals(await otherTags(path), beforeTags);
        assertEquals(await vorbisVendor(path), vendor);
        assertEquals(await createMedia().fingerprint(path), beforeFingerprint);
        const [reply] = await s.lyrics(song.id, 'true');
        assertEquals(reply.line, expected);
        assertEquals(reply.synced, synced);
        if (synced) {
          assertEquals(reply.cueLine?.[0].cue[1], {
            start: 1500,
            end: 2000,
            byteStart: 13,
            byteEnd: 16,
            value: '🌍',
          });
        }
        const xml = await (await s.request('getLyricsBySongId', {
          id: song.id,
          enhanced: 'true',
        }, true)).text();
        assert(xml.includes(synced ? 'Привет 🌍' : 'Chosen plain'));
        const sidecar = `${s.root}/song.${synced ? 'lrc' : 'txt'}`;
        assert(
          (await Deno.readTextFile(sidecar)).includes(
            synced ? 'Привет ' : 'Chosen plain',
          ),
        );
        for (const old of oldSidecars) {
          await assertRejects(
            () => Deno.stat(old.origin),
            Deno.errors.NotFound,
          );
        }
        const after = (await s.store.candidates.candidatesFor('song', song.id))
          .filter((c) => c.kind === 'lyrics');
        assertEquals(after.find((c) => c.id === chosen.id)?.state, 'accepted');
        const backups = after.flatMap((c) =>
          Array.isArray(c.details.backups) ? c.details.backups : []
        );
        for (const old of oldSidecars) {
          assert(
            backups.some((b) =>
              b.origin === old.origin && b.bytes === old.bytes
            ),
            'every original sidecar byte must be backed up',
          );
        }
        assert(
          backups.some((b) => b.origin === 'embedded' && b.native),
          'original native lyrics must be backed up',
        );
        await scanLibrary(s.store);
        assertEquals((await s.lyrics(song.id))[0].line, expected);
        assertEquals(
          (await s.store.catalog.identitySnapshot()).map((
            i,
          ) => [i.id, i.fingerprint]),
          beforeIdentity.map((i) => [i.id, i.fingerprint]),
        );
        assertEquals((await s.songs())[0].firstSeenMs, song.firstSeenMs);
        assertEquals(
          (await s.store.candidates.candidatesFor('song', song.id)).filter((
            c,
          ) =>
            c.kind === 'lyrics' && c.state === 'open' && !c.details.preserved
          ),
          [],
        );
        assertEquals(
          (await s.store.catalog.events({ limit: 100 })).filter((e) =>
            e.kind === 'audio_changed'
          ),
          [],
        );
      } finally {
        await runner?.close();
        await s.close();
      }
    });
  }
}

Deno.test('H6 POST form, UTF16BE, exact cap boundary and malformed enhanced fallback reach the consumer', async () => {
  const s = await setup(async (root) => {
    await lyricMp3(`${root}/song.mp3`);
    const text = '[00:01.000]Я 🌍';
    const units = Array.from(
      { length: text.length },
      (_, i) => [text.charCodeAt(i) >> 8, text.charCodeAt(i) & 255],
    ).flat();
    await Deno.writeFile(
      `${root}/song.lrc`,
      new Uint8Array([254, 255, ...units]),
    );
    await Deno.writeTextFile(`${root}/song.txt`, 'fallback');
  });
  try {
    const [song] = await s.songs();
    await s.state.set(
      'lyrics.maxBytes',
      String((await Deno.stat(`${s.root}/song.lrc`)).size),
    );
    const response = await (await s.request(
      'getLyricsBySongId',
      { id: song.id, enhanced: 'true' },
      false,
      'POST',
    )).json();
    assertEquals(
      response['subsonic-response'].lyricsList.structuredLyrics[0].line,
      [{ start: 1000, value: 'Я 🌍' }],
    );
    await s.state.set(
      'lyrics.maxBytes',
      String((await Deno.stat(`${s.root}/song.lrc`)).size - 1),
    );
    assertEquals((await s.lyrics(song.id))[0].line, [{ value: 'fallback' }]);
    await s.state.set('lyrics.maxBytes', '1048576');
    await Deno.writeTextFile(
      `${s.root}/song.elrc`,
      '[00:01.00]<00:broken>must not be literal lyrics',
    );
    assertEquals((await s.lyrics(song.id))[0].line, [{
      start: 1000,
      value: 'Я 🌍',
    }]);
    const xml = await (await s.request('getLyrics', {
      artist: 'Album Artist',
      title: 'Song',
    }, true)).text();
    assert(xml.includes('Я 🌍'));
  } finally {
    await s.close();
  }
});

Deno.test('H6 keeps all same-language native entries and refreshes live timing when a text candidate is rescanned', async () => {
  const s = await setup(async (root) => {
    await lyricMp3(`${root}/song.mp3`, [{ lang: 'eng', text: 'First' }, {
      lang: 'eng',
      text: 'Second',
    }]);
    await Deno.writeTextFile(`${root}/song.lrc`, '[00:01.000]Side words');
  });
  try {
    const [song] = await s.songs();
    assertEquals((await s.lyrics(song.id)).map((e) => e.line), [[{
      value: 'First',
    }], [{ value: 'Second' }]]);
    const before = (await s.store.candidates.candidatesFor('song', song.id))
      .find((c) => c.origin.endsWith('.lrc'))!;
    await Deno.writeTextFile(`${s.root}/song.lrc`, '[00:03.000]Side words');
    await scanLibrary(s.store);
    const after = (await s.store.candidates.byId(before.id))!;
    assertEquals(
      (after.details.lyrics as { entry: { lines: { start: number }[] } }).entry
        .lines[0].start,
      3000,
    );
  } finally {
    await s.close();
  }
});

Deno.test('H6 read-only library rejects a stale lyrics choice and a read-only scan keeps display without candidates', async () => {
  const s = await setup((root) => writableFixture(root, 'flac', true));
  try {
    const [song] = await s.songs();
    const candidate = (await s.store.candidates.candidatesFor('song', song.id))
      .find((c) => c.kind === 'lyrics')!;
    const before = await Deno.readFile(song.path);
    await Deno.chmod(s.root, 0o555);
    await assertRejects(() => createDecisions(s.store).accept(candidate.id));
    assertEquals((await s.store.lookups.stats('core.unify')).waiting, 0);
    assertEquals((await s.store.candidates.byId(candidate.id))!.state, 'open');
    await scanLibrary(s.store);
    assertEquals(
      (await s.store.candidates.candidatesFor('song', song.id)).filter((c) =>
        c.kind === 'lyrics'
      ),
      [],
    );
    assertEquals((await s.lyrics(song.id))[0].line, [{
      value: 'Old embedded words',
    }]);
    assertEquals(await Deno.readFile(song.path), before);
  } finally {
    await Deno.chmod(s.root, 0o755);
    await s.close();
  }
});

for (const damage of ['audio', 'tags', 'id3v1']) {
  Deno.test(`H6 lyrics integrity guard rejects changed ${damage} without publishing either original`, async () => {
    const s = await setup((root) =>
      writableFixture(
        root,
        damage === 'id3v1' ? 'mp3' : 'flac',
        damage !== 'id3v1',
      )
    );
    let runner: Awaited<ReturnType<typeof createLookupRunner>> | undefined;
    try {
      const [song] = await s.songs();
      const before = await Deno.readFile(song.path),
        side = await Deno.readFile(`${s.root}/song.TXT`);
      const candidate =
        (await s.store.candidates.candidatesFor('song', song.id)).find((c) =>
          c.origin.endsWith('.TXT')
        )!;
      await s.state.set('lookups.maxAttempts', '1');
      const unify = createUnify(s.store, {
        writeTags: async (output, change) => {
          if (damage === 'id3v1') {
            await writeTags(output, change);
            const trailer = Buffer.alloc(128);
            trailer.write('TAGUnrequested title');
            await Deno.writeFile(output, trailer, { append: true });
          } else {await Deno.copyFile(
              damage === 'audio'
                ? 'tests/fixtures/library/Fixture Artist/Fixture Album/02 - Second Song.mp3'
                : 'tests/fixtures/media/clip.flac',
              output,
            );}
        },
      });
      await createDecisions(s.store).accept(candidate.id);
      runner = await createLookupRunner({
        store: s.store,
        state: s.state,
        dataDir: `${s.dir}/data`,
        builtin: `${s.dir}/no-plugins`,
        unify,
      });
      await eventually(async () =>
        (await s.store.lookups.stats('core.unify')).failed === 1
      );
      const [job] = await rawSql(s.store).all<{ last_error: string }>(
        'SELECT last_error FROM lookup_jobs',
      );
      assert(
        job.last_error.includes(
          damage === 'audio' ? 'afp/1' : 'non-lyrics tag',
        ),
      );
      assertEquals(await Deno.readFile(song.path), before);
      assertEquals(await Deno.readFile(`${s.root}/song.TXT`), side);
      assertEquals(
        (await s.store.candidates.byId(candidate.id))!.state,
        'open',
      );
      assertEquals(
        [...Deno.readDirSync(s.root)].filter((e) =>
          e.name.startsWith('.unify-')
        ),
        [],
      );
    } finally {
      await runner?.close();
      await s.close();
    }
  });
}

Deno.test('H6 backs up sidecars changed during remux, then an archived choice restores embedded lyrics after rescan', async () => {
  const s = await setup((root) => writableFixture(root, 'flac', true));
  let runner: Awaited<ReturnType<typeof createLookupRunner>> | undefined;
  try {
    const [song] = await s.songs();
    const candidate = (await s.store.candidates.candidatesFor('song', song.id))
      .find((c) => c.origin.endsWith('.ELRC'))!;
    let mutate = true;
    const unify = createUnify(s.store, {
      writeTags: async (...args) => {
        await writeTags(...args);
        if (mutate) {
          await Deno.writeTextFile(
            `${s.root}/song.TXT`,
            'Changed during remux',
          );
          await Deno.writeFile(
            `${s.root}/song.LRC`,
            new Uint8Array([255, 254, 1]),
          );
          mutate = false;
        }
      },
    });
    await s.state.set('lookups.maxAttempts', '1');
    await createDecisions(s.store).accept(candidate.id);
    runner = await createLookupRunner({
      store: s.store,
      state: s.state,
      dataDir: `${s.dir}/data`,
      builtin: `${s.dir}/no-plugins`,
      unify,
    });
    await eventually(async () => {
      const stats = await s.store.lookups.stats('core.unify');
      return stats.done === 1 || stats.failed === 1;
    });
    assertEquals((await s.store.lookups.stats('core.unify')).done, 1);
    const choices = await s.store.candidates.candidatesFor('song', song.id);
    const backups = choices.flatMap((c) =>
      Array.isArray(c.details.backups) ? c.details.backups : []
    );
    assert(
      backups.some((b) =>
        b.bytes === Buffer.from('Changed during remux').toString('base64')
      ),
    );
    assert(
      backups.some((b) =>
        b.bytes === Buffer.from([255, 254, 1]).toString('base64')
      ),
    );
    await scanLibrary(s.store);
    const original = (await s.store.candidates.candidatesFor('song', song.id))
      .find((c) =>
        c.kind === 'lyrics' && c.origin === song.id && c.details.preserved
      )!;
    assert(original);
    await createDecisions(s.store).accept(original.id);
    await eventually(async () => {
      const stats = await s.store.lookups.stats('core.unify');
      return stats.done === 2 || stats.failed === 1;
    });
    assertEquals((await s.store.lookups.stats('core.unify')).done, 2);
    assertEquals((await s.lyrics(song.id))[0].line, [{
      value: 'Old embedded words',
    }]);
    assertEquals(
      await Deno.readTextFile(`${s.root}/song.txt`),
      'Old embedded words',
    );
    await scanLibrary(s.store);
    assertEquals(
      (await s.store.candidates.candidatesFor('song', song.id)).filter((c) =>
        c.kind === 'lyrics' && c.state === 'open' && !c.details.preserved
      ),
      [],
    );
  } finally {
    await runner?.close();
    await s.close();
  }
});
