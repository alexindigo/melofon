import { assert, assertEquals } from '@std/assert';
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
  assertEquals(speakerPayload(ignored), {
    id: 'a',
    isIgnored: true,
    isAdopted: false,
    isDiscovered: false,
  });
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
      authentication: 'pin_required',
      preparation: { state: 'ready', targetRevision: 1, expiresAt: 1234 },
    },
  };
  assertEquals(speakerPayload(selected), {
    id: 'a',
    name: 'Kitchen',
    protocol: 'airplay',
    isAdopted: true,
    isDiscovered: false,
    isSelected: true,
    playerId: '2',
    isLinked: true,
    volume: 25,
    abilities: null,
    isIgnored: false,
    address: null,
    port: null,
    model: null,
    state: {
      connection: 'disconnected',
      error: null,
      preparation: {
        state: 'ready',
        targetRevision: 1,
        expiresAtMs: 1234,
        source: null,
        error: null,
      },
    },
    airplay: {
      connectionStrategy: 'melofon',
      authentication: 'pinRequired',
      pairing: null,
    },
  });
  const unknownProtocol = speakerPayload({
    ...selected,
    protocol: 'anotherProtocol',
  });
  assert('airplay' in unknownProtocol);
  assertEquals(unknownProtocol.airplay, null);
  const passwordProtected = speakerPayload({
    ...selected,
    state: { ...selected.state, authentication: 'password_required' },
  });
  assert('airplay' in passwordProtected);
  assertEquals(passwordProtected.airplay?.authentication, 'passwordRequired');
});
