import { assertEquals, assertThrows } from '@std/assert';
import {
  createSpeakers,
  joinedRooms,
  pairingProgress,
  speakerRecovery,
  validPin,
  visibleSpeaker,
} from '../web/src/client/speakers.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type { Speaker, SpeakerPairing } from '../web/src/protocol/types.ts';
import {
  playbackFixture,
  settled,
  testPlayer,
} from './helpers/web-playback.ts';

const entry = '/speakers/room';
const inventory = '/speakers?includeIgnored=true';
function pairing(
  state: SpeakerPairing['state'],
  error: SpeakerPairing['error'] = null,
): SpeakerPairing {
  return { state, error, isSaved: false };
}
function speaker(active: SpeakerPairing | null = null): Speaker {
  return {
    id: 'room',
    name: 'Living room',
    protocol: 'airplay',
    playerId: 'old',
    volume: 31,
    isLinked: false,
    airplay: {
      authentication: 'none',
      connectionStrategy: 'melofon',
      pairing: active,
    },
    abilities: { isVolumeSupported: true },
  } as Speaker;
}

async function setup(transferPrecondition = false) {
  const fixture = playbackFixture();
  const refreshed: (readonly string[])[] = [];
  const speakers = createSpeakers({
    ...fixture,
    featureAvailable: (name) =>
      name === 'speaker-transfer-precondition' && transferPrecondition,
    refreshPlayers(ids) {
      refreshed.push(ids);
      return Promise.resolve();
    },
  });
  const started = speakers.show(true);
  fixture.take(inventory).reply({ speakers: [speaker()] });
  await started;
  return { ...fixture, speakers, refreshed };
}

Deno.test('Web speaker detail reads an identity-only answer as a missing speaker', () => {
  const visible = speaker();
  assertEquals(visibleSpeaker(visible), visible);
  const error = assertThrows(
    () =>
      visibleSpeaker({
        id: 'room',
        isIgnored: true,
        isAdopted: false,
        isDiscovered: false,
      }),
    ApiError,
    'Speaker not found',
  );
  assertEquals([error.status, error.code], [404, 'not_found']);
});

Deno.test('Web speakers join membership, confirm exclusive transfer, refresh both owners', async () => {
  const { speakers, refreshed, take, calls } = await setup();
  const member = { id: 'room', name: 'Living room', isLinked: true };
  assertEquals(
    joinedRooms(testPlayer({ speakers: [member] }), speakers.state.entries),
    [{ member, speaker: speaker() }],
  );
  const check = speakers.attach('home', 'room');
  take(entry).reply({ speaker: speaker() });
  assertEquals(await check, { transferFrom: 'old' });
  assertEquals(calls.length, 0);
  const changedOwner = speakers.attach('home', 'room', 'old');
  take(entry).reply({ speaker: { ...speaker(), playerId: 'new' } });
  assertEquals(await changedOwner, { transferFrom: 'new' });
  assertEquals(calls.length, 0);
  const transfer = speakers.attach('home', 'room', 'old');
  take(entry).reply({ speaker: speaker() });
  await settled();
  const write = take(`/players/home${entry}`, 'PUT');
  assertEquals(write.options.body, undefined);
  write.reply({ speaker: member });
  await settled();
  take(inventory).reply({ speakers: [{ ...speaker(), playerId: 'home' }] });
  await transfer;
  assertEquals(refreshed, [['home', 'old']]);
});

Deno.test('Web transfer sends only the confirmed owner and does not replay on conflict', async () => {
  const { speakers, refreshed, take, calls } = await setup(true);
  const membership = `/players/home${entry}`;
  const check = speakers.attach('home', 'room');
  take(entry).reply({ speaker: speaker() });
  assertEquals(await check, { transferFrom: 'old' });
  assertEquals(calls.length, 0);

  const transfer = speakers.attach('home', 'room', 'old');
  const write = take(membership, 'PUT');
  assertEquals(write.options.body, { expectedOwner: 'old' });
  write.reject(
    new ApiError(409, {
      code: 'speaker_owner_conflict',
      message: 'Speaker owner has changed',
      details: { owner: null },
    }),
  );
  await settled();
  const unassigned = { ...speaker(), playerId: null };
  take(inventory).reply({ speakers: [unassigned] });
  assertEquals(await transfer, { transferFrom: null });
  assertEquals(refreshed, [['home', 'old']]);
  assertEquals(calls.length, 0);

  const confirmed = speakers.attach('home', 'room', null);
  const next = take(membership, 'PUT');
  assertEquals(next.options.body, { expectedOwner: null });
  next.reply({});
  await settled();
  take(inventory).reply({ speakers: [{ ...speaker(), playerId: 'home' }] });
  await confirmed;
});

