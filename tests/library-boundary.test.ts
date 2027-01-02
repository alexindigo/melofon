// Files of the libraries are reached through src/library-files.ts alone.
import { assertEquals } from '@std/assert';

const DIRECT = [
  /\bDeno\.(open|readFile|readTextFile|stat|lstat|readDir|realPath|writeFile|writeTextFile|copyFile|rename|remove|link|symlink|mkdir|chmod|chown|utime|truncate)(Sync)?\(/g,
  /\bDemuxer\.open\(path/g,
  /\bparseFile\(/g,
];
const NODE =
  /(?<![.\w])(stat|access|open|statfs|link|unlink|mkdir|rmdir|rename|chmod)\(/g;
/** The calls which have a place in the lanes. */
const IN_LANES =
  /\b(?:libraryCall|openingLibraryCall)\([^=;]*=>\s*(\{\s*for await \(const \w+ of )?(Deno\.\w+|\w+)\(/g;

export function directCalls(source: string): string[] {
  const fromNode = /from 'node:fs\/promises'/.test(source);
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    .replace(IN_LANES, '');
  return [...DIRECT, ...fromNode ? [NODE] : []].flatMap((call) =>
    code.match(call) ?? []
  );
}
/** Files with direct calls, by the reason why they may have them. */
const REASONS: Record<string, string[]> = {
  'the owner of these calls': ['src/library-files.ts', 'src/media.ts'],
  'the data folder, or files of Melofon': [
    'src/artwork-cache.ts',
    'src/boots/airplay.ts',
    'src/boots/raop-ffi.ts',
    'src/cleanup-staging.ts',
    'src/config.ts',
    'src/hls-cache.ts',
    'src/image-files.ts',
    'src/layers.ts',
    'src/lookups/host.ts',
    'src/lookups/manifest.ts',
    'src/lookups/net.ts',
    'src/podcast-files.ts',
    'src/podcasts.ts',
    'src/radio-artwork.ts',
    'src/save-check.ts',
    'src/store/engine.ts',
    'src/web-assets.ts',
  ],
  'a folder which is no library yet': ['src/libraries.ts'],
  'a worker, with a main thread and threads of its own': [
    'src/scan-tags-worker.ts',
  ],
};
async function* sources(folder: string): AsyncGenerator<string> {
  for await (const { name, isDirectory } of Deno.readDir(folder)) {
    const path = `${folder}/${name}`;
    if (isDirectory) yield* sources(path);
    else if (name.endsWith('.ts')) yield path;
  }
}

Deno.test('direct calls are found, whatever stands around them', () => {
  assertEquals(
    directCalls(`
      import { stat } from 'node:fs/promises';
      // Deno.open(path)
      /** Deno.stat(path) */
      using file = await Deno.open(path, { read: true });
      const facts = await stat(path, { bigint: true });
      for await (const entry of Deno.readDir(dir)) entries.push(entry);
      file.stat(); signal.open(); cache.open(limit); openLibraryFile(path);
      Demuxer.open(Buffer.from(bytes)); Demuxer.open(path, options);
    `),
    ['Deno.open(', 'Deno.readDir(', 'Demuxer.open(path', 'stat('],
  );
  assertEquals(
    directCalls(`
      const look = () => libraryCall(path, () => stat(path, { bigint: true }));
      await libraryCall(root, () => Deno.lstat(join(root, path)));
      return await libraryCall(root, async () => {
        for await (const _entry of Deno.readDir(root)) return true;
      });
      open(url);
    `),
    [],
    'they have a place in the lanes, or are no files',
  );
});

/** They give files other names, so each of their calls belongs to one life of a
 * library: they have `LibraryFiles`, and nothing that takes only a path. */
const BOUND = [
  'src/file-names.ts',
  'src/name-suggestions.ts',
  'src/relocate.ts',
];
const WITHOUT_A_PATH = [
  'LibraryFile',
  'LibraryFiles',
  'LibraryGoneError',
  'lifeOf',
  'unlessEnded',
  'withFiles',
];
export function callsByPath(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  const names = (file: string) =>
    [...code.matchAll(
      new RegExp(`import (?:type )?\\{([^}]*)\\} from '[^']*${file}'`, 'g'),
    )].flatMap(([, list]) =>
      list.split(',').map((name) => name.replace(/\btype\b/, '').trim())
    ).filter(Boolean);
  return [
    ...names('library-files\\.ts').filter((name) =>
      !WITHOUT_A_PATH.includes(name)
    ),
    ...names('(?:lyrics|libraries)\\.ts').filter((name) =>
      !['isLyricsSidecar', 'sidecarsAmong'].includes(name)
    ),
    ...names('node:fs(?:/promises)?').filter((name) => name !== 'constants'),
    ...code.match(/\bDeno\.(?!(?:uid|errors)\b)[a-z]\w*/g) ?? [],
  ];
}

Deno.test('what takes only a path is found', () => {
  assertEquals(
    callsByPath(`
      import { constants } from 'node:fs';
      import { link } from 'node:fs/promises';
      import { type LibraryFiles, libraryCall } from './library-files.ts';
      import { lyricsSidecars, sidecarsAmong } from './lyrics.ts';
      import { inLibrary } from './libraries.ts';
      // Deno.open(path)
      const look = (info: Deno.FileInfo) => Deno.uid() || Deno.lstat;
    `),
    ['libraryCall', 'lyricsSidecars', 'inLibrary', 'link', 'Deno.lstat'],
  );
});

Deno.test('who moves files has nothing that takes only a path', async () => {
  for (const path of BOUND) {
    assertEquals(callsByPath(await Deno.readTextFile(path)), [], path);
  }
});

Deno.test('only known places reach files directly', async () => {
  const found: string[] = [];
  for (const folder of ['src', 'layers']) {
    for await (const path of sources(folder)) {
      if (directCalls(await Deno.readTextFile(path)).length) found.push(path);
    }
  }
  assertEquals(found.sort(), Object.values(REASONS).flat().sort());
});

Deno.test("no library file is opened by Node's open: its writes run on the main thread", async () => {
  const found: string[] = [];
  for await (const path of sources('src')) {
    const code = await Deno.readTextFile(path);
    if (
      /import \{[^}]*\bopen\b[^}]*\} from 'node:fs\/promises'|\bfs\.open\(/
        .test(code)
    ) found.push(path);
  }
  // The image of a hat, in the data folder.
  assertEquals(found, ['src/image-files.ts']);
});
