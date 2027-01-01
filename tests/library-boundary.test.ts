// Files of the libraries are reached through src/library-files.ts alone.
import { assertEquals } from '@std/assert';

const DIRECT = [
  /\bDeno\.(open|readFile|readTextFile|stat|lstat|readDir|realPath)(Sync)?\(/g,
  /\bDemuxer\.open\(path/g,
  /\bparseFile\(/g,
];
const NODE = /(?<![.\w])(stat|access|open|statfs)\(/g;
/** The calls which have a place in the lanes. */
const IN_LANES =
  /\blibraryCall\([^=;]*=>\s*(\{\s*for await \(const \w+ of )?(Deno\.\w+|\w+)\(/g;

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
    'src/file-receive.ts',
    'src/hls-cache.ts',
    'src/image-files.ts',
    'src/layers.ts',
    'src/lookups/host.ts',
    'src/lookups/manifest.ts',
    'src/lookups/net.ts',
    'src/podcast-files.ts',
    'src/radio-artwork.ts',
    'src/store/engine.ts',
    'src/web-assets.ts',
  ],
  'a folder which is no library yet': ['src/libraries.ts'],
  'moved files, which the next step brings here': [
    'src/file-names.ts',
    'src/name-suggestions.ts',
    'src/relocate.ts',
  ],
  'a worker, with a main thread and threads of its own': [
    'src/scan-tags-worker.ts',
  ],
  'tag fixes, cleanup, accepted pictures and uploads: not moved yet': [
    'src/cleanup-session.ts',
    'src/cleanup.ts',
    'src/field-fixes.ts',
    'src/flac-account.ts',
    'src/flac-parts.ts',
    'src/images.ts',
    'src/library-upload.ts',
    'src/mp3-account.ts',
    'src/mp3-parts.ts',
    'src/proposal-check.ts',
    'src/save-check.ts',
    'src/tag-structure.ts',
    'src/tags.ts',
    'src/unify.ts',
    'src/wav-account.ts',
    'src/wav-parts.ts',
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

Deno.test('only known places reach files directly', async () => {
  const found: string[] = [];
  for (const folder of ['src', 'layers']) {
    for await (const path of sources(folder)) {
      if (directCalls(await Deno.readTextFile(path)).length) found.push(path);
    }
  }
  assertEquals(found.sort(), Object.values(REASONS).flat().sort());
});
