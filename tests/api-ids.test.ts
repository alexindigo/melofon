import { assertEquals } from '@std/assert';
import { decodeNumericId, nullableWireId } from '#melofon/ids.ts';
import { speakerPayload } from '#melofon/speakers.ts';
import type { SpeakerListEntry } from '#melofon/types.ts';

Deno.test('numeric core IDs decode only from their exact string wire form', () => {
  assertEquals(decodeNumericId('2'), 2);
  assertEquals(decodeNumericId('9007199254740991'), Number.MAX_SAFE_INTEGER);
  for (
    const id of [2, null, '', '0', '02', '-2', '2e0', '2\n', '9007199254740992']
  ) {
    assertEquals(decodeNumericId(id), undefined);
  }
});

Deno.test('nullable ID projection preserves null and projects a speaker owner', () => {
  assertEquals(nullableWireId(null), null);
  assertEquals(nullableWireId(2), '2');
  const ignored = {
    id: 'a',
    ignored: true,
    adopted: false,
    discovered: false,
  } as const;
  assertEquals(speakerPayload(ignored), ignored);
  const selected = { id: 'a', playerId: 2 } as SpeakerListEntry;
  assertEquals<unknown>(speakerPayload(selected), { id: 'a', playerId: '2' });
});