Deno.test('Web room writes honor abilities, preserve link intent, and expose retryable room errors', async () => {
  const { speakers, take, change } = await setup();
  const link = speakers.link('old', 'room', true);
  const linkCall = take(`/players/old${entry}`, 'PATCH');
  assertEquals(linkCall.options.body, { isLinked: true });
  linkCall.reply({});
  await settled();
  take(inventory).reply({ speakers: [speaker()] });
  await link;
  const set = speakers.setVolume('room', 32.2);
  const write = take(`${entry}/volume`, 'PUT');
  assertEquals(write.options.body, { volume: 32 });
  write.reject(
    new ApiError(409, { code: 'speaker_busy', message: 'Room is busy' }),
  );
  await settled();
  take(inventory).reply({ speakers: [speaker()] });
  await set;
  assertEquals(speakers.state.roomErrors.room, {
    code: 'speaker_busy',
    message: 'Room is busy',
  });
  const retry = speakers.speakerAction('room', 'retry');
  take(`${entry}/retry`, 'POST').reply({});
  await settled();
  take(inventory).reply({ speakers: [speaker()] });
  await retry;
  assertEquals(speakers.state.roomErrors.room, undefined);
  change({ speakers: { ids: '*', aspects: [] } });
  const room = speaker();
  room.abilities!.isVolumeSupported = false;
  take(inventory).reply({ speakers: [room] });
  await settled();
  assertEquals(speakers.setVolume('room', 10), undefined);
});

Deno.test('Web pairing stays live while closed; preserves leading zeros, temporary success and server timeout', async () => {
  const { speakers, take, calls, change } = await setup();
  const prompt = speakers.showPairing('room');
  take(entry).reply({ speaker: speaker() });
  await prompt;
  const start = speakers.startPairing();
  take(`${entry}/pair`, 'POST').reply({ pairing: pairing('preparing') });
  await settled();
  assertEquals(
    speakers.state.pairingSpeaker?.airplay?.pairing?.state,
    'preparing',
  );
  take(entry).reply({ speaker: speaker(pairing('preparing')) });
  await start;
  speakers.closePairing();
  assertEquals(calls.length, 0);
  change({ speakers: { ids: ['room'], aspects: [] } });
  take(inventory).reply({ speakers: [speaker(pairing('awaitingPin'))] });
  take(entry).reply({ speaker: speaker(pairing('awaitingPin')) });
  await settled();
  const open = speakers.showPairing('room');
  assertEquals(speakers.state.checkingPairing, true);
  await speakers.submitPin('0042');
  assertEquals(calls.length, 1);
  assertEquals(
    speakers.state.pairingSpeaker?.airplay?.pairing?.state,
    'awaitingPin',
  );
  take(entry).reply({ speaker: speaker(pairing('awaitingPin')) });
  await open;
  assertEquals(speakers.state.checkingPairing, false);
  await speakers.submitPin('42');
  assertEquals(calls.length, 0);
  const submit = speakers.submitPin('0042');
  const pin = take(`${entry}/pin`, 'POST');
  assertEquals(pin.options.body, { pin: '0042' });
  pin.reply({ pairing: pairing('pairing') });
  await settled();
  assertEquals(
    speakers.state.pairingSpeaker?.airplay?.pairing?.state,
    'pairing',
  );
  take(entry).reply({ speaker: speaker(pairing('complete')) });
  await submit;
  assertEquals(
    speakers.state.pairingSpeaker?.airplay?.pairing,
    pairing('complete'),
  );
  const again = speakers.startPairing();
  take(`${entry}/pair`, 'POST').reply({ pairing: pairing('preparing') });
  await settled();
  const timeout = { code: 'pairing_timeout', message: 'Pairing timed out' };
  take(entry).reply({ speaker: speaker(pairing('failed', timeout)) });
  await again;
  assertEquals(
    speakers.state.pairingSpeaker?.airplay?.pairing,
    pairing('failed', timeout),
  );
});

Deno.test('Web speaker recovery chooses the active challenge and describes terminal pairing states', () => {
  const room = speaker();
  assertEquals(speakerRecovery(undefined), null);
  assertEquals(speakerRecovery(room), 'retry');
  room.airplay!.authentication = 'passwordRequired';
  assertEquals(speakerRecovery(room), 'password');
  assertEquals(speakerRecovery(speaker(pairing('awaitingPin'))), 'pin');
  assertEquals(validPin('0042'), true);
  for (const pin of ['42', '04212', '00 4', '１２３４']) {
    assertEquals(validPin(pin), false);
  }
  assertEquals(
    pairingProgress(speaker(pairing('complete'))).includes('Adopt the speaker'),
    true,
  );
  assertEquals(
    pairingProgress(
      speaker(pairing('failed', { code: 'pairing_timeout', message: '' })),
    ).includes('timed out'),
    true,
  );
});
