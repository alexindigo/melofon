import { assertEquals } from '@std/assert';
import {
  createLyrics,
  currentCue,
  currentLine,
  lyricFragments,
  type LyricsVariant,
  preferredLyrics,
} from '../web/src/client/lyrics.ts';
import { createNowPlaying } from '../web/src/client/now-playing.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

const cue = {
  text: 'He',
  startMs: 1000,
  endMs: 1200,
  byteStart: 0,
  byteEnd: 1,
};
const synced: LyricsVariant = {
  language: 'en',
  isSynced: true,
  offsetMs: 100,
  title: null,
  artist: null,
  kind: 'main',
  agents: [{ id: 'v1', role: 'voice', name: 'Voice 1' }],
  lines: [
    {
      text: 'Here',
      startMs: 1000,
      endMs: 2000,
      cues: [cue],
      vocals: [{
        agentId: 'v1',
        startMs: 1000,
        endMs: 1200,
        text: 'He',
        cues: [cue],
      }],
    },
    { text: 'Again', startMs: 3000, endMs: null, cues: null, vocals: null },
  ],
};
const plain = { ...synced, isSynced: false };

Deno.test('Web lyrics select synced main, fall back to plain, and apply line and cue timing', () => {
  assertEquals(
    preferredLyrics([plain, { ...synced, kind: 'translation' }, synced]),
    2,
  );
  assertEquals(preferredLyrics([plain]), 0);
  assertEquals(currentLine(plain, 3000), -1);
  assertEquals(currentLine(synced, 899), -1);
  assertEquals(currentLine(synced, 900), 0);
  assertEquals(currentLine(synced, 1900), -1);
  assertEquals(currentLine(synced, 2900), 1);
  assertEquals(currentCue([cue], 1199), 0);
  assertEquals(currentCue([cue], 1200), -1);
});

Deno.test('Web lyrics preserve untimed words and split cues at UTF-8 byte offsets', () => {
  assertEquals(
    lyricFragments('♪ Hé 🌍 end', [
      { ...cue, text: 'Hé', byteStart: 4, byteEnd: 6 },
      { ...cue, text: '🌍', byteStart: 8, byteEnd: 11 },
    ]),
    [
      { text: '♪ ', cue: null },
      { text: 'Hé', cue: 0 },
      { text: ' ', cue: null },
      { text: '🌍', cue: 1 },
      { text: ' end', cue: null },
    ],
  );
});

Deno.test('Web lyrics fence song switches and preserve full vocal and variant data', async () => {
  const fixture = playbackFixture();
  const lyrics = createLyrics(fixture);
  const old = lyrics.show('one');
  const earlier = fixture.take('/songs/one/lyrics');
  const now = lyrics.show('two');
  fixture.take('/songs/two/lyrics').reply({ lyrics: [plain, synced] });
  await now;
  earlier.reply({ lyrics: [] });
  await old;
  assertEquals(lyrics.state.variants, [plain, synced]);
  assertEquals(lyrics.state.selected, 1);
  lyrics.select(0);
  assertEquals(lyrics.state.selected, 0);
});

Deno.test('Web household now playing reads on visibility, invalidation and reconnect only', async () => {
  const fixture = playbackFixture();
  const nowPlaying = createNowPlaying(fixture);
  fixture.reconnect();
  assertEquals(fixture.calls.length, 0);
  const start = nowPlaying.show(true);
  fixture.take('/now-playing').reply({
    nowPlaying: [{ playbackSource: 'server', playerId: 'home' }],
  });
  await start;
  assertEquals(nowPlaying.state.entries.length, 1);
  fixture.change({ 'now-playing': { ids: '*', aspects: [] } });
  fixture.take('/now-playing').reply({ nowPlaying: [] });
  await settled();
  assertEquals(nowPlaying.state.entries.length, 0);
  fixture.reconnect();
  const stale = fixture.take('/now-playing');
  nowPlaying.show(false);
  stale.reply({ nowPlaying: [{ playbackSource: 'app' }] });
  await settled();
  assertEquals(nowPlaying.state.entries.length, 0);
});
