import { assert, assertEquals, assertRejects } from '@std/assert';
import {
  parseLanguagePreference,
  profilePatch,
} from '../web/src/client/account-fields.ts';

Deno.test('language edits accept a tag or an explicit reset', () => {
  assertEquals(parseLanguagePreference('en-US'), 'en-US');
  assertEquals(parseLanguagePreference('zh-Hant-TW'), 'zh-Hant-TW');
  assertEquals(parseLanguagePreference(''), null);
  assertEquals(parseLanguagePreference('en_US'), undefined);
  assertEquals(
    parseLanguagePreference('abcdefgh-12345678-12345678-12345678-12'),
    undefined,
  );
});
import { createApiClient } from '../web/src/client/api.ts';
import { createBookmarks } from '../web/src/client/bookmarks.ts';
import type { Invalidations } from '../web/src/client/events.ts';
import { playbackClock } from './helpers/local-playback.ts';
import { createRouter } from '../web/src/client/router.ts';
import { createSession } from '../web/src/client/session.ts';
import {
  defaultViewRoute,
  formatShellRoute,
  parseShellRoute,
} from '../web/src/client/shell.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type {
  AccountSession,
  Bookmark,
  Me,
} from '../web/src/protocol/types.ts';

const me: Me = {
  id: 'u',
  username: 'alex',
  displayName: 'Alex',
  email: 'old@example.test',
  rights: [],
  role: 'user',
  lastLoginAtMs: null,
  auth: { kind: 'session', sessionId: 'first' },
  session: null,
};

function fixture() {
  const changed = new Set<(changes: Invalidations) => void>();
  const reconnected = new Set<() => unknown>();
  const calls: { path: string; method: string; body?: string }[] = [];
  let answer = (
    path: string,
    _init: RequestInit,
  ): Response | Promise<Response> =>
    path === '/server'
      ? Response.json({ server: { startedAtMs: 0, uptimeMs: 0 } })
      : Response.json({ me });
  const api = createApiClient({
    baseUri: 'http://melofon.home/music/',
    onUnauthorized: () => session.loseSession(),
    async fetch(url, init) {
      const path = url.split('/api/v1')[1];
      calls.push({
        path,
        method: init.method!,
        body: init.body as string | undefined,
      });
      return await answer(path, init);
    },
  });
  const events = {
    start() {},
    stop() {},
    onChanged(listener: (changes: Invalidations) => void) {
      changed.add(listener);
      return () => changed.delete(listener);
    },
    onReconnect(listener: () => unknown) {
      reconnected.add(listener);
      return () => reconnected.delete(listener);
    },
  };
  const session = createSession({ api, events, clock: playbackClock() });
  return {
    api,
    events,
    session,
    calls,
    respond: (next: typeof answer) => answer = next,
    emit: (changes: Invalidations) =>
      changed.forEach((listener) => listener(changes)),
  };
}

Deno.test('Web account: profile writes only touched fields and uses null to clear', () => {
  assertEquals(profilePatch(me, { email: '  ' }), { email: null });
  assertEquals(profilePatch(me, { displayName: ' Alex ' }), {});
  assertEquals(
    profilePatch({ ...me, email: null }, { email: '', displayName: 'A' }),
    { displayName: 'A' },
  );
});

Deno.test('Web account: profile response wins over an older invalidation read', async () => {
  const f = fixture();
  await f.session.boot();
  const delayed = Promise.withResolvers<Response>();
  const changed = { ...me, email: null };
  let wrote = false;
  f.respond((_path, init) => {
    if (init.method === 'PATCH') {
      wrote = true;
      return Response.json({ me: changed });
    }
    return wrote ? Response.json({ me: changed }) : delayed.promise;
  });
  f.emit({ me: { ids: '*', aspects: [] } });
  await f.session.updateProfile({ email: null });
  assertEquals(f.session.state.me?.email, null);
  delayed.resolve(Response.json({ me }));
  await f.api.request('/me');
  assertEquals(f.session.state.me, changed);
  assertEquals(
    f.calls.find(({ method }) => method === 'PATCH')?.body,
    '{"email":null}',
  );
  f.session.dispose();
});

