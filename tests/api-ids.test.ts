import { assertEquals } from '@std/assert';
import { decodeNumericId, nullableWireId } from '#melofon/ids.ts';
import { speakerPayload } from '#melofon/speakers.ts';
import type { SpeakerView } from '#melofon/types.ts';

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
  const selected: SpeakerView = {
    id: 'a',
    name: 'Kitchen',
    protocol: 'AirPlay',
    adopted: true,
    discovered: false,
    selected: true,
    playerId: 2,
    linked: true,
    volume: 25,
    connectionStrategy: 'melofon',
    abilities: null,
    state: {
      connection: 'disconnected',
      authentication: 'none',
      preparation: { state: 'ready', targetRevision: 1, expiresAt: 1234 },
    },
  };
  assertEquals(speakerPayload(selected), {
    ...selected,
    playerId: '2',
    state: {
      ...selected.state,
      preparation: { state: 'ready', targetRevision: 1, expiresAtMs: 1234 },
    },
  });
});
