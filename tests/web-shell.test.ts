import { assert, assertEquals } from '@std/assert';
import {
  activeSection,
  createSignIn,
  formatShellRoute,
  isNavigationClick,
  parseShellRoute,
  screenTitle,
} from '../web/src/client/shell.ts';
import { createClipboard } from '../web/src/platform/clipboard.ts';
import { deviceName } from '../web/src/platform/device.ts';
import { createStorage } from '../web/src/platform/storage.ts';
import { createTitle } from '../web/src/platform/title.ts';
import { ApiError } from '../web/src/protocol/errors.ts';

Deno.test('Web shell routes round trip prefix-independent opaque IDs and search text', () => {
  const defaultRoute = { section: 'library', view: 'albums' } as const;
  assertEquals(parseShellRoute(''), defaultRoute);
  assertEquals(parseShellRoute('#/library'), defaultRoute);
  assertEquals(screenTitle(defaultRoute), 'Albums');
  const album = { ...defaultRoute, id: 'foreign/id?one' };
  assertEquals(parseShellRoute(formatShellRoute(album)), album);
  const search = { section: 'search', query: 'Air & Friends??' } as const;
  assertEquals(parseShellRoute(formatShellRoute(search)), search);
  const folder = {
    section: 'library',
    view: 'folders',
    libraryId: 'source/1&2',
    path: 'Fixture Artist/Album #1 & 2?',
  } as const;
  assertEquals(parseShellRoute(formatShellRoute(folder)), folder);
  const genre = {
    section: 'library',
    view: 'genres',
    id: 'Jazz/Funk?',
  } as const;
  assertEquals(parseShellRoute(formatShellRoute(genre)), genre);
  assertEquals(activeSection(search), 'library');
  assertEquals(activeSection({ section: 'podcasts' }), 'podcasts');
  assertEquals(activeSection({ section: 'settings' }), null);
  assertEquals(parseShellRoute('#/videos/%E'), { section: 'not-found' });
  const event = {
    button: 0,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    defaultPrevented: false,
  };
  assert(isNavigationClick(event));
  assert(!isNavigationClick({ ...event, ctrlKey: true }));
  assert(!isNavigationClick({ ...event, button: 1 }));
  assert(!isNavigationClick({ ...event, defaultPrevented: true }));
});

Deno.test('Web sign-in: maps credentials and origin, honors Retry-After against wall clock', async () => {
  let now = 0;
  let tick: (() => void) | undefined;
  let attempts = 0;
  let failure: ApiError | null = new ApiError(401, {
    code: 'invalid_credentials',
  });
  const model = createSignIn({
    clock: {
      now: () => now,
      after(_ms, cb) {
        tick = cb;
        return () => {
          tick = undefined;
        };
      },
    },
    async signIn(username, password) {
      assertEquals([username, password], ['admin', ' password ']);
      attempts++;
      if (failure) throw failure;
      await Promise.resolve();
    },
  });
  await model.submit('admin', ' password ');
  assertEquals(model.state.error, 'That username or password is incorrect.');
  failure = new ApiError(403, { code: 'origin' });
  await model.submit('admin', ' password ');
  assert(model.state.error?.includes('server.baseUrl'));
  failure = new ApiError(429, { code: 'too_many_attempts' }, 3);
  await model.submit('admin', ' password ');
  assertEquals(model.state.retrySeconds, 3);
  now = 2000;
  tick?.();
  assertEquals(model.state.retrySeconds, 1);
  await model.submit('admin', ' password ');
  assertEquals(attempts, 3);
  now = 4000;
  tick?.();
  assertEquals(model.state.retrySeconds, 0);
  failure = null;
  const submit = model.submit('admin', ' password ');
  assert(model.state.busy);
  await submit;
  model.reset();
  assertEquals(model.state, { busy: false, error: null, retrySeconds: 0 });
  assertEquals(attempts, 4);
});

Deno.test('Web platform: isolated storage survives unavailability; labels are stable', () => {
  const entries = new Map();
  const storage = createStorage(() => ({
    getItem(key) {
      return entries.get(key) ?? null;
    },
    setItem(key, value) {
      entries.set(key, value);
    },
    removeItem(key) {
      entries.delete(key);
    },
  }));
  storage.write('theme', 'light');
  assertEquals([...entries], [['melofon.theme', 'light']]);
  assertEquals(storage.read('theme'), 'light');
  storage.write('theme', null);
  assertEquals(storage.read('theme'), null);
  const blocked = createStorage(() => {
    throw new Error('Unavailable');
  });
  blocked.write('theme', 'system');
  assertEquals(blocked.read('theme'), null);
  const document = { title: '' };
  const title = createTitle(document);
  title('Albums');
  assertEquals(document.title, 'Albums - Melofon');
  title();
  assertEquals(document.title, 'Melofon');
  assertEquals(deviceName('Chrome/156 Safari/1 Edg/156'), 'Edge browser');
  assertEquals(deviceName('Firefox/140'), 'Firefox browser');
  assertEquals(deviceName('Chromium/156 Safari/1'), 'Chromium browser');
  assertEquals(deviceName('Safari/1'), 'Safari browser');
  assertEquals(deviceName(''), 'Web browser');
});

Deno.test('Web platform: clipboard secure write and selection fallback restore focus', async () => {
  const events: string[] = [];
  const field = {
    value: '',
    className: '',
    readOnly: false,
    tabIndex: 0,
    setAttribute() {},
    select() {
      events.push('select');
    },
    remove() {
      events.push('remove');
    },
  };
  const document = {
    activeElement: {
      focus(options: { preventScroll: boolean }) {
        assert(options.preventScroll);
        events.push('focus');
      },
    },
    body: {
      append() {
        events.push('append');
      },
    },
    createElement() {
      return field;
    },
    execCommand(command: string) {
      events.push(command);
      return true;
    },
  };
  const native = createClipboard({
    clipboard: () => ({
      async writeText(text) {
        events.push(text);
        await Promise.resolve();
      },
    }),
    document,
  });
  assert(await native('secure'));
  const plain = createClipboard({ clipboard: () => undefined, document });
  assert(await plain('plain'));
  assertEquals(field.value, 'plain');
  assertEquals(field.tabIndex, -1);
  assert(field.readOnly);
  assertEquals(events, [
    'secure',
    'append',
    'select',
    'copy',
    'remove',
    'focus',
  ]);
  const blocked = createClipboard({
    clipboard: () => {
      throw new Error('Denied');
    },
    document: {
      ...document,
      execCommand() {
        throw new Error('Denied');
      },
    },
  });
  assert(!await blocked('blocked'));
  assertEquals(events.slice(-2), ['remove', 'focus']);
});
