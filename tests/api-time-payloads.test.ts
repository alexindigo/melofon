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
import { userPayload } from '../layers/melofon/payloads.ts';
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
    { ...totals, lastScanStartedAtMs: ms, lastScanEndedAtMs: ms + 877 },
  );

  const scan = { scanning: true, count: 1, folderCount: 1, lastError: null };
  assertEquals(
    scanPayload({
      ...scan,
      startedAt: iso,
      lastScanMs: null,
      lastScanStartedMs: ms,
    }),
    {
      ...scan,
      startedAtMs: ms,
      lastScanEndedAtMs: null,
      lastScanStartedAtMs: ms,
    },
  );
  assertEquals(
    scanPayload({
      ...scan,
      lastScanMs: ms,
      lastScanStartedMs: null,
    }),
    {
      ...scan,
      startedAtMs: undefined,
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

Deno.test('user payload exposes millisecond instants and preserves null activity', () => {
  const user = {
    id: 'user',
    username: 'user',
    displayName: 'User',
    email: null,
    role: 'user',
  } as const;
  assertEquals(
    userPayload({
      ...user,
      createdAt: iso,
      lastLoginAt: null,
      lastAccessAt: iso,
    }),
    {
      ...user,
      createdAtMs: ms,
      lastLoginAtMs: null,
      lastAccessAtMs: ms,
    },
  );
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
    channelId: channel.id,
    title: null,
    description: null,
    status: 'new',
  } as const;
  assertEquals(
    episodeSummary({ ...episode, publishDate: iso, duration: 1.2346 }),
    {
      ...episode,
      publishedAtMs: ms,
      durationMs: 1235,
    },
  );
  assertEquals(
    episodeSummary({ ...episode, publishDate: null, duration: null }),
    {
      ...episode,
      publishedAtMs: null,
      durationMs: null,
    },
  );
  assertEquals(
    episodeSummary({ ...episode, publishDate: null, duration: 0 }).durationMs,
    0,
  );
});

Deno.test('lyrics payload preserves milliseconds on lines, vocals and cues', () => {
  const metadata = { language: 'en', synced: true };
  const cue = { text: 'Hi', byteStart: 0, byteEnd: 2 };
  const vocal = { agentId: 'lead', text: 'Hi' };
  assertEquals(
    lyricsPayload({
      ...metadata,
      offset: -25,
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
      ...metadata,
      offsetMs: -25,
      lines: [{
        text: 'Hi',
        startMs: 0,
        endMs: 750,
        cues: [{ ...cue, startMs: 0, endMs: 750 }],
        vocals: [{
          ...vocal,
          startMs: 50,
          endMs: 700,
          cues: [{ ...cue, startMs: 50, endMs: undefined }],
        }],
      }],
    },
  );
  assertEquals(
    JSON.stringify(
      lyricsPayload({ language: 'en', synced: false, lines: [{ text: 'Hi' }] }),
    ),
    '{"language":"en","synced":false,"lines":[{"text":"Hi"}]}',
  );
});
