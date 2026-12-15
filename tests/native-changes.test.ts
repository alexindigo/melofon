// tests/native-changes.test.ts — the native-test gate decision over a
// git-status result (tests/helpers/native-changes.ts), with literal inputs.
import { assertEquals } from '@std/assert';
import {
  nativeChanged,
  resolveNativeChanged,
  stagedNativeChanged,
} from './helpers/native-changes.ts';

Deno.test('native gate: git succeeds with empty output → skip native tests', () => {
  assertEquals(nativeChanged({ ok: true, stdout: '' }), false);
});

Deno.test('native gate: git reports a helper/raop change → run native tests', () => {
  assertEquals(
    nativeChanged({ ok: true, stdout: ' M helper/raop/player.c\n' }),
    true,
  );
});

Deno.test('native gate: git reports only another path → skip native tests', () => {
  assertEquals(
    nativeChanged({ ok: true, stdout: ' M src/player.ts\n' }),
    false,
  );
});

Deno.test('native gate: git fails → run native tests', () => {
  assertEquals(nativeChanged({ ok: false, stdout: '' }), true);
});

Deno.test('native gate: prepared runner requires native tests even in a clean checkout', () => {
  assertEquals(nativeChanged({ ok: true, stdout: '' }, true), true);
  assertEquals(
    nativeChanged({ ok: true, stdout: ' M src/player.ts\n' }, true),
    true,
  );
});

Deno.test('staged native gate: reads staged paths and fails open', () => {
  for (
    const [ok, stdout, required, expected] of [
      [true, 'helper/raop/player.c\n', false, true],
      [true, 'src/player.ts\n', false, false],
      [true, '', false, false],
      [false, '', false, true],
      [true, 'src/player.ts\n', true, true],
      [true, 'src/path\nhelper/raop/is-part-of-that-name\0', false, false],
      [true, 'src/player.ts\0helper/raop/player.c\0', false, true],
    ] as const
  ) {
    assertEquals(stagedNativeChanged({ ok, stdout }, required), expected);
  }
});

Deno.test('staged native gate: reads NUL-delimited paths containing tabs', () => {
  assertEquals(
    stagedNativeChanged({
      ok: true,
      stdout: 'src/player.ts\0helper/raop/player\tname.c\0',
    }),
    true,
  );
});

Deno.test('native gate: staged mode consults only the staged Git result', async () => {
  const dirty = () =>
    Promise.resolve({ ok: true, stdout: ' M helper/raop/player.c\n' });
  const staged = () => Promise.resolve({ ok: true, stdout: 'README.md\n' });
  assertEquals(
    await resolveNativeChanged({ MELOFON_CHANGED: 'staged' }, dirty, staged),
    false,
  );
  assertEquals(await resolveNativeChanged({}, dirty, staged), true);
  assertEquals(
    await resolveNativeChanged(
      { MELOFON_CHANGED: 'staged', MELOFON_NATIVE_TESTS: '1' },
      dirty,
      staged,
    ),
    true,
  );
});
