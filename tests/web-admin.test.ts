import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import {
  addLibraryRoot,
  createAdminLibraries,
  libraryPathError,
  scanTarget,
} from '../web/src/client/admin-libraries.ts';
import {
  changedUserFields,
  createAdminUsers,
  lastAdminError,
  type UserFields,
} from '../web/src/client/admin-users.ts';
import type { ApiOptions } from '../web/src/client/api.ts';
import type { Invalidations } from '../web/src/client/events.ts';
import { createServerOverview } from '../web/src/client/server-overview.ts';
import {
  createSettingsRead,
  type SettingsPorts,
} from '../web/src/client/settings-resource.ts';
import { formatShellRoute, parseShellRoute } from '../web/src/client/shell.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type { Me, Server } from '../web/src/protocol/types.ts';

function fixture() {
  const account: Me = {
    id: 'me',
    username: 'alex',
    displayName: 'Alex',
    email: null,
    role: 'user',
    rights: [],
    lastLoginAtMs: null,
    auth: { kind: 'session' },
    session: null,
  };
  const server: Server = {
    api: { version: 1, features: [] },
    version: 'example',
    startedAtMs: 0,
    uptimeMs: 60_000,
    listens: [],
    hats: null,
    warnings: [],
  };
  const calls: { path: string; options?: ApiOptions }[] = [];
  const changed = new Set<(value: Invalidations) => void>();
  const reconnected = new Set<() => void>();
  let generation = 0;
  const ports: SettingsPorts = {
    account: () => account,
    server: () => server,
    api: {
      get generation() {
        return generation;
      },
      advanceGeneration: () => ++generation,
      request<T>(path: string, options?: ApiOptions) {
        calls.push({ path, options });
        const data = path === '/server' ? { server } : {};
        return Promise.resolve({
          data: data as T,
          url: path,
          headers: new Headers(),
        });
      },
    },
    events: {
      onChanged(listener) {
        changed.add(listener);
        return () => changed.delete(listener);
      },
      onReconnect(listener) {
        reconnected.add(listener);
        return () => reconnected.delete(listener);
      },
    },
  };
  return { account, server, ports, calls, changed, reconnected };
}

Deno.test('Web admin: exact rights, not role or permission prefix, and delete feature/confirmation', async () => {
  const { account, server, ports, calls } = fixture();
  const users = createAdminUsers(ports);
  const libraries = createAdminLibraries(ports);
  account.role = 'admin';
  account.rights = ['admin', 'admin.users.read'];
  await assertRejects(() => users.update('other', { role: 'admin' }), ApiError);
  await assertRejects(() => libraries.remove('library'), ApiError);
  await assertRejects(() => libraries.startScan('quick'), ApiError);
  const overview = createServerOverview(ports)();
  await overview.refresh();
  assert(overview.state.error instanceof ApiError);
  assertEquals(calls.length, 0);
  account.role = 'user';
  account.rights = ['admin.users', 'admin.serverDiagnostics'];
  await overview.refresh();
  assertEquals(overview.state.data?.server, server);
  overview.dispose();
  assertEquals(calls.map((call) => call.path), ['/server', '/statistics']);
  await assertRejects(
    () => users.remove('other', 'Reader', 'Reader'),
    ApiError,
  );
  server.api.features = ['admin-users-delete'];
  await assertRejects(
    () => users.remove('other', 'Reader', 'reader'),
    ApiError,
  );
  await assertRejects(() => users.remove('me', 'alex', 'alex'), ApiError);
  await users.remove('other', 'Reader', 'Reader');
  assertEquals(calls.slice(2), [{
    path: '/admin/users/other',
    options: { method: 'DELETE', priority: 'interactive' },
  }]);
});

