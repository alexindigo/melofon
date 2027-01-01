import { assertEquals, assertThrows } from '@std/assert';
import { assertHoldFits, LIBRARY_KEEPS_MS } from './helpers/native-hold.ts';

type Receiver = Parameters<typeof assertHoldFits>[0];
const receiver = (nowMs: number, connectedAtMs?: number) =>
  ({
    nowMs: () => nowMs,
    sessions: connectedAtMs === undefined
      ? []
      : [{ wire: [{ kind: 'record', atMs: connectedAtMs }] }],
  }) as unknown as Receiver;

Deno.test('a hold fits as long as the library keeps its packets', () => {
  assertHoldFits(receiver(LIBRARY_KEEPS_MS, 0));
  assertThrows(
    () => assertHoldFits(receiver(21_000, 3000)),
    Error,
    'held for 18.0 s, the library keeps 8 s',
  );
  assertThrows(
    () => assertHoldFits(receiver(LIBRARY_KEEPS_MS + 1, 0)),
    Error,
    'the library keeps 8 s',
  );
  assertThrows(
    () => assertHoldFits(receiver(3000)),
    Error,
    'the speaker was never connected',
  );
});

Deno.test('the length of a hold follows the native library', async () => {
  const number = async (path: string, name: string) => {
    const text = await Deno.readTextFile(
      new URL(`../helper/raop/${path}`, import.meta.url),
    );
    return Number(new RegExp(`#define ${name}\\s+(\\d+)`).exec(text)?.[1]);
  };
  const packets = await number(
    'vendor/outputs/raop.c',
    'RAOP_PACKET_BUFFER_SIZE',
  );
  const frames = await number('alac.h', 'RAOP_SAMPLES_PER_PACKET');
  assertEquals(LIBRARY_KEEPS_MS, packets * frames * 1000 / 44100);
});