Deno.test('Web account: socket-first password change leaves sign-in notice and fences the old receipt', async () => {
  const f = fixture();
  await f.session.boot();
  const delayed = Promise.withResolvers<Response>();
  f.respond(() => delayed.promise);
  const change = f.session.changePassword('old', 'new');
  assertEquals(f.calls.at(-1), {
    path: '/me/password',
    method: 'PUT',
    body: '{"current":"old","new":"new"}',
  });
  f.session.loseSession();
  await change;
  assertEquals(f.session.state.status, 'signed-out');
  assert(f.session.state.ended);
  f.respond((path) =>
    path === '/server'
      ? Response.json({ server: { startedAtMs: 0, uptimeMs: 0 } })
      : Response.json({ me })
  );
  await f.session.signIn('alex', 'new', 'Browser');
  delayed.resolve(Response.json({ user: me }));
  assertEquals(f.session.state.status, 'signed-in');
  assertEquals(f.session.state.ended, false);
  f.session.dispose();
});

Deno.test('Web account: wrong proof retains session; only the server-marked device ends it', async () => {
  const f = fixture();
  await f.session.boot();
  const device: AccountSession = {
    id: 'same/label',
    deviceName: 'Browser',
    createdAtMs: 0,
    lastUsedAtMs: 0,
    userAgent: '',
    isCurrent: false,
  };
  f.respond((path, init) =>
    path.endsWith('/password')
      ? Response.json({ code: 'wrong_password' }, { status: 403 })
      : init.method === 'DELETE'
      ? new Response(null, { status: 204 })
      : Response.json({
        sessions: [device, { ...device, id: 'first', isCurrent: true }],
      })
  );
  await assertRejects(() => f.session.changePassword('wrong', 'new'), ApiError);
  assertEquals(f.session.state.isSigningOut, false);
  const sessions = f.session.sessions();
  await sessions.refresh();
  const [other, current] = sessions.state.data!;
  await f.session.revokeSession(other);
  assertEquals(f.calls.at(-1)?.path, '/me/sessions/same%2Flabel');
  assertEquals(f.session.state.status, 'signed-in');
  await f.session.revokeSession(current);
  assertEquals(f.session.state.status, 'signed-out');
  assert(f.session.state.ended);
  sessions.dispose();
});

Deno.test('Web account: default view replaces only the untouched initial entry', () => {
  function routerAt(hash = '', search = '') {
    const written: string[] = [];
    const router = createRouter({
      environment: {
        location: { hash, search, pathname: '/music/' },
        listen: () => () => {},
        history: {
          state: null,
          replaceState: (_data, _unused, url) => url && written.push(url),
          pushState: (_data, _unused, url) => url && written.push(url),
          go() {},
        },
      },
      parse: parseShellRoute,
      format: formatShellRoute,
    });
    router.start();
    return { router, written };
  }
  const songs = defaultViewRoute('songs', false);
  assertEquals(defaultViewRoute('favorites', false), undefined);
  assertEquals(defaultViewRoute('#/settings/log', true), undefined);
  const first = routerAt();
  first.router.useInitialDefault(songs);
  first.router.useInitialDefault(defaultViewRoute('radio', true));
  assertEquals(first.written, ['/music/#/library/songs']);
  const explicit = routerAt('#/settings');
  explicit.router.useInitialDefault(songs);
  assertEquals(explicit.router.state.route, { section: 'settings' });
  assertEquals(explicit.written, []);
  const query = routerAt('', '?query=1');
  query.router.useInitialDefault(songs);
  assertEquals(query.written, []);
  const navigated = routerAt();
  navigated.router.navigate({ section: 'radio' });
  navigated.router.useInitialDefault(songs);
  assertEquals(navigated.written, ['/music/#/radio']);
});

Deno.test('Web account: bookmark list and Now Playing share removal and session reset', async () => {
  const f = fixture();
  const bookmarks = createBookmarks(f);
  let items = [{ songId: 'track/one', positionMs: 12000 }] as Bookmark[];
  f.respond((_path, init) => {
    if (init.method === 'DELETE') {
      items = [];
      return new Response(null, { status: 204 });
    }
    return Response.json({ bookmarks: items, offset: 0, total: items.length });
  });
  const page = bookmarks.open();
  await bookmarks.show('track/one');
  assertEquals(page.state.data?.items, items);
  assertEquals(bookmarks.state.bookmark?.positionMs, 12000);
  await bookmarks.removeSaved('track/one');
  assertEquals(
    f.calls.find(({ method }) => method === 'DELETE')?.path,
    '/me/bookmarks/track%2Fone',
  );
  assertEquals(page.state.data?.items, []);
  assertEquals(bookmarks.state.bookmark, null);
  f.api.advanceGeneration();
  bookmarks.reset();
  assertEquals(page.state.data, null);
  assertEquals(bookmarks.state.songId, null);
  page.dispose();
});