Deno.test('Web admin: opaque routes, field patches, password and scan mutation payloads', async () => {
  const { account, ports, calls } = fixture();
  account.rights = ['admin.users', 'admin.scans', 'admin.libraries'];
  const id = 'safe/div?name#suffix';
  const route = { section: 'settings', view: 'users', id } as const;
  const encoded = encodeURIComponent(id);
  assertEquals(parseShellRoute(formatShellRoute(route)), route);
  assertEquals(parseShellRoute('#/settings'), { section: 'settings' });
  assertEquals(parseShellRoute('#/settings/users/%'), { section: 'not-found' });
  const fields: UserFields = {
    username: 'reader',
    displayName: 'Read',
    email: 'reader@example.test',
    role: 'user',
  };
  const users = createAdminUsers(ports);
  const libraries = createAdminLibraries(ports);
  await users.add({ ...fields, password: ' initial password ' });
  await users.update(
    id,
    changedUserFields(fields, { ...fields, email: null, role: 'admin' }),
  );
  await users.resetPassword(id, ' new password ');
  await users.revokeSessions(id);
  await addLibraryRoot(ports.api, { name: 'Fixture', path: '/music' });
  await libraries.update(id, { name: 'Renamed' });
  await libraries.remove(id);
  await libraries.startScan('quick', scanTarget('all', '', ''));
  await libraries.startScan('full', scanTarget('library', id, 'unused'));
  await libraries.startScan('full', scanTarget('folder', id, 'nested/folder'));
  assertThrows(() => scanTarget('folder', '', ''));
  assertEquals(
    calls.map(({ path, options }) => [path, options?.method, options?.body]),
    [
      ['/admin/users', 'POST', { ...fields, password: ' initial password ' }],
      [`/admin/users/${encoded}`, 'PATCH', { email: null, role: 'admin' }],
      [`/admin/users/${encoded}/password`, 'PUT', { new: ' new password ' }],
      [`/admin/users/${encoded}/sessions`, 'DELETE', undefined],
      ['/admin/libraries', 'POST', { name: 'Fixture', path: '/music' }],
      [`/admin/libraries/${encoded}`, 'PATCH', { name: 'Renamed' }],
      [`/admin/libraries/${encoded}`, 'DELETE', undefined],
      ['/admin/scans', 'POST', { mode: 'quick' }],
      ['/admin/scans', 'POST', { mode: 'full', libraries: [id] }],
      ['/admin/scans', 'POST', {
        mode: 'full',
        folder: { libraryId: id, path: 'nested/folder' },
      }],
    ],
  );
  assertEquals(
    libraryPathError(new ApiError(400, { code: 'path_outside_library' })),
    'Enter a relative folder path inside the library.',
  );
  assertEquals(
    libraryPathError(new ApiError(400, { code: 'path_not_found' })),
    'That folder does not exist on the server.',
  );
  assertEquals(
    libraryPathError(new ApiError(403, { code: 'constructor' })),
    undefined,
  );
  assert(
    lastAdminError(new ApiError(409, { code: 'last_admin' }))?.includes(
      'At least one administrator must remain',
    ),
  );
});

Deno.test('Web settings read coalesces invalidations, re-reads on reconnect, and fences disposed and stale sessions', async () => {
  const { ports, changed, reconnected } = fixture();
  const requests: {
    reply: PromiseWithResolvers<number>;
    signal: AbortSignal;
  }[] = [];
  const read = createSettingsRead(ports, (signal) => {
    const reply = Promise.withResolvers<number>();
    requests.push({ reply, signal });
    return reply.promise;
  }, (changes) => !!changes.scans);
  await Promise.resolve();
  assertEquals(requests.length, 1);
  const event = { scans: { ids: '*' as const, aspects: [] } };
  for (const listener of changed) {
    listener(event);
    listener(event);
  }
  requests[0].reply.resolve(1);
  await Promise.resolve();
  assertEquals(requests.length, 2);
  assertEquals(read.state.data, 1);
  requests[1].reply.resolve(2);
  await Promise.resolve();
  await Promise.resolve();
  for (const listener of reconnected) listener();
  await Promise.resolve();
  assertEquals(requests.length, 3);
  ports.api.advanceGeneration();
  requests[2].reply.resolve(3);
  await Promise.resolve();
  assertEquals(read.state.data, 2);
  await read.refresh();
  assertEquals(requests.length, 3);
  read.dispose();
  assertEquals(read.state.data, null);
  assert(requests[2].signal.aborted);
  assertEquals([changed.size, reconnected.size], [0, 0]);
});
