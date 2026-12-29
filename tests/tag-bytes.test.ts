import { assert, assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import {
  rawId3Tag,
  sameContents,
  sameFrames,
  unknownBytes,
} from '../src/mp3-account.ts';
import { TagWriteRefusedError } from '../src/tag-refusal.ts';
import { type TagChange, writeTags } from '../src/tags.ts';
import {
  apeTag,
  id3Tag,
  id3Text,
  legacyTrailer,
  mpegAudio,
  type StoredFrame,
  wavFile,
  wavInfo,
} from './helpers/old-tags.ts';

// Whatever a song holds is there after a save, or the song was not saved. The
// test knows nothing about tags here: it looks for the bytes.
const audio = await mpegAudio();
const PNG = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
));
const changes: TagChange[] = [
  { text: { title: ['Song'] } },
  { picture: { bytes: PNG, mime: 'image/png' } },
];
const latin1 = (text: string) => Buffer.from(text, 'latin1');

interface Part {
  bytes: Buffer;
  /** Texts of its own that nothing else in the song has. */
  marks: Buffer[];
}
let count = 0;
const mark = () => latin1(`mark-${++count}-${crypto.randomUUID()}`);

function id3(version: 2 | 3 | 4, space = 0, ...more: StoredFrame[]): Part {
  const [text, data] = [mark(), mark()];
  const zero = Buffer.alloc(1);
  const tag = id3Tag(version, [
    [version === 2 ? 'TT2' : 'TIT2', id3Text('Artist - Song')],
    [version === 2 ? 'TCM' : 'TCOM', Buffer.concat([zero, text])],
    [
      version === 2 ? 'UFI' : 'PRIV',
      Buffer.concat([latin1('http://example.invalid\0'), data]),
    ],
    ...more,
  ]);
  const bytes = Buffer.concat([tag, Buffer.alloc(space)]);
  const size = bytes.length - 10;
  bytes.set([size >> 14 & 127, size >> 7 & 127, size & 127], 7);
  return { bytes, marks: [text, data] };
}
const parts: Record<string, () => Part> = {
  'ID3v2.2': () => id3(2, 64),
  'ID3v2.3': () => id3(3, 64),
  'ID3v2.4': () => id3(4, 64),
  'APE': () => {
    const text = mark();
    return {
      bytes: apeTag([['Title', 'Artist - Song'], ['Comment', `${text}`]]),
      marks: [text],
    };
  },
  'ID3v1': () => {
    const text = mark().subarray(0, 28);
    const bytes = legacyTrailer();
    bytes.fill(0, 3, 33);
    text.copy(bytes, 97);
    return { bytes, marks: [text] };
  },
  'junk': () => {
    const text = mark();
    return { bytes: text, marks: [text] };
  },
};

/** Saves the song and looks for all of the bytes. True when it was saved. */
async function savesAll(
  path: string,
  song: Uint8Array,
  marks: Uint8Array[],
  change: TagChange,
  name: string,
): Promise<boolean> {
  await Deno.writeFile(path, song);
  try {
    await writeTags(path, change);
  } catch (error) {
    assert(error instanceof TagWriteRefusedError, `${name}: ${error}`);
    assertEquals(await Deno.readFile(path), new Uint8Array(song), name);
    return false;
  }
  const saved = Buffer.from(await Deno.readFile(path));
  for (const bytes of [audio, ...marks]) {
    assert(
      saved.includes(bytes),
      `${name}: saved without ${
        bytes.length > 99 ? 'its sound' : Buffer.from(bytes).toString('latin1')
      }`,
    );
  }
  return true;
}

