import { assertEquals } from '@std/assert';
import {
  libraryStatsPayload,
  logPayload,
  scanPayload,
} from '../layers/melofon/admin-payloads.ts';
import {
  episodeSummary,
  podcastSummary,
} from '../layers/melofon/browse-payloads.ts';
import { lyricsPayload } from '../layers/melofon/lyrics.ts';
import { me, userPayload } from '../layers/melofon/payloads.ts';
import { instantMs } from '../layers/melofon/time.ts';

const iso = '2000-01-01T01:30:00.123+01:30';
const ms = 946_684_800_123;

Deno.test('instantMs converts ISO instants without losing milliseconds or nulls', () => {
  assertEquals(instantMs(iso), ms);
  assertEquals(instantMs('1970-01-01T00:00:00.000Z'), 0);
  assertEquals(instantMs(null), null);
});

Deno.test('admin payloads convert ISO timestamps and keep existing millisecond values', () => {
  const totals = {
    songs: 1,
    albums: 1,
    artists: 1,
    files: 1,
    sizeBytes: 1234,
    durationMs: 123,
    problems: 0,
    available: true,
    lastScanMode: 'full',
  } as const;
  assertEquals(libraryStatsPayload(null), null);
  assertEquals(
    libraryStatsPayload({
      ...totals,
      lastScanStartedAt: iso,
      lastScanEndedAt: '2000-01-01T00:00:01Z',
    }),
    {
      songCount: 1,
      albumCount: 1,
      artistCount: 1,
      fileCount: 1,
      sizeBytes: 1234,
      durationMs: 123,
      problemCount: 0,
      isAvailable: true,
      lastScanMode: 'full',
      lastScanStartedAtMs: ms,
      lastScanEndedAtMs: ms + 877,
    },
  );

  const scan = { count: 1, folderCount: 1, lastError: null };
  const emptyProgress = {
    phase: null,
    mode: null,
    scope: null,
    librariesDone: null,
    librariesTotal: null,
    filesSeen: null,
    filesRead: null,
    problems: null,
    startedAtMs: null,
    elapsedMs: null,
    queued: null,
  };
  assertEquals(
    scanPayload({
      ...scan,
      scanning: true,
      startedAt: iso,
      filesSeen: 0,
      scope: { libraries: ['music'] },
      queued: {
        mode: 'full',
        scope: { scopes: [{ folder: { libraryId: 'music', path: '' } }] },
      },
      lastScanMs: null,
      lastScanStartedMs: ms,
    }),
    {
      ...scan,
      ...emptyProgress,
      filesSeen: 0,
      scope: { libraries: ['music'], folder: null, scopes: null },
      queued: {
        mode: 'full',
        scope: {
          libraries: null,
          folder: null,
          scopes: [{
            libraries: null,
            folder: { libraryId: 'music', path: '' },
          }],
        },
      },
      isScanning: true,
      startedAtMs: ms,
      lastScanEndedAtMs: null,
      lastScanStartedAtMs: ms,
    },
  );
  assertEquals(
    scanPayload({
      ...scan,
      scanning: false,
      queued: null,
      lastScanMs: ms,
      lastScanStartedMs: null,
    }),
    {
      ...scan,
      ...emptyProgress,
      isScanning: false,
      lastScanEndedAtMs: ms,
      lastScanStartedAtMs: null,
    },
  );

  const record = {
    sequence: 9,
    level: 'info',
    component: 'scan',
    event: 'scan.done',
    message: 'Done',
    fields: {},
  };
  assertEquals(logPayload({ records: [{ ...record, time: iso }], next: 9 }), {
    records: [{ ...record, recordedAtMs: ms }],
    next: 9,
  });
});

Deno.test('account payloads use millisecond instants and preserve null activity', () => {
  const user = {
    id: 'user',
    username: 'user',
    displayName: 'User',
    email: null,
    role: 'user',
  } as const;
  const account = {
    ...user,
    createdAt: iso,
    lastLoginAt: null,
    lastAccessAt: iso,
  };
  assertEquals(
    userPayload(account),
    {
      ...user,
      rights: [],
      createdAtMs: ms,
      lastLoginAtMs: null,
      lastAccessAtMs: ms,
    },
  );
  const session = { id: 'login-id', deviceName: 'Phone' };
  assertEquals(me(account, session), {
    ...user,
    rights: [],
    lastLoginAtMs: null,
    auth: { kind: 'session', sessionId: 'login-id' },
    session,
  });
});

Deno.test('podcast payloads preserve missing instants and convert fractional seconds', () => {
  const channel = {
    id: 'channel',
    feedUrl: 'https://example.test/feed',
    title: null,
    description: null,
    status: 'new',
  } as const;
  assertEquals(podcastSummary({ ...channel, lastRefreshMs: ms }), {
    ...channel,
    lastRefreshedAtMs: ms,
  });
  assertEquals(podcastSummary({ ...channel, lastRefreshMs: null }), {
    ...channel,
    lastRefreshedAtMs: null,
  });

  const episode = {
    id: 'episode',
    title: null,
    description: null,
    status: 'new',
  } as const;
  assertEquals(
    episodeSummary({
      ...episode,
      channelId: channel.id,
      publishDate: iso,
      duration: 1.2346,
      streamId: 'stream-episode',
    }, '/music'),
    {
      ...episode,
      podcastId: channel.id,
      publishedAtMs: ms,
      durationMs: 1235,
      streamUrl: '/music/api/v1/podcast-episodes/episode/stream',
    },
  );
  assertEquals(
    episodeSummary({
      ...episode,
      channelId: channel.id,
      publishDate: null,
      duration: null,
    }, '/music'),
    {
      ...episode,
      podcastId: channel.id,
      publishedAtMs: null,
      durationMs: null,
      streamUrl: null,
    },
  );
  assertEquals(
    episodeSummary({
      ...episode,
      channelId: channel.id,
      publishDate: null,
      duration: 0,
    }, '').durationMs,
    0,
  );
});

Deno.test('lyrics payload preserves milliseconds on lines, vocals and cues', () => {
  const cue = { text: 'Hi', byteStart: 0, byteEnd: 2 };
  const vocal = { agentId: 'lead', text: 'Hi' };
  assertEquals(
    lyricsPayload({
      language: 'en',
      synced: true,
      offset: -25,
      agents: [{ id: 'lead', role: 'main' }],
      lines: [{
        text: 'Hi',
        start: 0,
        end: 750,
        cues: [{ ...cue, start: 0, end: 750 }],
        vocals: [{
          ...vocal,
          start: 50,
          end: 700,
          cues: [{ ...cue, start: 50 }],
        }],
      }],
    }),
    {
      language: 'en',
      isSynced: true,
      offsetMs: -25,
      artist: null,
      title: null,
      kind: null,
      agents: [{ id: 'lead', role: 'main', name: null }],
      lines: [{
        text: 'Hi',
        startMs: 0,
        endMs: 750,
        cues: [{ ...cue, startMs: 0, endMs: 750 }],
        vocals: [{
          ...vocal,
          startMs: 50,
          endMs: 700,
          cues: [{ ...cue, startMs: 50, endMs: null }],
        }],
      }],
    },
  );
  assertEquals(
    lyricsPayload({ language: 'en', synced: false, lines: [{ text: 'Hi' }] }),
    {
      language: 'en',
      isSynced: false,
      offsetMs: null,
      artist: null,
      title: null,
      kind: null,
      agents: null,
      lines: [{
        text: 'Hi',
        startMs: null,
        endMs: null,
        cues: null,
        vocals: null,
      }],
    },
  );
});
