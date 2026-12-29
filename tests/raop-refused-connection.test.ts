import { assertEquals } from '@std/assert';

async function buildProbe(directory: string) {
  const binary = `${directory}/probe_refused_connection`;
  const build = await new Deno.Command('cc', {
    args: [
      '-g',
      '-fsanitize=address',
      '-DHAVE_CONFIG_H',
      '-D_GNU_SOURCE',
      '-Ihelper/raop',
      '-Ihelper/raop/stub',
      '-Ihelper/raop/vendor',
      '-Ihelper/raop/vendor/evrtsp',
      'helper/raop/test/probe_refused_connection.c',
      // Built in, so the sanitizer sees this file and not the library's copy.
      'helper/raop/vendor/evrtsp/rtsp.c',
      '-Lhelper/raop',
      '-lmelofon_raop',
      '-levent',
      `-Wl,-rpath,${Deno.cwd()}/helper/raop`,
      '-o',
      binary,
    ],
  }).output();
  assertEquals(build.code, 0, new TextDecoder().decode(build.stderr));
  return binary;
}

Deno.test('a refused speaker connection is not used after a callback frees it', async (t) => {
  const directory = await Deno.makeTempDir({ prefix: 'raop-refused-' });
  try {
    const binary = await buildProbe(directory);
    for (
      const [callback, waiting] of [
        ['frees', '1'],
        ['frees', '3'],
        ['keeps', '3'],
      ]
    ) {
      await t.step(`${callback}, ${waiting} waiting`, async () => {
        const result = await new Deno.Command(binary, {
          args: [callback, waiting],
        }).output();
        const stderr = new TextDecoder().decode(result.stderr);
        assertEquals(result.code, 0, stderr);
      });
    }
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
