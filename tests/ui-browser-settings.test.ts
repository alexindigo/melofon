import { assert, assertEquals, assertRejects } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import { candidateImagePath, writeCandidateImage } from '../src/images.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { appLogger } from '../src/logging.ts';
import { lyricsCollectionHash } from '../src/lyrics.ts';
import { scanLibrary } from '../src/scan.ts';
import { startServer } from '../src/server.ts';
import { openStore } from '../src/store/index.ts';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { waitForBrowser } from './helpers/browser-wait.ts';
import {
  eventually,
  lookupManifest,
  lookupPlugin,
  scansEnded,
} from './helpers/lookup.ts';
import { lookupLyrics } from './helpers/lyrics-lookup.ts';
import { lyricMp3 } from './helpers/lyrics.ts';
import { reservePorts } from './helpers/ports.ts';
import { hangGuard } from './helpers/http.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
const origin = 'http://melofon.home';
const username = 'settings-admin';
const password = 'settings-browser-password';

async function click(browser: Browser, selector: string): Promise<void> {
  await browser.click(selector);
}

async function fill(
  browser: Browser,
  selector: string,
  value: string,
  event = 'input',
): Promise<void> {
  const query = `document.querySelector(${JSON.stringify(selector)})`;
  await browser.poll(`${query}?.matches(':not(:disabled)')`);
  await browser.evaluate(`(() => {
    const field = ${query};
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }));
  })()`);
}

async function see(
  browser: Browser,
  selector: string,
  text: string,
): Promise<void> {
  await browser.poll(
    `document.querySelector(${
      JSON.stringify(selector)
    })?.textContent.includes(${JSON.stringify(text)})`,
  );
}

async function button(browser: Browser, scope: string, label: string) {
  await browser.click(`${scope} button`, label);
}

async function login(
  browser: Browser,
  name: string,
  pass: string,
): Promise<void> {
  await see(browser, '.sign-in h2', 'Sign in');
  await fill(browser, '.sign-in [name=username]', name);
  await fill(browser, '.sign-in [name=password]', pass);
  await click(browser, '.sign-in button[type=submit]');
}

async function capture(browser: Browser, name: string): Promise<void> {
  const scratch = Deno.env.get('TMPDIR');
  assert(scratch?.startsWith('/app/.test-tmp/'));
  const { data } = await browser.send<{ data: string }>(
    'Page.captureScreenshot',
    { format: 'png' },
  );
  await Deno.writeFile(`${scratch}/${name}.png`, decodeBase64(data));
}

async function bearer(
  base: string,
  name: string,
  pass: string,
  deviceName: string,
) {
  const reply = await fetch(`${base}session`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: name,
      password: pass,
      deviceName,
      use: 'bearer',
    }),
    signal: hangGuard(),
  });
  assertEquals(reply.status, 201);
  return (await reply.json()).key as string;
}