async function inFolder(run: (path: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: 'tag-bytes-' });
  try {
    await run(`${dir}/song.mp3`);
    assertEquals([...Deno.readDirSync(dir)].length, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** One, or two in both orders, with and without something between them. */
function arrangements(names: string[]): string[][] {
  return [
    [],
    ...names.flatMap((a) => [
      [a],
      ['junk', a],
      [a, 'junk'],
      ...names.flatMap((b) => [[a, b], [a, 'junk', b]]),
    ]),
  ];
}
const fronts = arrangements(['ID3v2.2', 'ID3v2.3', 'ID3v2.4']);
const ends = arrangements(['APE', 'ID3v1', 'ID3v2.4']);

for (
  const [name, songs] of [
    [
      'in front of',
      fronts.flatMap((front) =>
        [[], ['APE', 'ID3v1']].map((end) => ({ front, end }))
      ),
    ],
    [
      'behind',
      ends.flatMap((end) =>
        [[], ['ID3v2.2'], ['ID3v2.4']].map((front) => ({ front, end }))
      ),
    ],
  ] as const
) {
  Deno.test(`every byte: no save loses one of several tags ${name} the sound`, async () => {
    await inFolder(async (path) => {
      const saved: string[] = [];
      for (const { front, end } of songs) {
        const label = [...front, 'sound', ...end].join(', ');
        for (const change of changes) {
          const [before, behind] = [front, end].map((names) =>
            names.map((name) => parts[name]())
          );
          const all = [...before, ...behind];
          if (
            await savesAll(
              path,
              Buffer.concat([
                ...before.map(({ bytes }) => bytes),
                audio,
                ...behind.map(({ bytes }) => bytes),
              ]),
              all.flatMap(({ marks }) => marks),
              change,
              label,
            )
          ) saved.push(label);
        }
      }
      // Ordinary songs are not refused for it.
      for (
        const label of name === 'behind'
          ? ['sound', 'ID3v2.2, sound, APE', 'ID3v2.4, sound, APE, ID3v1']
          : ['ID3v2.2, sound', 'ID3v2.3, sound', 'ID3v2.4, sound, APE, ID3v1']
      ) assertEquals(saved.filter((item) => item === label).length, 2, label);
      // Only the first of several tags is read by anybody.
      assertEquals(
        saved.filter((item) =>
          /ID3v2.*(ID3v2|junk).*sound|junk.*sound/.test(item)
        ),
        [],
      );
    });
  });
}

Deno.test('every byte: unknown bytes in any gap are kept, or the song is refused', async () => {
  // Always the same numbers, so that a failure can be repeated.
  let state = 20261229;
  const random = (below: number) => {
    state = Math.imul(state ^ state >>> 15, 2246822519) + 0x6d2b79f5 | 0;
    return ((state ^ state >>> 13) >>> 0) % below;
  };
  const old: StoredFrame[] = [
    ['TYER', id3Text('1999')],
    ['TCON', id3Text('(17)Rock')],
  ];
  const tags = [
    () => id3(2, 64),
    () => id3(3, 64),
    () => id3(4, 64),
    () => id3(4, 64, ...old),
  ];
  await inFolder(async (path) => {
    let saved = 0;
    for (let round = 0; round < 400; round++) {
      const front = tags[round % tags.length]();
      const end = [parts.APE(), parts.ID3v1()].filter(() => random(3) > 0);
      const unknown = () =>
        Buffer.from(
          Array.from({ length: 5 + random(20) }, () => 1 + random(255)),
        );
      const added: Buffer[] = [];
      const gap = (name: string) => {
        if (random(6)) return Buffer.alloc(0);
        const bytes = unknown();
        added.push(bytes);
        where.push(name);
        return bytes;
      };
      const where: string[] = [];
      const start = gap('start');
      const space = gap('empty space');
      space.copy(front.bytes, front.bytes.length - 40);
      const song = Buffer.concat([
        start,
        front.bytes,
        gap('before the sound'),
        audio,
        gap('behind the sound'),
        ...end.flatMap(({ bytes }) => [bytes, gap('behind a tag')]),
      ]);
      const ok = await savesAll(
        path,
        song,
        [...front.marks, ...end.flatMap(({ marks }) => marks), ...added],
        changes[random(2)],
        `round ${round}, unknown bytes: ${where.join(', ') || 'none'}`,
      );
      if (ok) saved++;
      else {
        assert(where.length > 0, `round ${round}: refused without a reason`);
      }
    }
    assert(saved > 150, `${saved} of 400 were saved`);
  });
});

Deno.test('every byte: a conversion that loses or changes a frame is found by the bytes', () => {
  const tag = (version: 2 | 3, ...frames: StoredFrame[]) =>
    new Uint8Array(id3Tag(version, frames));
  const picture = latin1('\x03front\0data');
  const old = tag(
    2,
    ['TT2', id3Text('One')],
    ['PIC', Buffer.concat([latin1('\0PNG'), picture])],
    ['CNT', latin1('1234')],
  );
  const title: StoredFrame = ['TIT2', id3Text('One')];
  const front: StoredFrame = [
    'APIC',
    Buffer.concat([latin1('\0image/png\0'), picture]),
  ];
  const plays: StoredFrame = ['PCNT', latin1('1234')];
  assert(sameContents(old, tag(3, title, front, plays)));
  for (
    const wrong of [
      [title, front],
      [title, plays, front],
      [title, front, ['PCNT', latin1('1235')]],
      [title, ['APIC', latin1('\0image/png\0\x03front\0dat')], plays],
      [title, front, plays, plays],
    ] as StoredFrame[][]
  ) assertEquals(sameContents(old, tag(3, ...wrong)), false);
  // A second tag behind the old one is part of what must be accounted for.
  assertEquals(
    sameContents(
      new Uint8Array(Buffer.concat([old, tag(3, plays)])),
      tag(3, title, front, plays),
    ),
    false,
  );

  const whole = tag(3, title, front, plays);
  const single = { id: 'PCNT', flags: 0, data: latin1('1234') };
  assert(sameFrames(whole, tag(3, title, front), [single]));
  assertEquals(sameFrames(whole, tag(3, title), [single]), false);
  assertEquals(sameFrames(whole, tag(3, title, front), []), false);
  assertEquals(
    sameFrames(whole, tag(3, title, front), [{ ...single, flags: 0x4000 }]),
    false,
  );
});

Deno.test('every byte: it says what nobody knows, and empty space is nothing', async () => {
  const tag = () => id3(4, 64);
  const filled = tag().bytes;
  filled.write('left', filled.length - 20);
  await inFolder(async (path) => {
    for (
      const [expected, song] of [
        [undefined, [audio]],
        [undefined, [tag().bytes, audio, latin1('behind')]],
        [undefined, [tag().bytes, Buffer.alloc(100_000), audio]],
        ['a second ID3v2 tag', [tag().bytes, tag().bytes, audio]],
        ['data in the empty space of its tag', [filled, audio]],
        ['data in front of its sound', [tag().bytes, latin1('x'), audio]],
        ['data in front of its sound', [
          tag().bytes,
          Buffer.alloc(100_000),
          latin1('x'),
          audio,
        ]],
      ] as const
    ) {
      await Deno.writeFile(path, Buffer.concat([...song]));
      assertEquals(await unknownBytes(path), expected);
    }
  });
});

Deno.test('every byte: an extended header that does not fit its tag is damage', async () => {
  const tag = (version: number, ...body: number[]) =>
    new Uint8Array([
      73,
      68,
      51,
      version,
      0,
      0x40,
      0,
      0,
      0,
      body.length,
      ...body,
    ]);
  await inFolder(async (path) => {
    for (
      const bytes of [
        tag(3),
        tag(3, 0, 0),
        tag(3, 0, 0, 0, 90),
        tag(4),
        tag(4, 0, 0),
        tag(4, 0, 0, 0, 90),
      ]
    ) {
      assertEquals(rawId3Tag(bytes), { tag: null, length: bytes.length });
      const song = Buffer.concat([bytes, audio]);
      for (const change of changes) {
        assertEquals(await savesAll(path, song, [], change, `${bytes}`), false);
      }
    }
  });
  // One that fits is no frame and no unknown data.
  const frames = id3Tag(3, [['TIT2', id3Text('One')]]).subarray(10);
  const { tag: fits } = rawId3Tag(
    tag(3, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, ...frames),
  );
  assertEquals([fits?.complete, fits?.frames.map(({ id }) => id)], [
    true,
    ['TIT2'],
  ]);
});

Deno.test('every byte: a WAV with unknown chunks and bytes anywhere keeps them, or is refused', async () => {
  let state = 19990501;
  const random = (below: number) => {
    state = Math.imul(state ^ state >>> 15, 2246822519) + 0x6d2b79f5 | 0;
    return ((state ^ state >>> 13) >>> 0) % below;
  };
  const bytes = (length: number) =>
    Buffer.from(Array.from({ length }, () => 1 + random(255)));
  const names = [
    'bext',
    'iXML',
    'cue ',
    'smpl',
    'LIST',
    'fact',
    'JUNK',
    'xYz1',
  ];
  const dir = await Deno.makeTempDir({ prefix: 'wav-bytes-' });
  const path = `${dir}/song.wav`;
  let saved = 0;
  try {
    for (let round = 0; round < 400; round++) {
      const marks: Buffer[] = [];
      const known = (length: number) => {
        const data = bytes(length);
        marks.push(data);
        return data;
      };
      const chunks: [string, Uint8Array][] = Array.from(
        { length: random(5) },
        () => {
          const id = names[random(names.length)];
          const data = known(5 + random(40));
          // This one has a fixed length, and players insist on it.
          return [
            id,
            id === 'bext' ? Buffer.concat([data, Buffer.alloc(602)]) : data,
          ];
        },
      );
      const comment = mark();
      const text = mark();
      const tags: [string, Uint8Array][] = [
        ['LIST', wavInfo([['INAM', 'Artist - Song'], ['ICMT', `${comment}`]])],
        [
          'id3 ',
          id3Tag(3, [
            ['TIT2', id3Text('Artist - Song')],
            ['TCOM', Buffer.concat([Buffer.alloc(1), text])],
          ]),
        ],
      ];
      for (const [at, tag] of tags.entries()) {
        if (!random(3)) continue;
        chunks.splice(random(chunks.length + 1), 0, tag);
        marks.push(at ? text : comment);
      }
      const whole = wavFile(chunks);
      const where: string[] = [];
      let song: Uint8Array = whole;
      if (!random(4)) {
        song = Buffer.concat([song, known(5 + random(30))]);
        where.push('behind RIFF');
      }
      if (!random(4)) {
        // Between two chunks, where no reader would look for it.
        const starts = [12, 36, whole.length];
        const at = starts[random(starts.length)];
        const junk = known(6 + 2 * random(9));
        song = Buffer.concat([song.subarray(0, at), junk, song.subarray(at)]);
        Buffer.from(song.buffer, song.byteOffset).writeUInt32LE(
          whole.length - 8 + junk.length,
          4,
        );
        where.push(`junk at ${at}`);
      }
      const label = `round ${round}: ${chunks.map(([id]) => id)} ${where}`;
      await Deno.writeFile(path, song);
      const change = random(2)
        ? changes[random(2)]
        : { text: { title: ['Other'] } };
      try {
        await writeTags(path, change);
      } catch (error) {
        assert(error instanceof TagWriteRefusedError, `${label}: ${error}`);
        assertEquals(await Deno.readFile(path), new Uint8Array(song), label);
        assert(where.some((name) => name.startsWith('junk')), label);
        continue;
      }
      saved++;
      const file = Buffer.from(await Deno.readFile(path));
      const sound = Buffer.from(wavFile()).subarray(44);
      for (const [n, data] of [sound, ...marks].entries()) {
        assert(file.includes(data), `${label}: lost part ${n}`);
      }
    }
    assert(saved > 250, `${saved} of 400 were saved`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('every byte: a FLAC with unknown bytes in any gap keeps them, or is refused', async () => {
  let state = 20010115;
  const random = (below: number) => {
    state = Math.imul(state ^ state >>> 15, 2246822519) + 0x6d2b79f5 | 0;
    return ((state ^ state >>> 13) >>> 0) % below;
  };
  const flac = Buffer.from(
    await Deno.readFile('tests/fixtures/media/clip.flac'),
  );
  // The marker, the blocks and the frames of the fixture.
  const starts = [4];
  for (let last = false; !last;) {
    const at = starts.at(-1)!;
    last = flac[at] >= 128;
    starts.push(at + 4 + flac.readUIntBE(at + 1, 3));
  }
  const block = (type: number, body: Uint8Array) => {
    const head = Buffer.from([type, 0, 0, 0]);
    head.writeUIntBE(body.length, 1, 3);
    return Buffer.concat([head, body]);
  };
  const dir = await Deno.makeTempDir({ prefix: 'flac-bytes-' });
  const path = `${dir}/song.flac`;
  let saved = 0;
  try {
    for (let round = 0; round < 300; round++) {
      const marks: Uint8Array[] = [];
      const known = () => {
        const data = Buffer.from(
          Array.from({ length: 6 + random(20) }, () => 1 + random(255)),
        );
        marks.push(data);
        return data;
      };
      const where: string[] = [];
      const gap = (name: string) => {
        if (random(8)) return Buffer.alloc(0);
        where.push(name);
        return known();
      };
      const front = random(2)
        ? id3([2, 3, 4][random(3)] as 2 | 3 | 4, 64)
        : null;
      if (front) {
        marks.push(...front.marks);
        gap('empty space').copy(front.bytes, front.bytes.length - 40);
      }
      const end = random(3) ? null : parts.ID3v1();
      if (end) marks.push(...end.marks);
      const song = Buffer.concat([
        gap('start'),
        front?.bytes ?? Buffer.alloc(0),
        gap('before FLAC'),
        flac.subarray(0, starts[1]),
        ...Array.from(
          { length: random(4) },
          () => block([2, 77, 100][random(3)], known()),
        ),
        flac.subarray(starts[1], starts.at(-1)),
        gap('before the sound'),
        flac.subarray(starts.at(-1)),
        end?.bytes ?? Buffer.alloc(0),
      ]);
      const label = `round ${round}: ${where.join(', ') || 'none'}`;
      await Deno.writeFile(path, song);
      try {
        await writeTags(path, changes[random(2)]);
      } catch (error) {
        assert(error instanceof TagWriteRefusedError, `${label}: ${error}`);
        assertEquals(await Deno.readFile(path), new Uint8Array(song), label);
        // The fixture has another title than the tag in front.
        assert(where.length || error.reason === 'tags_disagree', label);
        continue;
      }
      saved++;
      const file = Buffer.from(await Deno.readFile(path));
      for (
        const [n, data] of [flac.subarray(starts.at(-1)), ...marks].entries()
      ) {
        assert(file.includes(data), `${label}: lost part ${n}`);
      }
    }
    assert(saved > 100, `${saved} of 300 were saved`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
