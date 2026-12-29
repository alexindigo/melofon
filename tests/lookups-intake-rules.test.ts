import { assertEquals } from '@std/assert';
import {
  capabilitiesFor,
  forgottenResults,
  meetsRequirements,
  permitted,
} from '../src/lookups/intake.ts';
import { parseManifest } from '../src/lookups/manifest.ts';
import { mayStillHaveLyrics } from '../src/lyrics.ts';
import type {
  ArtistFacts,
  TrackFacts,
} from '../src/lookups/reference-facts.ts';
import { sourceManifest, TYPES } from './helpers/lookup-library.ts';

const settings = (enabled: boolean, hosts: string[]) => ({
  enabled,
  hosts,
  settings: {},
});

Deno.test('a source may work when it is switched on and has a host if it needs one', () => {
  const offline = parseManifest(sourceManifest(), 'offline');
  const online = parseManifest(
    sourceManifest({ network: { hosts: ['a.test'], ratePerMinute: 1 } }),
    'online',
  );
  assertEquals(permitted(offline, settings(true, [])), true);
  assertEquals(permitted(offline, settings(false, [])), false);
  assertEquals(permitted(online, settings(true, [])), false);
  assertEquals(permitted(online, settings(true, ['a.test'])), true);
  assertEquals(permitted(online, undefined), false);
  assertEquals(permitted(undefined, settings(true, ['a.test'])), false);
});

Deno.test('a source is asked for the types it takes, never for reference facts', () => {
  const manifest = parseManifest(
    sourceManifest({
      capabilities: [...TYPES.slice(1), {
        id: 'similar',
        accepts: 'artist',
        provides: ['artist.similar'],
        requires: [],
      }],
    }),
    'fixture',
  );
  const ids = (type: 'album' | 'artist' | 'song') =>
    capabilitiesFor(manifest, type).map(({ id }) => id);
  assertEquals([ids('album'), ids('artist'), ids('song')], [
    [],
    ['photo'],
    ['words'],
  ]);
  assertEquals(capabilitiesFor(undefined, 'song'), []);
});

Deno.test('an item needs every ID which a capability requires', () => {
  const artist: ArtistFacts = {
    contract: 1,
    type: 'artist',
    id: 'a',
    name: 'Ann',
    ids: { mbid: '1' },
    albums: [],
  };
  const track: TrackFacts = {
    contract: 1,
    type: 'track',
    id: 's',
    title: null,
    artist: null,
    album: null,
    durationMs: null,
    ids: { isrc: '2' },
    artistIds: { mbid: '1' },
  };
  const met = (facts: ArtistFacts | TrackFacts, ...requires: string[]) =>
    meetsRequirements({ requires }, facts);
  assertEquals(met(artist), true);
  assertEquals(met(artist, 'artist.id.mbid'), true);
  assertEquals(met(artist, 'artist.id.discogs'), false);
  assertEquals(met(artist, 'track.id.mbid'), false);
  assertEquals(met(track, 'track.id.isrc', 'artist.id.mbid'), true);
  assertEquals(met(track, 'track.id.isrc', 'track.id.mbid'), false);
  assertEquals(met(track, 'track.title'), false);
});

Deno.test('which earlier results of a source still count', () => {
  const current = { plugin: 'a', version: '2', configuration: 'x' };
  assertEquals(forgottenResults(undefined, current), 'nothing');
  assertEquals(forgottenResults({ ...current, owes: false }, current), null);
  assertEquals(
    forgottenResults({ ...current, owes: true }, current),
    'nothing',
  );
  assertEquals(
    forgottenResults({ ...current, configuration: '', owes: true }, current),
    'failures',
  );
  assertEquals(
    forgottenResults({ ...current, version: '1', owes: false }, current),
    'answers',
  );
});

Deno.test('known lyrics count as long as what may hold them cannot be read', () => {
  const path = '/music/Album/song.mp3';
  const beside = { path, hasLyrics: true, hasEmbeddedLyrics: false };
  const embedded = { path, hasLyrics: true, hasEmbeddedLyrics: true };
  const none = { path, hasLyrics: false, hasEmbeddedLyrics: false };
  assertEquals(mayStillHaveLyrics(embedded, []), false);
  assertEquals(mayStillHaveLyrics(embedded, [path]), true);
  assertEquals(mayStillHaveLyrics(beside, [path]), false);
  assertEquals(mayStillHaveLyrics(beside, ['/music/Album']), true);
  assertEquals(mayStillHaveLyrics(beside, ['/music/Album/song.lrc']), true);
  assertEquals(mayStillHaveLyrics(none, [path, '/music/Album']), false);
});