async function accountRequest(
  base: string,
  key: string,
  path: string,
  init?: RequestInit,
) {
  return await fetch(`${base}${path}`, {
    ...init,
    headers: {
      Origin: origin,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    signal: hangGuard(),
  });
}

async function verifyAccount(
  web: Browser,
  page: string,
  base: string,
  name: string,
  pass: string,
) {
  const account = '.settings-account';
  const profile = 'form[aria-label="Edit profile"]';
  const preferences = 'section[aria-label="Preferences"]';
  const devices = 'ul[aria-label="Signed-in devices"]';
  const current = `${devices} li:has(.account-current-device)`;
  const key = await bearer(base, name, pass, 'Spare browser');
  const route = (section: string) =>
    click(
      web,
      `.settings-nav a[href="#/settings${section ? `/${section}` : ''}"]`,
    );
  const readMe = async () =>
    (await (await accountRequest(base, key, 'me')).json()).me;
  const saved = `${profile} [role=status]`;

  await web.evaluate(`location.hash = '#/settings'`);
  await fill(web, `${profile} [name=email]`, 'reader@example.test');
  await button(web, profile, 'Save profile');
  await see(web, saved, 'Profile saved.');
  assertEquals((await readMe()).displayName, 'A fixture reader');
  assertEquals((await readMe()).email, 'reader@example.test');
  await fill(web, `${profile} [name=displayName]`, '');
  await fill(web, `${profile} [name=email]`, '');
  await button(web, profile, 'Save profile');
  await see(web, saved, 'Profile saved.');
  await see(web, `${account} p`, name);
  assertEquals((await readMe()).email, null);

  const set = async (label: string, value: string) => {
    await fill(
      web,
      `${preferences} select[aria-label="${label}"]`,
      value,
      'change',
    );
  };
  await set('Library view', 'list');
  await set('ReplayGain', 'album');
  await set('Default view', 'songs');
  const language = `${preferences} [name=language]`;
  await click(web, language);
  await web.send('Input.insertText', { text: 'en-US' });
  await click(web, `${preferences} input[type=checkbox]`);
  const readPreferences = async () => {
    const reply = await accountRequest(base, key, 'me/preferences');
    return (await reply.json()).preferences;
  };
  await eventually(async () => {
    const values = await readPreferences();
    return values.viewMode === 'list' && values.replayGainMode === 'album' &&
      values.defaultView === 'songs' && values.language === 'en-US' &&
      values['ui.downloadId3'] === 'v2.3';
  });
  assertEquals((await readPreferences()).theme, 'system');
  assert(
    await web.evaluate(`(() => {
    const card = document.querySelector(${JSON.stringify(preferences)});
    const theme = [...card.querySelectorAll('.settings-field')].find(el =>
      el.firstElementChild.textContent === 'Theme');
    return theme?.textContent.includes('Light') && !theme.querySelector(
      'button, select, input, a, [tabindex]',
    ) && !card.textContent.includes('Save language');
  })()`),
    'Light is read-only and language has no Save action',
  );

  await web.send('Page.navigate', { url: `${page}?account-test=1#/settings` });
  await see(web, account, name);
  await web.poll(
    `document.querySelector(${
      JSON.stringify(`${preferences} select[aria-label="Default view"]`)
    })?.value === 'songs'`,
  );
  const input = `document.querySelector(${JSON.stringify(language)})`;
  assertEquals(await web.evaluate(`${input}.value`), 'en-US');
  await click(web, language);
  await fill(web, language, 'invalid_tag');
  await web.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter' });
  await web.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter' });
  await web.poll(`${input}.getAttribute('aria-invalid') === 'true'`);
  assertEquals((await readPreferences()).language, 'en-US');
  await click(web, language);
  await fill(web, language, '');
  await web.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter' });
  await web.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter' });
  await eventually(async () => (await readPreferences()).language === null);
  assertEquals(
    await web.evaluate(`${input}.getAttribute('aria-invalid')`),
    null,
  );
  await web.send('Page.navigate', { url: page });
  await see(web, '#screen-heading', 'Songs');
  await web.poll(`location.hash === '#/library/songs'`);
  await click(web, '.sidebar-footer a[href="#/settings"]');

  const songs = await accountRequest(base, key, 'songs?limit=1');
  const { songs: [song] } = await songs.json();
  const bookmark = `me/bookmarks/${encodeURIComponent(song.id)}`;
  const seed = await accountRequest(base, key, bookmark, {
    method: 'PUT',
    body: JSON.stringify({ positionMs: 12_000, comment: 'Pick up here' }),
  });
  assertEquals(seed.status, 200);
  await seed.body?.cancel();
  await route('bookmarks');
  await see(web, 'ul[aria-label="Bookmarks"]', '0:12');
  await see(web, 'ul[aria-label="Bookmarks"]', 'Pick up here');
  await button(web, 'ul[aria-label="Bookmarks"]', 'Remove bookmark');
  await button(web, 'dialog[open]', 'Remove bookmark');
  await see(web, '.settings-page', 'No bookmarks');
  assertEquals(
    (await (await accountRequest(base, key, 'me/bookmarks')).json()).total,
    0,
  );

  await route('sessions');
  await see(web, current, 'Current session');
  await see(web, devices, 'Spare browser');
  await button(web, devices, 'Revoke session');
  await button(web, 'dialog[open]', 'End session');
  await web.poll(
    `!document.querySelector('dialog[open]') && !document.querySelector(${
      JSON.stringify(devices)
    })?.textContent.includes('Spare browser')`,
  );
  assertEquals((await accountRequest(base, key, 'me')).status, 401);
  const otherKey = await bearer(base, name, pass, 'Kept browser');
  await button(web, current, 'Sign out this session');
  await button(web, 'dialog[open]', 'End session');
  const seeEnded = () =>
    see(web, '.sign-in [role=status]', 'Your session ended.');
  await seeEnded();
  assertEquals((await accountRequest(base, otherKey, 'me')).status, 200);
  await login(web, name, pass);
  await see(web, devices, 'Kept browser');
  await button(web, '.settings-page', 'Sign out everywhere');
  await button(web, 'dialog[open]', 'Sign out everywhere');
  await seeEnded();
  assertEquals((await accountRequest(base, otherKey, 'me')).status, 401);

  await login(web, name, pass);
  await route('password');
  const passwordForm = 'form[aria-label="Change password"]';
  const next = `${pass}-changed`;
  await fill(web, `${passwordForm} [name=current]`, pass);
  await fill(web, `${passwordForm} [name=new]`, next);
  await fill(web, `${passwordForm} [name=confirm]`, next);
  await button(web, passwordForm, 'Change password');
  await seeEnded();
  await login(web, name, next);
  await route('');
  await see(web, `${account} p`, name);
}

const ignore = await browserTestsIgnored();

Deno.test({
  name: 'Chromium click owns a stable target across layout changes',
  ignore,
}, async () => {
  const browser = await chromium();
  try {
    await browser.evaluate(`(() => {
      document.body.innerHTML = '<button id="decoy" hidden>Wrong action</button><button id="action">Apply</button>';
      window.hits = [];
      document.addEventListener('click', e => hits.push([e.target.id, e.isTrusted]));
      const action = document.querySelector('#action');
      const measure = action.getBoundingClientRect.bind(action);
      action.getBoundingClientRect = () => {
        const rect = measure();
        delete action.getBoundingClientRect;
        queueMicrotask(() => {
          const replacement = action.cloneNode(true);
          action.replaceWith(replacement);
          const decoy = document.querySelector('#decoy');
          decoy.hidden = false;
          decoy.style.cssText = 'position:absolute;inset:8px auto auto 8px;width:100px;height:30px';
          replacement.style.marginLeft = '160px';
        });
        return rect;
      };
    })()`);
    await button(browser, 'body', 'Apply');
    assertEquals(await browser.evaluate('window.hits'), [['action', true]]);
  } finally {
    await browser.close();
  }
});

Deno.test({
  name: 'Chromium aborts the rest of a click after its target is covered',
  ignore,
}, async () => {
  const browser = await chromium();
  try {
    await browser.evaluate(`(() => {
      document.body.innerHTML = '<button id="action">Apply</button><button id="cover" hidden>Wrong action</button>';
      const action = document.querySelector('#action');
      const cover = document.querySelector('#cover');
      cover.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh';
      window.hits = [];
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        document.addEventListener(type, e => hits.push([e.type, e.target.id]));
      }
      action.addEventListener('pointerdown', () => {
        cover.hidden = false;
        // Remove the cover after the next real hit test. The later events
        // can hit Apply again, but must not resume the aborted gesture.
        const hitTest = document.elementFromPoint.bind(document);
        document.elementFromPoint = (x, y) => {
          const hit = hitTest(x, y);
          delete document.elementFromPoint;
          cover.hidden = true;
          return hit;
        };
      }, { once: true });
    })()`);
    await assertRejects(
      () => browser.click('#action'),
      Error,
      'Browser click failed: #action: target changed during mousedown',
    );
    assertEquals(await browser.evaluate('hits'), [['pointerdown', 'action']]);
    await browser.click('#action');
    assertEquals(await browser.evaluate('hits.at(-1)'), ['click', 'action']);
  } finally {
    await browser.close();
  }
});

Deno.test({
  name: 'Chromium reports an unexpected native dialog instead of timing out',
  ignore,
}, async () => {
  const browser = await chromium();
  try {
    await browser.evaluate(`(() => {
      document.body.innerHTML = '<button id="action">Leave</button>';
      document.querySelector('#action').onclick = () => confirm('Discard test draft?');
    })()`);
    await assertRejects(
      () => click(browser, '#action'),
      Error,
      'Unexpected confirm dialog: Discard test draft?',
    );
    await assertRejects(
      () => browser.evaluate('true'),
      Error,
      'Unexpected confirm dialog: Discard test draft?',
    );
  } finally {
    await browser.close();
  }
});

for (const prefix of ['', '/music']) {
  Deno.test(
    { name: `WebUI browser: admin settings at ${prefix}/`, ignore },
    async (t) => {
      async function step(
        name: string,
        run: (context: Deno.TestContext) => Promise<void>,
      ) {
        assert(await t.step(name, run), name);
      }
      const root = await Deno.makeTempDir({
        prefix: 'melofon-browser-settings-',
      });
      using sockets = reservePorts(3);
      const [port, own, ws] = sockets.ports;
      const page = `${origin}${prefix}/`;
      const base = `${page}api/v1/`;
      const evidence = `p5-${prefix ? 'music' : 'root'}`;
      const addUser = 'form[aria-label="Add user"]';
      const editUser = 'form[aria-label="Edit user"]';
      const userRows = 'section[aria-label="User accounts"] tbody';
      const userSessions = 'section[aria-label="User sessions"]';
      const deleteUser = 'form[aria-label="Delete user"]';
      const addLibrary = 'form[aria-label="Add library"]';
      const editLibrary = 'form[aria-label="Edit library"]';
      const scanForm = 'form[aria-label="Start scan"]';
      const problems = 'section[aria-label="Last scan problems"] tbody';
      const libraries = 'section[aria-label="Configured libraries"]';
      const reader = 'settings-reader';
      const readerPass = 'fixture-reader-password';
      const resetPass = 'fixture-new-reader-password';
      let server: Awaited<ReturnType<typeof startServer>> | undefined;
      let fixtureIngress: BrowserIngress | undefined;
      let browser: Browser | undefined;
      let fixtureStore!: Awaited<ReturnType<typeof openStore>>;
      let publication: PromiseWithResolvers<void> | undefined;
      let failLyrics: PromiseWithResolvers<void> | undefined;
      try {
        const source = `${root}/music`;
        await Deno.mkdir(source);
        await Deno.writeTextFile(`${source}/broken.mp3`, 'not an MP3');
        await lookupPlugin(
          `${root}/data/plugins/lookups`,
          undefined,
          'fixture',
          lookupManifest({
            name: 'Fixture metadata',
            settings: {
              type: 'object',
              properties: {
                token: {
                  type: 'string',
                  writeOnly: true,
                  title: 'Provider token',
                  minLength: 8,
                },
              },
            },
          }),
        );
        sockets.release();
        server = await startServer({
          exit: (code) => assertEquals(code, 0),
          env: {
            MELOFON_DATA: `${root}/data`,
            MELOFON_SECRET: 'browser-settings-disposable-secret',
            MELOFON_USER: username,
            MELOFON_PASSWORD: password,
            MELOFON_LISTEN: `0.0.0.0:${port}`,
            MELOFON_LISTEN_owntone: `${own},${ws}`,
            MELOFON_BASE_URL: `${origin}${prefix}`,
            MELOFON_AIRPLAY_MDNS: 'off',
          },
          async openStore(...args) {
            const store = await openStore(...args);
            fixtureStore = store;
            return {
              ...store,
              candidates: {
                ...store.candidates,
                async assertLyricsSelectionCurrent(candidate) {
                  await store.candidates.assertLyricsSelectionCurrent(
                    candidate,
                  );
                  if (failLyrics && candidate.details.selectedFrom) {
                    await waitForBrowser(
                      'release of terminal lyrics publication failure',
                      failLyrics.promise,
                      60_000,
                    );
                    throw new Error(
                      'Forced terminal lyrics publication failure',
                    );
                  }
                },
              },
              catalog: {
                ...store.catalog,
                // Hold the real scan at publication so running -> idle does not
                // depend on the relative speed of the scanner and Chromium.
                async replaceCatalog(...input) {
                  if (publication) {
                    await waitForBrowser(
                      'release of catalog scan publication',
                      publication.promise,
                      60_000,
                    );
                  }
                  return await store.catalog.replaceCatalog(...input);
                },
              },
            };
          },
        });
        assert(!server.setupMode);
        const ingress = fixtureIngress = browserIngress(
          `http://127.0.0.1:${port}`,
          root,
        );
        await ingress.start();
        const web = browser = await chromium();
        await web.send('Emulation.setDeviceMetricsOverride', {
          width: 1360,
          height: 950,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await web.send('Page.navigate', { url: `${page}#/settings/overview` });
        await login(web, username, password);

        await step('diagnostics and last administrator guard', async () => {
          await see(web, '#screen-heading', 'Overview');
          await see(web, 'section[aria-label="Server"]', 'Listening addresses');
          await see(
            web,
            'section[aria-label="Warnings"]',
            'No music libraries are configured.',
          );
          await see(web, 'section[aria-label="Catalog statistics"]', 'Songs');
          await click(web, 'a[href="#/settings/users"]');
          await see(web, userRows, username);
          await click(web, `${userRows} a`);
          await see(web, editUser, 'User details');
          await fill(web, `${editUser} select`, 'user', 'change');
          await click(web, `${editUser} button[type=submit]`);
          await see(
            web,
            `${editUser} [role=alert]`,
            'At least one administrator must remain',
          );
          await fill(web, `${editUser} select`, 'admin', 'change');
          await click(web, 'a.settings-back');
        });

        await step(
          'create, edit, view and revoke sessions, reset password',
          async () => {
            await fill(web, `${addUser} [name=username]`, reader);
            await fill(web, `${addUser} [name=password]`, readerPass);
            await click(web, `${addUser} button[type=submit]`);
            await see(web, editUser, 'User details');
            await fill(
              web,
              `${editUser} [name=displayName]`,
              'A fixture reader',
            );
            await click(web, `${editUser} button[type=submit]`);
            await bearer(base, reader, readerPass, 'Fixture tablet');
            // Reopen the saved record to prove the edit persisted, not just a draft.
            await web.poll(
              `document.querySelector(${
                JSON.stringify(`${editUser} fieldset`)
              })?.disabled === false`,
            );
            await click(web, 'a.settings-back');
            await see(web, userRows, 'A fixture reader');
            await web.evaluate(
              `document.querySelector('.main-region').scrollTop = 0`,
            );
            await capture(web, `${evidence}-users`);
            // Navigate to the reader by the displayed link text rather than assuming sort order.
            const readerHref = await web.evaluate<string>(
              `[...document.querySelectorAll(${
                JSON.stringify(`${userRows} a`)
              })].find(a => a.textContent === ${
                JSON.stringify(reader)
              })?.getAttribute('href') ?? ''`,
            );
            assert(readerHref);
            await click(
              web,
              `${userRows} a[href=${JSON.stringify(readerHref)}]`,
            );
            await see(web, userSessions, 'Fixture tablet');
            await click(web, `${userSessions} button`);
            await click(web, `${userSessions} button.settings-danger`);
            await see(web, userSessions, 'No active sessions');
            const reset = 'form[aria-label="Reset password"]';
            await fill(web, `${reset} [name=new]`, resetPass);
            await click(web, `${reset} button[type=submit]`);
            await see(web, `${reset} [role=status]`, 'Password reset');
          },
        );

        const readerHash = await web.evaluate<string>('location.hash');
        await step(
          'settings drafts validate before saving, fence concurrent edits, and reset to default',
          async () => {
            const key = 'melofon.logPageRecords';
            const form = 'form[aria-label="Server settings"]';
            const field = `[data-setting="${key}"]`;
            const input = `${field} input`;
            const applied = `${field} .schema-applied`;
            await click(web, 'a[href="#/settings/server"]');
            await fill(
              web,
              'select[aria-label="Setting category"]',
              'melofon',
              'change',
            );
            await see(web, applied, '1000 (default)');
            const credential = await bearer(
              base,
              username,
              password,
              'Concurrent editor',
            );
            const readSetting = async () => {
              const reply = await accountRequest(
                base,
                credential,
                `admin/settings/${key}`,
              );
              assertEquals(reply.status, 200);
              return (await reply.json()).setting;
            };
            await fill(web, input, '25');
            const response = await fetch(`${base}admin/settings`, {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${credential}`,
                Origin: origin,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                changes: [{ key, value: 50, revision: 0 }],
              }),
              signal: hangGuard(),
            });
            assertEquals(response.status, 200);
            await response.body?.cancel();
            await see(
              web,
              `${form} [role=alert]`,
              'Settings changed on the server',
            );
            await see(web, applied, '50 (stored)');
            assertEquals(
              await web.evaluate(
                `document.querySelector(${JSON.stringify(input)}).value`,
              ),
              '25',
            );
            assert(
              await web.evaluate(
                `document.querySelector(${
                  JSON.stringify(`${form} button[type=submit]`)
                }).disabled`,
              ),
            );
            await click(web, `${field} button.schema-undo`);
            await fill(web, input, '75');
            await click(web, `${form} button[type=submit]`);
            await see(web, applied, '75 (stored)');
            assertEquals((await readSetting()).value, 75);
            // Deep link loads the per-key API and sees the persisted value.
            await web.evaluate(`location.hash = '#/settings/server/${key}'`);
            await see(web, 'a.settings-back', 'All server settings');
            await see(web, applied, '75 (stored)');
            await click(web, `${field} button.schema-reset`);
            await click(web, `${form} button[type=submit]`);
            await see(web, applied, '1000 (default)');
            const original = await readSetting();
            const writes = async () =>
              (await Deno.readTextFile(`${root}/requests.log`)).split('\n')
                .filter((line) =>
                  line.startsWith(`PATCH ${prefix}/api/v1/admin/settings `)
                );
            const before = await writes();
            await fill(web, input, '0');
            await capture(web, `${evidence}-server-draft`);
            await click(web, `${form} button[type=submit]`);
            await see(web, `${field} .settings-error`, 'at least 1');
            await capture(web, `${evidence}-server-invalid`);
            assertEquals(await readSetting(), original);
            assertEquals(await writes(), before);
            await button(web, form, 'Discard changes');
            await click(web, 'a.settings-back');
            await fill(
              web,
              'select[aria-label="Setting category"]',
              'melofon',
              'change',
            );
            await see(web, applied, '1000 (default)');
            await web.evaluate(
              `document.querySelector('.main-region').scrollTop = 0`,
            );
            await capture(web, `${evidence}-server-settings`);
          },
        );

        await step(
          'plugin lifecycle, requested hosts only, and write-only secret set and clear',
          async () => {
            const form = 'form[aria-label="Plugin settings"]';
            const host = '[name="*.images.test"]';
            const secret = '[data-setting="settings.token"]';
            const save = `${form} button[type=submit]`;
            await click(web, 'a[href="#/settings/plugins"]');
            await click(web, 'a[href="#/settings/plugins/fixture"]');
            await see(web, '[aria-label="Plugin status"]', 'State: ready');
            assertEquals(
              await web.evaluate(
                `[...document.querySelectorAll('.schema-hosts input')].map(field => field.name)`,
              ),
              ['fixture.test', '*.images.test'],
            );
            await click(web, '[name="configuration.enabled"]');
            await click(web, host);
            await fill(web, `${secret} input[type=password]`, 'short');
            await click(web, save);
            await see(web, `${secret} .settings-error`, 'at least 8');
            await see(web, '[aria-label="Plugin status"]', 'State: ready');
            assert(
              !(await Deno.readTextFile(`${root}/requests.log`)).includes(
                `PATCH ${prefix}/api/v1/admin/plugins/fixture `,
              ),
            );
            await fill(
              web,
              `${secret} input[type=password]`,
              'disposable-provider-token',
            );
            await click(web, save);
            await see(web, '[aria-label="Plugin status"]', 'State: disabled');
            await see(web, `${secret} .schema-applied`, 'Secret set');
            assertEquals(
              await web.evaluate(
                `document.querySelector(${
                  JSON.stringify(`${secret} input`)
                }).value`,
              ),
              '',
            );
            await click(web, 'a.settings-back');
            await click(web, 'a[href="#/settings/plugins/fixture"]');
            await see(web, `${secret} .schema-applied`, 'Secret set');
            assertEquals(
              await web.evaluate(
                `document.querySelector(${
                  JSON.stringify(`${secret} input`)
                }).value`,
              ),
              '',
            );
            await click(web, '[name="configuration.enabled"]');
            await click(web, `${secret} button.schema-reset`);
            await click(web, save);
            await see(web, '[aria-label="Plugin status"]', 'State: ready');
            await see(
              web,
              '[aria-label="Plugin status"]',
              'Approved hosts: *.images.test',
            );
            await see(web, `${secret} .schema-applied`, 'No secret set');
          },
        );

        await step(
          'path validation, publication-driven scan progress and problem table',
          async () => {
            await click(web, 'a[href="#/settings/libraries"]');
            await see(web, '#screen-heading', 'Libraries & Scans');
            await fill(web, `${addLibrary} [name=name]`, 'Fixture library');
            await fill(web, `${addLibrary} [name=path]`, 'relative/path');
            await click(web, `${addLibrary} button[type=submit]`);
            await see(
              web,
              `${addLibrary} [role=alert]`,
              'Enter an absolute folder path',
            );
            publication = Promise.withResolvers<void>();
            await fill(web, `${addLibrary} [name=path]`, source);
            await click(web, `${addLibrary} button[type=submit]`);
            await see(web, libraries, 'Fixture library');
            await see(web, '[data-scan-state="running"]', 'Scan running');
            publication.resolve();
            await see(web, '[data-scan-state="idle"]', 'No scan running');
            await see(web, problems, 'broken.mp3');
            const firstCompletion = await web.evaluate<number>(
              `Number(document.querySelector('[data-last-scan]').dataset.lastScan)`,
            );
            assert(firstCompletion > 0);
            await click(web, `${libraries} button:first-of-type`);
            await fill(web, `${editLibrary} [name=name]`, 'Renamed library');
            await click(web, `${editLibrary} button[type=submit]`);
            await see(web, libraries, 'Renamed library');
            await fill(
              web,
              `${scanForm} select[aria-label="Scan mode"]`,
              'full',
              'change',
            );
            await fill(
              web,
              `${scanForm} select[aria-label="Scan scope"]`,
              'folder',
              'change',
            );
            const librarySelector =
              `${scanForm} select[aria-label="Scan library"]`;
            await web.poll(
              `document.querySelector(${
                JSON.stringify(librarySelector)
              })?.options[1]?.textContent === 'Renamed library'`,
            );
            const libraryId = await web.evaluate<string>(
              `document.querySelector(${
                JSON.stringify(librarySelector)
              }).options[1].value`,
            );
            await fill(web, librarySelector, libraryId, 'change');
            await fill(web, `${scanForm} [name=path]`, '/outside');
            await click(web, `${scanForm} button[type=submit]`);
            await see(
              web,
              `${scanForm} [role=alert]`,
              'Enter a relative folder path',
            );
            publication = Promise.withResolvers<void>();
            await fill(web, `${scanForm} [name=path]`, '');
            await click(web, `${scanForm} button[type=submit]`);
            await see(web, '[data-scan-state="running"]', 'Scan running');
            publication.resolve();
            await web.poll(
              `document.querySelector('[data-scan-state="idle"]') && Number(document.querySelector('[data-last-scan]').dataset.lastScan) > ${firstCompletion}`,
            );
            await see(web, problems, 'Renamed library');
            await click(web, `${libraries} button:last-of-type`);
            await click(web, `${libraries} button.settings-danger`);
            await see(web, libraries, 'No libraries configured');
            assert((await Deno.stat(`${source}/broken.mp3`)).isFile);
          },
        );

        await step(
          'library refreshes preserve drafts and clear removed selections',
          async (step) => {
            const folders = ['A', 'B', 'C'].map((name) =>
              `${root}/library-${name}`
            );
            for (const folder of folders) await Deno.mkdir(folder);
            const key = await bearer(
              base,
              username,
              password,
              'Library administrator',
            );
            const listPath = 'admin/libraries';
            async function libraryRequest(path: string, init?: RequestInit) {
              return await accountRequest(base, key, path, init);
            }
            async function add(name: string, path: string) {
              const response = await libraryRequest(listPath, {
                method: 'POST',
                body: JSON.stringify({ name, path }),
              });
              assertEquals(response.status, 201);
              return (await response.json()).library.id as string;
            }
            async function remove(id: string) {
              assertEquals(
                (await libraryRequest(`${listPath}/${id}`, {
                  method: 'DELETE',
                })).status,
                204,
              );
            }
            const firstRow = `${libraries} li:first-child`;
            const first = await add('A library', folders[0]);
            await see(web, firstRow, 'A library');
            await button(web, firstRow, 'Edit library');
            await fill(web, `${editLibrary} [name=name]`, 'Unsaved name');
            await fill(web, `${addLibrary} [name=name]`, 'B library');
            await fill(web, `${addLibrary} [name=path]`, folders[1]);
            await button(web, addLibrary, 'Add library');
            await see(web, libraries, 'B library');
            await web.poll(
              `document.querySelector(${
                JSON.stringify(`${addLibrary} [name=name]`)
              })?.value === ''`,
            );
            await step.step(
              'an added library does not discard another draft',
              async () => {
                assertEquals(
                  await web.evaluate(
                    `document.querySelector(${
                      JSON.stringify(`${editLibrary} [name=name]`)
                    })?.value`,
                  ),
                  'Unsaved name',
                );
              },
            );
            await remove(first);
            await see(web, firstRow, 'B library');
            await step.step(
              'another administrator can remove the edited library',
              async () => {
                await see(web, firstRow, 'Edit library');
              },
            );
            const third = await add('C library', folders[2]);
            await see(web, libraries, 'C library');
            const list = await libraryRequest(listPath);
            const { libraries: configured } = await list.json();
            const second = configured.find((item: { name: string }) =>
              item.name === 'B library'
            ).id;
            await button(web, firstRow, 'Remove library');
            await see(web, firstRow, 'Confirm remove library');
            await remove(second);
            await see(web, firstRow, 'C library');
            await step.step(
              'another administrator can remove the library pending confirmation',
              async () => {
                await see(web, firstRow, 'Remove library');
              },
            );
            await remove(third);
            await see(web, libraries, 'No libraries configured');
          },
        );

        await step(
          'review proposals and follow a published lyrics subset',
          async (step) => {
            const sampleFolder = `${root}/proposals`;
            const dataFolder = `${root}/data`;
            await Deno.mkdir(sampleFolder);
            await lyricMp3(`${sampleFolder}/song.mp3`);
            await scansEnded(() =>
              web.evaluate(
                `fetch(${
                  JSON.stringify(`${base}admin/scans/current`)
                }).then(r => r.json())`,
              )
            );
            const library = await createLibraries(fixtureStore).add(
              'Proposal music',
              sampleFolder,
            );
            await scanLibrary(fixtureStore);
            const [song] = await createLibrary(fixtureStore).listSongs({
              offset: 0,
              size: 1,
            });
            const origin = 'https://provenance.invalid/fixture';
            const coverBytes = await Deno.readFile(
              'tests/fixtures/library/Fixture Artist/Fixture Album/cover.jpg',
            );
            const libraryCover = await writeCandidateImage(
              library,
              coverBytes,
              'jpeg',
            );
            const artwork = await writeCandidateImage(
              { path: dataFolder },
              coverBytes,
              'jpeg',
            );
            // Servable bytes that Chromium cannot decode (JPEG SOI + EOI).
            const damaged = await writeCandidateImage(
              library,
              Uint8Array.of(0xff, 0xd8, 0xff, 0xd9),
              'jpeg',
            );
            assert(libraryCover && artwork && damaged);
            const provider = {
              source: 'fixture',
              confidence: 'strong',
              origin,
            } as const;
            const [cover, broken, photo, lyrics, fields] = await fixtureStore
              .candidates
              .addCandidates([
                {
                  ...provider,
                  entityType: 'album',
                  entityId: song.albumId!,
                  libraryId: library.id,
                  kind: 'cover',
                  imageHash: libraryCover.hash,
                  imageExt: libraryCover.ext,
                  details: { matchedTitle: 'Provider album title' },
                },
                {
                  ...provider,
                  entityType: 'album',
                  entityId: song.albumId!,
                  libraryId: library.id,
                  kind: 'cover',
                  imageHash: damaged.hash,
                  imageExt: damaged.ext,
                  details: { matchedTitle: 'Provider album title' },
                },
                {
                  ...provider,
                  origin: 'reference:artist-photo',
                  entityType: 'artist',
                  entityId: song.artistId!,
                  libraryId: null,
                  kind: 'cover',
                  imageHash: artwork.hash,
                  imageExt: artwork.ext,
                },
                {
                  ...provider,
                  entityType: 'song',
                  entityId: song.id,
                  libraryId: library.id,
                  kind: 'lyrics',
                  imageHash: await lyricsCollectionHash(lookupLyrics),
                  imageExt: 'lyrics',
                  details: {
                    lyrics: JSON.parse(
                      JSON.stringify({ origin, entries: lookupLyrics }),
                    ),
                  },
                },
                {
                  ...provider,
                  entityType: 'song',
                  entityId: song.id,
                  libraryId: library.id,
                  kind: 'fields',
                  imageHash: 'metadata-fixture',
                  imageExt: '',
                  details: {
                    current: { title: 'Old song title' },
                    proposed: { title: '<em>Proposed song title</em>' },
                  },
                },
              ]);
            const details = 'section[aria-label="Proposal details"]';
            const preview = `${details} .proposal-preview`;
            const panelQuery = `document.querySelector(${
              JSON.stringify(details)
            })`;
            const boxQuery = `document.querySelector(${
              JSON.stringify(preview)
            })`;
            const sourceSelector =
              `${details} a[href="${origin}"][target="_blank"][rel="noopener noreferrer"]`;
            const imagePath = (id: string) =>
              `${prefix}/api/v1/admin/proposals/${id}/image`;
            async function openProposal(id: string) {
              await click(web, `a[href="#/settings/proposals/${id}"]`);
            }
            async function seeSource() {
              await see(web, sourceSelector, origin);
              await see(web, details, 'Provider album title');
            }
            async function previewSize() {
              return await web.evaluate<number[]>(`(() => {
                const { width, height } = ${boxQuery}.getBoundingClientRect();
                return [width, height];
              })()`);
            }
            await click(web, 'a[href="#/settings/proposals"]');
            await openProposal(cover.id);
            await see(web, `${details} h2`, 'Cover art');
            let loadedSize: number[];
            await step.step(
              'decode same-origin artwork above the decision controls',
              async () => {
                await seeSource();
                await web.poll(`(() => {
                  const img = ${boxQuery}?.querySelector('img');
                  return img?.complete && img.naturalWidth > 0 &&
                    getComputedStyle(img).visibility === 'visible';
                })()`);
                assertEquals(
                  await web.evaluate(`(() => {
                  const box = ${boxQuery};
                  const img = box.querySelector('img');
                  const url = new URL(img.currentSrc);
                  const bounds = box.getBoundingClientRect();
                  const actions = [...${panelQuery}.querySelectorAll('button')];
                  return {
                    origin: url.origin,
                    path: url.pathname,
                    alt: img.alt,
                    square: bounds.width > 0 && bounds.width === bounds.height,
                    placeholder: !!box.querySelector('[role=status]'),
                    decisionsVisibleBelow: actions.length === 2 && actions.every((action) => {
                      const { top, bottom } = action.getBoundingClientRect();
                      return bounds.bottom < top && bottom <= innerHeight;
                    }),
                  };
                })()`),
                  {
                    origin: new URL(page).origin,
                    path: imagePath(cover.id),
                    alt: 'Cover art candidate',
                    square: true,
                    placeholder: false,
                    decisionsVisibleBelow: true,
                  },
                );
                loadedSize = await previewSize();
                await capture(web, `${evidence}-proposals-preview`);
              },
            );
            await step.step(
              'keep the preview square without a candidate file',
              async () => {
                await Deno.remove(
                  candidateImagePath(
                    library,
                    libraryCover.hash,
                    libraryCover.ext,
                  ),
                );
                await click(web, 'a.settings-back');
                await openProposal(cover.id);
                await see(web, preview, 'Preview unavailable');
                await seeSource();
                assertEquals(
                  await web.evaluate(`!!${boxQuery}.querySelector('img')`),
                  false,
                );
                assertEquals(await previewSize(), loadedSize);
                await capture(web, `${evidence}-proposals-missing`);
              },
            );
            await button(web, details, 'Reject proposal');
            await see(web, `${details} [role=status]`, 'rejected');
            await click(web, 'a.settings-back');
            await step.step(
              'remove a failed image and keep its evidence in place',
              async () => {
                await openProposal(broken.id);
                await see(web, preview, 'Preview unavailable');
                await seeSource();
                await web.poll(
                  `performance.getEntriesByName(new URL(${
                    JSON.stringify(imagePath(broken.id))
                  }, location.href).href).some((entry) =>
                entry.initiatorType === 'img' && entry.responseStatus === 200)`,
                );
                assertEquals(
                  await web.evaluate(`!!${boxQuery}.querySelector('img')`),
                  false,
                );
                assertEquals(await previewSize(), loadedSize);
                await capture(web, `${evidence}-proposals-failed`);
              },
            );
            await click(web, 'a.settings-back');
            await openProposal(photo.id);
            await see(web, `${details} h2`, 'Artist photo');
            await web.poll(
              `${boxQuery}?.querySelector('img')?.naturalWidth > 0`,
            );
            await see(web, details, 'reference:artist-photo');
            assertEquals(
              await web.evaluate(
                `document.querySelectorAll(${
                  JSON.stringify(`${details} a`)
                }).length`,
              ),
              0,
            );
            await button(web, details, 'Accept proposal');
            await see(web, `${details} [role=status]`, 'accepted');
            await click(web, 'a.settings-back');
            await openProposal(fields.id);
            await step.step(
              'show proposed and current metadata as text before decisions',
              async () => {
                await see(web, details, 'Old song title');
                await see(web, details, '<em>Proposed song title</em>');
                await web.poll(`(() => {
                const panel = document.querySelector(${
                  JSON.stringify(details)
                });
                const value = [...panel.querySelectorAll('dd')].find((el) =>
                  el.textContent.includes('<em>Proposed song title</em>'));
                const accept = [...panel.querySelectorAll('button')].find((el) =>
                  el.textContent.trim() === 'Accept proposal');
                return value && accept && !value.querySelector('em') &&
                  !panel.querySelector('.proposal-preview, img') &&
                  !!(value.compareDocumentPosition(accept) & Node.DOCUMENT_POSITION_FOLLOWING);
              })()`);
              },
            );
            await click(web, 'a.settings-back');
            await openProposal(lyrics.id);
            await see(web, details, 'Привет');
            assertEquals(
              await web.evaluate(
                `!!${panelQuery}.querySelector('img, .proposal-preview')`,
              ),
              false,
            );
            await click(
              web,
              `${details} .proposal-variant:nth-of-type(2) input`,
            );
            const credential = await bearer(
              base,
              username,
              password,
              'Publication test',
            );
            const setting = await accountRequest(
              base,
              credential,
              'admin/settings',
              {
                method: 'PATCH',
                body: JSON.stringify({
                  changes: [{ key: 'lookups.maxAttempts', value: 1 }],
                }),
              },
            );
            assertEquals(setting.status, 200, await setting.text());
            failLyrics = Promise.withResolvers<void>();
            await button(web, details, 'Accept proposal');
            await web.poll(
              `location.hash.startsWith('#/settings/proposals/') && !location.hash.endsWith(${
                JSON.stringify(lyrics.id)
              })`,
            );
            const subset = await web.evaluate('location.hash');
            assert(
              await step.step(
                'disable decisions during publication and restore them after failure and reload',
                async () => {
                  const decisions =
                    `Array.from(${panelQuery}?.querySelectorAll('button') ?? []).filter((button) => /^(Accept|Reject) proposal$/.test(button.textContent.trim()))`;
                  await see(web, `${details} [role=status]`, 'Publishing...');
                  await web.poll(
                    `${decisions}.length === 2 && ${decisions}.every((button) => button.disabled)`,
                  );
                  failLyrics!.resolve();
                  await see(
                    web,
                    `${details} [role=alert]`,
                    'Could not publish this proposal',
                  );
                  await web.poll(
                    `${decisions}.length === 2 && ${decisions}.every((button) => !button.disabled)`,
                  );
                  await web.evaluate('window.publicationProbe = true');
                  await web.send('Page.reload');
                  await web.poll(
                    `!window.publicationProbe && location.hash === ${
                      JSON.stringify(subset)
                    }`,
                  );
                  await see(
                    web,
                    `${details} [role=alert]`,
                    'Could not publish this proposal',
                  );
                  await web.poll(
                    `${decisions}.length === 2 && ${decisions}.every((button) => !button.disabled)`,
                  );
                  failLyrics = undefined;
                },
              ),
            );
            await button(web, details, 'Accept proposal');
            await see(web, `${details} [role=status]`, 'accepted');
            await see(web, details, 'Another version');
            assert(
              !(await web.evaluate(
                `document.querySelector(${
                  JSON.stringify(details)
                })?.textContent.includes('Привет')`,
              )),
            );
          },
        );

        await step(
          'rescan protocol hats, protect WebUI, and show pending restart',
          async () => {
            await click(web, 'a[href="#/settings/hats"]');
            const hats = 'section[aria-label="Protocol hats"]';
            const ui = `${hats} li:has(h3)`;
            await see(web, hats, 'Required by this WebUI.');
            assert(
              await web.evaluate(
                `Array.from(document.querySelectorAll(${
                  JSON.stringify(ui)
                })).some(el => el.querySelector('h3').textContent === 'ui' && el.querySelector('button').disabled)`,
              ),
            );
            await button(web, hats, 'Rescan hats');
            const ownHat = `[...document.querySelectorAll(${
              JSON.stringify(ui)
            })].find(el => el.querySelector('h3').textContent === 'owntone')`;
            const toggle = (label: string) =>
              web.clickElement(
                `(${ownHat})?.querySelector('button')?.textContent.trim() === ${
                  JSON.stringify(label)
                } ? (${ownHat}).querySelector('button') : null`,
                `${label} owntone hat`,
              );
            await toggle('Deactivate');
            await see(web, `${hats} [role=status]`, 'Restart Melofon');
            await web.poll(
              `(${ownHat})?.textContent.includes('Configured: disabled')`,
            );
            await toggle('Activate');
            await web.poll(
              `(${ownHat})?.textContent.includes('Configured: enabled')`,
            );
          },
        );

        await step(
          'tail, filter, download, and confirm clearing the diagnostic log',
          async () => {
            const panel = 'section[aria-label="Diagnostic log"]';
            await click(web, 'a[href="#/settings/log"]');
            await see(web, `${panel} tbody`, 'HTTP listener ready');
            await fill(
              web,
              `${panel} input[aria-label="Log component"]`,
              'airplay',
            );
            await fill(web, `${panel} select`, 'warn', 'change');
            await click(web, `${panel} button[type=submit]`);
            await see(web, panel, 'No matching log records.');
            await fill(web, `${panel} select`, 'info', 'change');
            await click(web, `${panel} button[type=submit]`);
            await see(web, `${panel} tbody`, 'Connection policy initialized');
            assertEquals(
              await web.evaluate(
                `Array.from(new Set(Array.from(document.querySelectorAll(${
                  JSON.stringify(`${panel} tbody tr td:nth-child(3)`)
                }), el => el.textContent)))`,
              ),
              ['airplay'],
            );
            const fixtureHost = `${evidence}-kitchen-speaker.home`;
            appLogger().event('address_registered', {
              host: fixtureHost,
              preparation: 'fixture',
            });
            await see(web, `${panel} tbody`, fixtureHost);
            await click(web, 'a[href="#/settings/overview"]');
            await click(web, 'a[href="#/settings/log"]');
            await see(web, `${panel} tbody`, 'HTTP listener ready');
            await capture(web, `${evidence}-log`);
            const downloads = `${root}/downloads`;
            await Deno.mkdir(downloads);
            await web.send('Browser.setDownloadBehavior', {
              behavior: 'allow',
              downloadPath: downloads,
            });
            await click(web, `${panel} a[download="melofon.log"]`);
            await eventually(async () => {
              try {
                return (await Deno.readTextFile(`${downloads}/melofon.log`))
                  .includes(fixtureHost);
              } catch (error) {
                if (error instanceof Deno.errors.NotFound) {
                  return false;
                }
                throw error;
              }
            });
            // Other server components can still log after clear (for example,
            // artwork probes). Observe the controlled producer's records.
            await fill(
              web,
              `${panel} input[aria-label="Log component"]`,
              'airplay',
            );
            await click(web, `${panel} button[type=submit]`);
            await see(web, `${panel} tbody`, fixtureHost);
            await button(web, panel, 'Clear log');
            await button(web, 'dialog[open]', 'Cancel');
            // The close event dismisses the confirmation after the native
            // dialog closes. Wait for the dialog to leave before reopening.
            await web.poll(
              `!document.querySelector('dialog:has(.log-confirmation)')`,
            );
            await see(web, `${panel} tbody`, fixtureHost);
            await button(web, panel, 'Clear log');
            await button(web, 'dialog[open]', 'Clear records');
            await see(web, panel, 'No matching log records.');
            appLogger().event('address_registered', {
              host: 'hallway-speaker.home',
              preparation: 'fixture',
            });
            await see(web, `${panel} tbody`, 'hallway-speaker.home');
          },
        );

        await step(
          'non-admin routes mount no admin requests, then typed deletion',
          async () => {
            await click(web, '.settings-nav a[href="#/settings"]');
            await click(web, '.settings-account button');
            await login(web, reader, resetPass);
            await see(web, '.settings-account', 'A fixture reader');
            assertEquals(
              await web.evaluate(
                `!!document.querySelector('.settings-nav h2, .settings-nav a[href="#/settings/proposals"]')`,
              ),
              false,
            );
            const logPath = `${root}/requests.log`;
            const before =
              (await Deno.readTextFile(logPath)).split('\n').length;
            for (
              const hash of [
                '#/settings/overview',
                '#/settings/users',
                readerHash,
                '#/settings/libraries',
                '#/settings/server',
                '#/settings/server/melofon.logPageRecords',
                '#/settings/plugins',
                '#/settings/plugins/fixture',
                '#/settings/proposals',
                '#/settings/proposals/fixture',
                '#/settings/hats',
                '#/settings/log',
              ]
            ) {
              await web.evaluate(`location.hash = ${JSON.stringify(hash)}`);
              await web.poll(
                `document.querySelector('.settings-page [role="status"]')?.textContent.includes('not available') && location.hash === ${
                  JSON.stringify(hash)
                }`,
              );
            }
            const added = (await Deno.readTextFile(logPath)).split('\n').slice(
              before - 1,
            ).join('\n');
            assert(!added.includes(`${prefix}/api/v1/admin/`), added);
            assert(!added.includes(`${prefix}/api/v1/statistics`), added);
          },
        );
        await step(
          'self-service profile, preferences, bookmarks, sessions and password',
          () =>
            verifyAccount(web, page, base, reader, resetPass),
        );
        await step(
          'capture Account with sharing enabled, then verify typed deletion',
          async () => {
            await click(web, '.settings-account button');
            const captureKey = await bearer(
              base,
              username,
              password,
              'Fixture setup',
            );
            for (
              const [path, body] of [
                ['me', { displayName: 'Settings Administrator' }],
                ['admin/settings', {
                  changes: [{ key: 'sharing.enabled', value: true }],
                }],
              ] as const
            ) {
              const reply = await accountRequest(base, captureKey, path, {
                method: 'PATCH',
                body: JSON.stringify(body),
              });
              assertEquals(reply.status, 200);
              await reply.body?.cancel();
            }
            await login(web, username, password);
            await see(web, '.settings-account p', 'Settings Administrator');
            await see(web, 'section[aria-label="Preferences"]', 'ReplayGain');
            await see(
              web,
              '.settings-nav a[href="#/settings/shares"]',
              'Shares',
            );
            await web.evaluate(
              `document.querySelector('.main-region').scrollTop = 0`,
            );
            await capture(web, `${evidence}-account`);
            await web.evaluate(`location.hash = ${JSON.stringify(readerHash)}`);
            await see(web, deleteUser, reader);
            await fill(web, `${deleteUser} [name=confirmation]`, 'wrong');
            assert(
              await web.evaluate(
                `document.querySelector(${
                  JSON.stringify(`${deleteUser} button`)
                }).disabled`,
              ),
            );
            await fill(web, `${deleteUser} [name=confirmation]`, reader);
            await click(web, `${deleteUser} button`);
            await see(web, userRows, username);
            assert(
              !await web.evaluate(
                `document.querySelector(${
                  JSON.stringify(userRows)
                }).textContent.includes(${JSON.stringify(reader)})`,
              ),
            );
          },
        );
        assertEquals(await web.evaluate('location.pathname'), `${prefix}/`);
        assertEquals(web.exceptions, []);
      } finally {
        publication?.resolve();
        failLyrics?.resolve();
        await cleanupBrowserFixture(
          root,
          fixtureIngress,
          function closeChromium() {
            return browser?.close();
          },
          function shutDownMelofon() {
            return server?.shutdown();
          },
        );
      }
    },
  );
}
