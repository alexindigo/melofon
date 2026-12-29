import { assert, assertEquals, assertStringIncludes } from '@std/assert';

async function buildProbe(directory: string) {
  const binary = `${directory}/probe_fatal`;
  const build = await new Deno.Command('cc', {
    args: [
      '-Ihelper/raop',
      '-Ihelper/raop/stub',
      'helper/raop/test/probe_fatal.c',
      '-Lhelper/raop',
      '-lmelofon_raop',
      '-lavutil',
      '-levent',
      `-Wl,-rpath,${Deno.cwd()}/helper/raop`,
      '-o',
      binary,
    ],
  }).output();
  assertEquals(build.code, 0, new TextDecoder().decode(build.stderr));
  return binary;
}

Deno.test('a fatal native message reaches stderr before the process aborts', async (t) => {
  const directory = await Deno.makeTempDir({ prefix: 'raop-fatal-' });
  try {
    const binary = await buildProbe(directory);
    for (
      const [mode, message] of [
        ['library', 'probe_library_call returned NULL at line 4711'],
        ['standalone', 'probe_library_call returned NULL at line 4711'],
        ['libevent', 'probe libevent assertion'],
        ['ffmpeg', 'probe ffmpeg assertion'],
      ]
    ) {
      await t.step(mode, async () => {
        const result = await new Deno.Command(binary, { args: [mode] })
          .output();
        const stderr = new TextDecoder().decode(result.stderr);
        assertEquals(result.signal, 'SIGABRT', stderr);
        const lines = stderr.split('\n').filter((line) =>
          line.includes(message)
        );
        assertEquals(lines.length, 1, stderr);
        assertStringIncludes(lines[0], 'melofon native fatal: ');
        assert(!stderr.includes('ALLOCATED'), stderr);
        // Ordinary messages belong to the redacting reader, never to stderr.
        if (mode !== 'standalone') assert(!stderr.includes('CANARY'), stderr);
      });
    }
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
