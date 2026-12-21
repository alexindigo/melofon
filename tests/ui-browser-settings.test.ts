import { assert, assertEquals } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import { startServer } from '../src/server.ts';
import { openStore } from '../src/store/index.ts';
import {
  browserIngress,
  browserTestsIgnored,
  chromium,
} from './helpers/browser.ts';
import { lookupManifest, lookupPlugin } from './helpers/lookup.ts';
import { reservePorts } from './helpers/ports.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
const origin = 'http://melofon.home';
const username = 'settings-admin';
const password = 'settings-browser-password';

async function click(browser: Browser, selector: string): Promise<void> {
  const element = `document.querySelector(${JSON.stringify(selector)})`;
  await browser.poll(`${element}?.matches(':not(:disabled)')`);
  const at = await browser.evaluate<{ x: number; y: number }>(`(() => {
    const el = ${element};
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const box = el.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await browser.send('Input.dispatchMouseEvent', {
      ...at,
      type,
      button: 'left',
      clickCount: 1,
    });
  }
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
    signal: AbortSignal.timeout(5000),
  });
  assertEquals(reply.status, 201);
  return (await reply.json()).key as string;
}

const ignore = await browserTestsIgnored();
for (const prefix of ['', '/music']) {
  Deno.test(
    { name: `WebUI browser: admin settings at ${prefix}/`, ignore },
    async (t) => {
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
      let stopIngress: (() => Promise<void>) | undefined;
      let browser: Browser | undefined;
      let publication: PromiseWithResolvers<void> | undefined;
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
            return {
              ...store,
              catalog: {
                ...store.catalog,
                // Hold the real scan at publication so running -> idle does not
                // depend on the relative speed of the scanner and Chromium.
                async replaceCatalog(...input) {
                  await publication?.promise;
                  return await store.catalog.replaceCatalog(...input);
                },
              },
            };
          },
        });
        assert(!server.setupMode);
        stopIngress = await browserIngress(`http://127.0.0.1:${port}`, root);
        const web = browser = await chromium();
        await web.send('Emulation.setDeviceMetricsOverride', {
          width: 1360,
          height: 950,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await web.send('Page.navigate', { url: `${page}#/settings/overview` });
        await login(web, username, password);

        await t.step('diagnostics and last administrator guard', async () => {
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

        await t.step(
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
        await t.step(
          'a concurrent settings edit is not silently overwritten; reset restores the default',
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
            await fill(web, input, '25');
            const credential = await bearer(
              base,
              username,
              password,
              'Concurrent editor',
            );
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
              signal: AbortSignal.timeout(5000),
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
            // Deep link loads the per-key API and sees the persisted value.
            await web.evaluate(`location.hash = '#/settings/server/${key}'`);
            await see(web, 'a.settings-back', 'All server settings');
            await see(web, applied, '75 (stored)');
            await click(web, `${field} button.schema-reset`);
            await click(web, `${form} button[type=submit]`);
            await see(web, applied, '1000 (default)');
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

        await t.step(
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

        await t.step(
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
            await click(web, `${libraries} button:nth-of-type(2)`);
            await click(web, `${libraries} button.settings-danger`);
            await see(web, libraries, 'No libraries configured');
            assert((await Deno.stat(`${source}/broken.mp3`)).isFile);
          },
        );

        await t.step(
          'non-admin routes mount no admin requests, then typed deletion',
          async () => {
            await click(web, '.settings-nav a[href="#/settings"]');
            await click(web, '.settings-account button');
            await login(web, reader, resetPass);
            await see(web, '.settings-account', 'A fixture reader');
            assertEquals(
              await web.evaluate(
                `document.querySelectorAll('.settings-nav a').length`,
              ),
              1,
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
            await web.evaluate(`location.hash = '#/settings'`);
            await click(web, '.settings-account button');
            await login(web, username, password);
            await see(web, '.settings-account', username);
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
        try {
          await browser?.close();
        } finally {
          try {
            await server?.shutdown();
          } finally {
            await stopIngress?.();
            await Deno.remove(root, { recursive: true });
          }
        }
      }
    },
  );
}
