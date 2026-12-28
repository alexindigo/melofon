import { assertEquals, assertNotEquals } from '@std/assert';
import {
  type HouseholdPlayback,
  householdPlaybackKey,
  householdPlaybackLabel,
} from '../web/src/client/now-playing.ts';

Deno.test('household row identity survives fresh metadata but separates players and app users', () => {
  const server = {
    playbackSource: 'server',
    playerId: '1',
  } as HouseholdPlayback;
  const app = {
    playbackSource: 'app',
    user: { id: '1' },
    appPlayerId: '1',
  } as HouseholdPlayback;
  assertEquals(
    householdPlaybackKey(server),
    householdPlaybackKey({ ...server }),
  );
  assertEquals(householdPlaybackKey(app), householdPlaybackKey({ ...app }));
  assertNotEquals(householdPlaybackKey(server), householdPlaybackKey(app));
  assertNotEquals(
    householdPlaybackKey(server),
    householdPlaybackKey({ ...server, playerId: '2' } as HouseholdPlayback),
  );
  assertNotEquals(
    householdPlaybackKey(app),
    householdPlaybackKey({ ...app, user: { id: '2' } } as HouseholdPlayback),
  );
  assertNotEquals(
    householdPlaybackKey(app),
    householdPlaybackKey({ ...app, appPlayerId: '2' } as HouseholdPlayback),
  );
});

Deno.test('household row labels retain the server name and app client name', () => {
  assertEquals(
    householdPlaybackLabel({
      playbackSource: 'server',
      playerName: 'Living room',
    } as HouseholdPlayback),
    'Living room',
  );
  assertEquals(
    householdPlaybackLabel({
      playbackSource: 'app',
      client: 'Phone',
    } as HouseholdPlayback),
    'Phone',
  );
});
