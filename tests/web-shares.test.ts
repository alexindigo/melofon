import { assertEquals, assertRejects } from '@std/assert';
import {
  createDownloads,
  downloadTagPreference,
} from '../web/src/client/downloads.ts';
import {
  createShares,
  shareDateInput,
  shareFields,
} from '../web/src/client/shares.ts';
import type { Share } from '../web/src/protocol/types.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type { createPreferences } from '../web/src/client/preferences.ts';
import type { JsonValue, Me, Server } from '../web/src/protocol/types.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

const account = () => ({ id: 'owner' }) as Me;
const features = (features: string[]) =>
  ({ api: { version: 1, features } }) as Server;
const defaults = {
  description: '',
  expiry: 'default',
  expiresAt: '',
  downloadable: 'default',
};
const share: Share = {
  id: 'share',
  url: 'https://public.example/music/share-key',
  owner: { id: 'owner', username: 'Owner' },
  kind: 'song',
  ids: ['track'],
  description: null,
  expiresAtMs: 1_800_000_000_123,
  isDownloadable: false,
  createdAtMs: 1,
  updatedAtMs: 1,
  lastVisitedAtMs: null,
  visitCount: 0,
};

Deno.test('downloads wait for the saved tag preference and never offer a default URL first', () => {
  const state = {
    snapshot: null as ReturnType<typeof createPreferences>['state']['snapshot'],
    theme: null,
    selectedPlayerId: null,
    error: null as unknown,
  };
  const downloads = createDownloads({
    baseUri: 'http://melofon.home/music/',
    account,
    server: () => features(['downloads']),
    preferences: { state, update() {} },
  });
  assertEquals(downloads.link('song', 'a'), null);
  state.error = new Error('Could not read preferences');
  assertEquals(downloads.link('song', 'a'), null);
  state.snapshot = {
    preferences: { [downloadTagPreference]: 'v2.3' },
    revisions: {},
    defaults: {},
  };
  assertEquals(
    downloads.link('song', 'a'),
    'http://melofon.home/music/api/v1/songs/a/download?id3=v2.3',
  );
});

Deno.test('download links are prefixed, escaped and updated from synced preferences', () => {
  let enabled = true;
  const preferences = {
    snapshot: {
      preferences: {} as Record<string, JsonValue>,
      revisions: {},
      defaults: {},
    },
    theme: null,
    selectedPlayerId: null,
    error: null,
  };
  const downloads = createDownloads({
    baseUri: 'http://melofon.home/music/',
    account,
    server: () => features(enabled ? ['downloads'] : []),
    preferences: {
      state: preferences,
      update: (patch) => Object.assign(preferences.snapshot.preferences, patch),
    },
  });
  for (const kind of ['song', 'album', 'artist', 'playlist']) {
    assertEquals(
      downloads.link(kind, 'a/b'),
      `http://melofon.home/music/api/v1/${kind}s/a%2Fb/download`,
    );
  }
  assertEquals(downloads.link('folder', 'a/b'), null);
  downloads.setCompatibleTags(true);
  assertEquals(preferences.snapshot.preferences[downloadTagPreference], 'v2.3');
  assertEquals(
    downloads.link('song', 'a'),
    'http://melofon.home/music/api/v1/songs/a/download?id3=v2.3',
  );
  enabled = false;
  assertEquals(downloads.link('song', 'a'), null);
  downloads.setCompatibleTags(false);
  assertEquals(downloads.compatibleTags(), true);
});

Deno.test('share expiry distinguishes server defaults, clear and unchanged precision', () => {
  assertEquals(shareFields(defaults), { description: null });
  assertEquals(
    shareFields({ ...defaults, expiry: 'never', downloadable: 'yes' }),
    {
      description: null,
      expiresAtMs: null,
      isDownloadable: true,
    },
  );
  assertEquals(
    shareFields({
      ...defaults,
      expiry: 'date',
      expiresAt: shareDateInput(share.expiresAtMs!),
    }, share),
    {},
  );
});

Deno.test('share owner probes feature availability, fences requests and copies the opaque public URL', async () => {
  const f = playbackFixture();
  let supported = false;
  const copies: string[] = [];
  const shares = createShares({
    ...f,
    account,
    server: () => features(supported ? ['shares'] : []),
    copy: (value) => {
      copies.push(value);
      return Promise.resolve(true);
    },
  });
  shares.start();
  assertEquals(f.calls.length, 0);
  supported = true;
  shares.start();
  f.take('/shares?limit=1').reject(
    new ApiError(403, { code: 'sharing_disabled' }),
  );
  await settled();
  assertEquals(shares.available(), false);
  f.reconnect();
  f.take('/shares?limit=1').reply({ shares: [] });
  await settled();
  assertEquals(shares.available(), true);
  const signal = new AbortController().signal;
  const creation = shares.create('song', ['track'], defaults, signal);
  const request = f.take('/shares', 'POST');
  assertEquals(request.options.body, {
    kind: 'song',
    ids: ['track'],
    description: null,
  });
  request.reply({ share });
  assertEquals(await creation, share);
  assertEquals(await shares.copy(share), true);
  assertEquals(copies, [share.url]);
  const stale = shares.remove(share.id, signal);
  f.api.advanceGeneration();
  shares.reset();
  f.take('/shares/share', 'DELETE').reply(null);
  await assertRejects(() => stale, DOMException, 'Session changed');
  assertEquals(shares.available(), false);
});
