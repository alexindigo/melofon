import { assert, assertEquals } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { startServer } from '../src/server.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { readTextTags, writeTags } from '../src/tags.ts';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { waitForBrowser } from './helpers/browser-wait.ts';
import { eventually, scansEnded } from './helpers/lookup.ts';
import { reservePorts } from './helpers/ports.ts';
import { tagged } from './helpers/tagged.ts';
import { hangGuard } from './helpers/http.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
const origin = 'http://melofon.home';
const username = 'tag-review-admin';
const password = 'tag-review-fixture-password';

async function fill(
  web: Browser,
  selector: string,
  value: string,
  event = 'input',
) {
  await web.poll(
    `document.querySelector(${
      JSON.stringify(selector)
    })?.matches(':not(:disabled)')`,
  );
  await web.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    element.value = ${JSON.stringify(value)};
    element.dispatchEvent(new Event(${JSON.stringify(event)}, {bubbles:true}));
  })()`);
}
async function see(web: Browser, selector: string, text: string) {
  await web.poll(
    `document.querySelector(${
      JSON.stringify(selector)
    })?.textContent.includes(${JSON.stringify(text)})`,
  );
}
async function key(web: Browser, key: string) {
  const windowsVirtualKeyCode = key === 'Enter' ? 13 : 9;
  await web.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key,
    code: key,
    windowsVirtualKeyCode,
    ...(key === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {}),
  });
  await web.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code: key,
    windowsVirtualKeyCode,
  });
}
async function keyboardActivate(web: Browser, selector: string, label: string) {
  // Start at the document and use real Tab events, not DOM focus/click.
  await web.send('Page.reload');
  await web.poll(`!!document.querySelector(${JSON.stringify(selector)})`);
  for (let i = 0; i < 180; i++) {
    const match = await web.evaluate(
      `document.activeElement.matches(${JSON.stringify(selector)}) &&
      document.activeElement.textContent.trim() === ${JSON.stringify(label)}`,
    );
    if (match) {
      await key(web, 'Enter');
      return;
    }
    await key(web, 'Tab');
  }
  throw new Error(`Keyboard could not reach ${selector} ${label}`);
}
async function viewport(web: Browser, width: number, height = 950) {
  await web.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await web.poll(`innerWidth === ${width} && innerHeight === ${height}`);
  await web.evaluate(
    `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`,
  );
}
async function captureViewport(web: Browser, name: string) {
  const scratch = Deno.env.get('TMPDIR');
  assert(scratch?.startsWith('/app/.test-tmp/'));
  const clip = await web.evaluate(
    `({ x: 0, y: 0, width: innerWidth, height: innerHeight, scale: 1 })`,
  );
  const { data } = await web.send<{ data: string }>('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    clip,
  });
  await Deno.writeFile(`${scratch}/${name}.png`, decodeBase64(data));
}
async function capture(web: Browser, name: string) {
  const height = await web.evaluate<number>(
    `document.querySelector('.main-region').scrollHeight + 180`,
  );
  await viewport(web, 1280, Math.max(950, height));
  await web.evaluate(`document.querySelector('.main-region').scrollTop = 0`);
  await captureViewport(web, name);
  await viewport(web, 1280);
}
async function noClipping(web: Browser) {
  assertEquals(
    await web.evaluate(`(() => {
    const main = document.querySelector('.main-region');
    const values = [...document.querySelectorAll('.tag-fix-value')];
    return {
      pageOverflow: document.documentElement.scrollWidth > innerWidth,
      mainOverflow: main.scrollWidth > main.clientWidth,
      clippedValues: values.filter(el => el.scrollWidth > el.clientWidth + 1 ||
        getComputedStyle(el).textOverflow === 'ellipsis' ||
        getComputedStyle(el).whiteSpace === 'nowrap').length,
      diffIsNonColor: !!document.querySelector('.tag-fix-value del'),
    };
  })()`),
    {
      pageOverflow: false,
      mainOverflow: false,
      clippedValues: 0,
      diffIsNonColor: true,
    },
  );
}

Deno.test({
  name: 'Chromium keyboard activates a native review button',
  ignore: await browserTestsIgnored(),
}, async () => {
  const web = await chromium();
  try {
    await web.evaluate(`(() => {
      document.body.innerHTML = '<button>Apply</button>';
      window.hit = 0;
      document.querySelector('button').addEventListener('click', () => hit++);
    })()`);
    await key(web, 'Tab');
    await key(web, 'Enter');
    assertEquals(await web.evaluate('window.hit'), 1);
  } finally {
    await web.close();
  }
});

for (
  const scenario of [
    { variant: 'ordinary', order: [0, 1, 2, 3, 4, 5], name: 'ordinary' },
    { variant: 'varied', order: [0, 1, 2, 3, 4, 5], name: 'varied' },
    {
      variant: 'varied',
      order: [4, 2, 0, 5, 1, 3],
      name: 'varied encoding-first',
    },
    {
      variant: 'varied',
      order: [4, 2, 0, 5, 1, 3],
      name: 'varied encoding-first reconciliation after selection',
      reconciliationOrder: 'before-batch',
    },
  ]
) {
  const { variant } = scenario;
  Deno.test({
    name:
      `WebUI browser: tag fixes ${scenario.name} review writes generated files, partial fields, batch failures, keyboard, reload and undo`,
    ignore: await browserTestsIgnored(),
  }, async (t) => {
    const root = await Deno.makeTempDir({ prefix: 'melofon-tag-review-' });
    using sockets = reservePorts(3);
    const [port, own, ws] = sockets.ports;
    const page = `${origin}/music/`;
    const base = `${page}api/v1/`;
    const source = `${root}/generated`;
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    let ingress: BrowserIngress | undefined;
    let browser: Browser | undefined;
    let store!: Awaited<ReturnType<typeof openStore>>;
    const held = new Map<string, PromiseWithResolvers<void>>();
    const failing = new Set<string>();
    const scanEntered = Promise.withResolvers<void>();
    const scanRelease = Promise.withResolvers<void>();
    let holdScan = false;
    function armFollowupScan() {
      holdScan = true;
    }
    async function waitForFollowupScanEntry() {
      await waitForBrowser(
        'publication follow-up scan held',
        scanEntered.promise,
      );
    }
    function releaseFollowupScan() {
      holdScan = false;
      scanRelease.resolve();
    }
    async function holdFollowupScan() {
      if (!holdScan) return;
      scanEntered.resolve();
      await waitForBrowser(
        'release publication follow-up scan',
        scanRelease.promise,
        60_000,
      );
    }
    async function step(name: string, run: () => Promise<void>) {
      const passed = await t.step(name, run);
      if (!passed && browser) {
        await captureViewport(browser, `tag-review-${variant}-failure`);
        console.log(
          'TAG GEOMETRY',
          JSON.stringify(
            await browser.evaluate(`({
          rows: [...document.querySelectorAll('[data-proposal]')].map(el => ({
            height: el.getBoundingClientRect().height,
            top: el.getBoundingClientRect().top,
            title: el.querySelector('h3')?.getBoundingClientRect().height,
            fields: el.querySelector('.tag-fix-fields')?.getBoundingClientRect().height,
          })),
          toolbar: document.querySelector('.proposal-batch-bar')?.getBoundingClientRect().toJSON(),
          actions: document.querySelector('.proposal-batch-actions')?.getBoundingClientRect().toJSON(),
        })`),
          ),
        );
        console.log(
          'TAG REVIEW DIAGNOSTIC',
          await browser.evaluate(`({
        hash: location.hash,
        focus: document.activeElement.outerHTML,
        text: document.querySelector('.settings-page')?.innerText,
      })`),
        );
        console.log(
          'TAG REVIEW REQUESTS',
          await Deno.readTextFile(`${root}/requests.log`),
        );
        console.log('TAG REVIEW EXCEPTIONS', browser.exceptions);
      }
      assert(passed, name);
    }
    try {
      await Deno.mkdir(source);
      const titles = variant === 'ordinary'
        ? [
          'River Song',
          'Winter Sky',
          'Glass/Water',
          'Satin Morning',
          'Dawn Chorus',
          'The Harbor',
        ]
        : [
          'Midnight on the River',
          'Придуманная мелодия над тихим городом под длинным зимним небом среди далёких облаков',
          'Glass/Water',
          'Unter dem weiten Abendhimmel zwischen stillen Feldern und wandernden Wolken',
          'Придуманный рассвет',
          'Down to the Harbor',
        ];
      const artists = [
        'The Paper Lanterns',
        'Severnye Ogni',
        'Luma/Nova',
        'Elisa Voss',
        'Nika Belova',
        'The Cedar Trio',
      ];
      for (const [index, title] of titles.entries()) {
        const encoding = variant === 'varied' && index === 4;
        await tagged(`${source}/${index}.mp3`, {
          TIT2: encoding
            ? new TextDecoder('windows-1252').decode(
              new TextEncoder().encode(title),
            )
            : `${index === 0 ? `${artists[index]} - ` : ''}${title}${
              variant === 'ordinary'
                ? ' (4K)'
                : ' (Official Video) [dQw4w9WgXcQ]'
            }`,
          TPE1: artists[index],
          TALB: encoding ? 'Morning Sketches\u200B' : [
            'Paper Boats',
            'Winter Cities',
            'Prism Studies',
            'Abendwege',
            'Morning Sketches',
            'Tide Tables',
          ][index],
          TPE2: artists[index],
          TCON: 'People & Blogs',
        });
      }
      const originals = await Promise.all(
        titles.map((_, index) => readTextTags(`${source}/${index}.mp3`)),
      );
      sockets.release();
      server = await startServer({
        exit: (code) => assertEquals(code, 0),
        env: {
          MELOFON_DATA: `${root}/data`,
          MELOFON_SECRET: 'generated-tag-review-secret',
          MELOFON_USER: username,
          MELOFON_PASSWORD: password,
          MELOFON_LISTEN: `0.0.0.0:${port}`,
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_BASE_URL: `${origin}/music`,
          MELOFON_AIRPLAY_MDNS: 'off',
        },
        async openStore(...args) {
          store = await openStore(...args);
          return {
            ...store,
            catalog: {
              ...store.catalog,
              async scanFilesSnapshot(...args) {
                // Hold before the store acquires its database slot.
                await holdFollowupScan();
                return await store.catalog.scanFilesSnapshot(...args);
              },
            },
            candidates: {
              ...store.candidates,
              async stageFieldPublication(...args) {
                const id = args[0].id;
                const gate = held.get(id);
                if (gate) {
                  await waitForBrowser(
                    'release generated tag write',
                    gate.promise,
                    60_000,
                  );
                }
                if (failing.has(id)) {
                  throw new Error('Generated fixture publication failure');
                }
                return await store.candidates.stageFieldPublication(...args);
              },
            },
          };
        },
      });
      const fixtureIngress = ingress = browserIngress(
        `http://127.0.0.1:${port}`,
        root,
      );
      await fixtureIngress.start();
      const login = await fetch(`${base}session`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username,
          password,
          use: 'bearer',
          deviceName: 'Tag fixture',
        }),
        signal: hangGuard(),
      });
      assertEquals(login.status, 201);
      const credential = (await login.json()).key;
      const request = async function request(
        path: string,
        method = 'GET',
        body?: unknown,
      ) {
        const reply = await fetch(`${base}${path}`, {
          method,
          headers: {
            Origin: origin,
            Authorization: `Bearer ${credential}`,
            'Content-Type': 'application/json',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: hangGuard(),
        });
        assertEquals(reply.status, 200, await reply.clone().text());
        return await reply.json();
      };
      await request('admin/settings', 'PATCH', {
        changes: [{ key: 'lookups.maxAttempts', value: 1 }],
      });
      await scansEnded(() => request('admin/scans/current'));
      await createLibraries(store).add('Generated review music', source);
      await scanLibrary(store);
      const proposals =
        (await request('admin/proposals?kind=fields&state=open'))
          .proposals as {
            id: string;
            entityId: string;
            details: { fields: { title: { after: string[] } } };
          }[];
      assertEquals(proposals.length, 6);
      const ids = titles.map((title) =>
        proposals.find((item) => item.details.fields.title.after[0] === title)!
          .id
      );
      const row = (index: number) => `[data-proposal="${ids[index]}"]`;
      for (const [index, song] of scenario.order.entries()) {
        await rawSql(store).run(
          `UPDATE candidates SET found_at = to_timestamp(${
            100000 - index
          } / 1000.0) WHERE id = '${ids[song].replaceAll("'", "''")}'`,
        );
      }
      const web = browser = await chromium();
      await web.send('Emulation.setTimezoneOverride', {
        timezoneId: 'America/Los_Angeles',
      });
      await viewport(web, 1280);
      await web.send('Page.navigate', {
        url: `${page}#/settings/proposals?filter=tags`,
      });
      await fill(web, '.sign-in [name=username]', username);
      await fill(web, '.sign-in [name=password]', password);
      await web.click('.sign-in button[type=submit]');
      await see(web, '#screen-heading', 'Suggestions');
      await see(web, row(0), titles[0]);
      assertEquals(
        await web.evaluate<string[]>(
          `[...document.querySelectorAll('[data-proposal]')].map(el => el.dataset.proposal)`,
        ),
        scenario.order.map((index) => ids[index]),
      );
      await step(
        'scan suggestions, exact before/after, batched song resolution, responsive long Russian/German values',
        async () => {
          await web.poll(
            `document.querySelectorAll('[data-proposal]').length === 6`,
          );
          await web.poll(
            `!!document.querySelector('${
              row(0)
            } h3 a[href^="#/library/albums/"]')`,
          );
          await see(web, row(0), 'Downloaded title');
          await see(web, row(0), '(empty)');
          const log = await Deno.readTextFile(`${root}/requests.log`);
          assert(log.includes('GET /music/api/v1/songs?ids='), log);
          assert(
            !/GET \/music\/api\/v1\/songs\/[^ /]+ 200/.test(log),
            'Song labels use batches, not one request per row',
          );
          if (variant === 'ordinary') {
            const density = await web.evaluate<
              { height: number; rows: unknown[] }
            >(`(() => {
            const rows = [...document.querySelectorAll('[data-proposal]')];
            return {
              height: rows.at(-1).getBoundingClientRect().bottom - rows[0].getBoundingClientRect().top,
              rows: rows.map(el => ({height: el.getBoundingClientRect().height,
                title: el.querySelector('h3').textContent,
                width: el.getBoundingClientRect().width,
                top: el.querySelector('.tag-fix-top').getBoundingClientRect().height,
                fields: el.querySelector('.tag-fix-fields').getBoundingClientRect().height,
                context: el.querySelector('.tag-fix-song p').getBoundingClientRect().height,
              })),
            };
          })()`);
            assert(
              density.height <= 800,
              `Six ordinary two-field fixes fit in 800 px; actual ${
                JSON.stringify(density)
              }`,
            );
            console.log(`Tag review density: six rows in ${density.height}px`);
          }
          const top = await web.evaluate<number>(
            `document.querySelector('${row(0)}').getBoundingClientRect().top`,
          );
          assertEquals(
            await web.evaluate(
              `document.querySelectorAll('.proposal-batch-actions button').length`,
            ),
            0,
          );
          await web.click('input[aria-label="Select all on this page"]');
          assert(
            await web.evaluate(`(() => {
            const fields = [...document.querySelector('${
              row(0)
            }').querySelectorAll('.tag-fix-before')];
            return fields.length === 2 && Math.abs(fields[0].getBoundingClientRect().left - fields[1].getBoundingClientRect().left) < 0.5;
          })()`),
            'Field values share a structural column',
          );
          await web.evaluate(
            `document.querySelector('.main-region').scrollTop += 400`,
          );
          assert(
            await web.evaluate(`(() => {
            const main = document.querySelector('.main-region');
            const bar = document.querySelector('.proposal-batch-bar');
            const top = main.getBoundingClientRect().top;
            return bar.getBoundingClientRect().top >= top &&
              bar.getBoundingClientRect().top <= top + parseFloat(getComputedStyle(main).paddingTop) + 1;
          })()`),
            'Batch controls remain at the top while scrolling',
          );
          await web.evaluate(
            `document.querySelector('.main-region').scrollTop = 0`,
          );
          assert(
            await web.evaluate(
              `Math.abs(document.querySelector('${
                row(0)
              }').getBoundingClientRect().top - ${top}) < 0.5`,
            ),
            'Selection toolbar does not shift rows',
          );
          await web.click('input[aria-label="Select all on this page"]');
          for (const width of [960, 1280, 390]) {
            await viewport(web, width);
            await noClipping(web);
            await captureViewport(web, `tag-fixes-${width}`);
          }
          await web.evaluate(
            `document.querySelector('${
              row(5)
            }').scrollIntoView({block: 'center'})`,
          );
          await captureViewport(web, 'tag-fixes-390-row');
          await viewport(web, 1280);
          await capture(web, 'tag-fixes-list');
        },
      );
      await step(
        'filters live in the address and browser Back restores them',
        async () => {
          await fill(
            web,
            'select[aria-label="Suggestion type"]',
            'covers',
            'change',
          );
          await web.poll(
            `location.hash === '#/settings/proposals?filter=covers'`,
          );
          await see(web, '.settings-page', 'No matching proposals');
          await web.evaluate('history.back()');
          await see(web, row(0), titles[0]);
          assertEquals(
            await web.evaluate(
              `document.querySelector('select[aria-label="Suggestion type"]').value`,
            ),
            'tags',
          );
        },
      );
      await step(
        'keyboard Apply waits for verified publication, keeps row positions and moves focus',
        async () => {
          await viewport(web, 390);
          await noClipping(web);
          assert(
            await web.evaluate(`(() => {
          const button = [...document.querySelectorAll('${
              row(0)
            } button')].find(el => el.textContent.trim() === 'Apply');
          const rect = button.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= innerWidth;
        })()`),
            'Apply is horizontally visible at 390 px',
          );
          held.set(ids[0], Promise.withResolvers<void>());
          await keyboardActivate(web, `${row(0)} button`, 'Apply');
          await see(web, `${row(0)} [role=status]`, 'Applying');
          assertEquals(await readTextTags(`${source}/0.mp3`), originals[0]);
          assertEquals(
            await web.evaluate(
              `document.querySelector('${
                row(0)
              } [role=status]').textContent.includes('Applied')`,
            ),
            false,
          );
          const ordered = await web.evaluate<string[]>(
            `[...document.querySelectorAll('[data-proposal]')].map(el => el.dataset.proposal)`,
          );
          const nextId =
            ordered[(ordered.indexOf(ids[0]) + 1) % ordered.length];
          await web.poll(
            `document.activeElement.closest('[data-proposal]')?.dataset.proposal === ${
              JSON.stringify(nextId)
            }`,
          );
          held.get(ids[0])!.resolve();
          held.delete(ids[0]);
          await see(web, `${row(0)} [role=status]`, 'Applied');
          await web.poll(
            `document.querySelector('${row(0)} h3')?.textContent === ${
              JSON.stringify(titles[0])
            }`,
          );
          await viewport(web, 1280);
          assertEquals((await readTextTags(`${source}/0.mp3`)).title, [
            titles[0],
          ]);
          assertEquals((await readTextTags(`${source}/0.mp3`)).genre, null);
          assertEquals(
            await web.evaluate(
              `[...document.querySelectorAll('[data-proposal]')].map(el => el.dataset.proposal)`,
            ),
            ordered,
          );
        },
      );
      await step(
        'undo refuses a changed file, then restores original values with no expiry after reload',
        async () => {
          await writeTags(`${source}/0.mp3`, {
            text: { title: ['An external change'] },
          });
          const changed = await Deno.readFile(`${source}/0.mp3`);
          await web.click(`${row(0)} button`, 'Undo');
          await see(web, `${row(0)} [role=alert]`, 'left alone');
          assertEquals(await Deno.readFile(`${source}/0.mp3`), changed);
          await writeTags(`${source}/0.mp3`, { text: { title: [titles[0]] } });
          // Undone proves publication, not completion of its follow-up scan.
          armFollowupScan();
          await web.click(`${row(0)} button`, 'Undo');
          await see(web, `${row(0)} [role=status]`, 'Undone');
          assertEquals(await readTextTags(`${source}/0.mp3`), originals[0]);
        },
      );
      await step(
        scenario.reconciliationOrder === 'before-batch'
          ? 'reconciliation withdraws a selected stale row before the remaining batch applies'
          : 'batch applies independent rows and keeps one failed row selected with its reason',
        async () => {
          try {
            await waitForFollowupScanEntry();
            await writeTags(`${source}/2.mp3`, {
              text: { title: ['Changed outside Melofon'] },
            });
            const changedBytes = await Deno.readFile(`${source}/2.mp3`);
            const changedTags = await readTextTags(`${source}/2.mp3`);
            await web.click(`${row(1)} input[aria-label="Select tag fix"]`);
            await see(web, '.proposal-batch-actions', 'Apply 1 fix');
            assertEquals(
              await web.evaluate(
                `document.querySelector('.proposal-batch-actions button').textContent.trim()`,
              ),
              'Apply 1 fix',
            );
            await web.click(`${row(2)} input[aria-label="Select tag fix"]`);
            if (scenario.reconciliationOrder === 'before-batch') {
              await see(web, '.proposal-batch-actions', 'Apply 2 fixes');
              assertEquals(
                await web.evaluate(
                  `document.querySelector('${row(2)} input').checked`,
                ),
                true,
              );
              releaseFollowupScan();
              await see(
                web,
                `${row(2)} [role=status]`,
                'Suggestion no longer available',
              );
              assertEquals(
                await web.evaluate(`({
                  checked: document.querySelector('${row(2)} input').checked,
                  disabled: document.querySelector('${row(2)} input').disabled,
                  remainingSelected: document.querySelector('${
                  row(1)
                } input').checked,
                  apply: [...document.querySelectorAll('.proposal-batch-actions button')]
                    .map(el => el.textContent.trim()).filter(label => label.startsWith('Apply ')),
                })`),
                {
                  checked: false,
                  disabled: true,
                  remainingSelected: true,
                  apply: ['Apply 1 fix'],
                },
              );
              await web.click('.proposal-batch-actions button', 'Apply 1 fix');
              await see(web, `${row(1)} [role=status]`, 'Applied');
              await see(
                web,
                `${row(2)} [role=status]`,
                'Suggestion no longer available',
              );
              assertEquals(
                await Deno.readFile(`${source}/2.mp3`),
                changedBytes,
              );
              assertEquals(await readTextTags(`${source}/2.mp3`), changedTags);
            } else {
              await web.click(
                '.proposal-batch-actions button',
                'Apply 2 fixes',
              );
              await see(web, `${row(1)} [role=status]`, 'Applied');
              await see(web, `${row(2)} [role=alert]`, 'left alone');
              assertEquals(
                await web.evaluate(
                  `document.querySelector('${row(2)} input').checked`,
                ),
                true,
              );
            }
            assertEquals(
              await web.evaluate(
                `document.querySelector('${row(1)} input').checked`,
              ),
              false,
            );
            assertEquals((await readTextTags(`${source}/1.mp3`)).title, [
              titles[1],
            ]);
            assertEquals((await readTextTags(`${source}/2.mp3`)).title, [
              'Changed outside Melofon',
            ]);
          } finally {
            releaseFollowupScan();
          }
        },
      );
      await step(
        'partial field checkboxes write only selected fields; reload exposes persisted undo',
        async () => {
          await web.click(`${row(3)} button`, 'Choose fields');
          await see(web, `${row(3)} .tag-fix-fields`, 'People & Blogs');
          await web.click(`${row(3)} input[aria-label="Apply Genre"]`);
          await web.click(`${row(3)} button`, 'Apply');
          await see(web, `${row(3)} [role=status]`, 'Applied');
          assertEquals((await readTextTags(`${source}/3.mp3`)).title, [
            titles[3],
          ]);
          assertEquals(
            (await readTextTags(`${source}/3.mp3`)).genre,
            originals[3].genre,
          );
          await see(web, row(3), 'Left as it was');
          await web.evaluate(
            `location.hash = '#/settings/proposals/${
              ids[3]
            }?filter=tags&decided=1'`,
          );
          await web.send('Page.reload');
          await see(web, `${row(3)} [role=status]`, 'Applied');
          await web.click(`${row(3)} button`, 'Undo');
          await see(web, `${row(3)} [role=status]`, 'Undone');
          assertEquals(await readTextTags(`${source}/3.mp3`), originals[3]);
          await web.click('a.settings-back');
        },
      );
      await step(
        'dismiss leaves tags unchanged; terminal failed publication can be retried',
        async () => {
          await web.click(`${row(4)} button`, 'Dismiss');
          await see(web, `${row(4)} [role=status]`, 'Dismissed');
          assertEquals(await readTextTags(`${source}/4.mp3`), originals[4]);
          failing.add(ids[5]);
          await web.click(`${row(5)} button`, 'Apply');
          await see(web, `${row(5)} [role=status]`, 'Failed');
          assertEquals(await readTextTags(`${source}/5.mp3`), originals[5]);
          failing.delete(ids[5]);
          await web.click(`${row(5)} button`, 'Try again');
          await see(web, `${row(5)} [role=status]`, 'Applied');
          assertEquals((await readTextTags(`${source}/5.mp3`)).title, [
            titles[5],
          ]);
        },
      );
      await step(
        'decided filter and reload retain applied Undo and dismissed history',
        async () => {
          if (!await web.evaluate(`location.hash.includes('decided=1')`)) {
            await web.click('input[aria-label="Include decided proposals"]');
          }
          await web.poll(`location.hash.includes('decided=1')`);
          await see(web, `${row(1)} [role=status]`, 'Applied');
          await see(web, `${row(0)} [role=status]`, 'Undone');
          await web.send('Page.reload');
          await see(web, `${row(1)} [role=status]`, 'Applied');
          await web.poll(
            `document.querySelector('${row(1)} h3')?.textContent === ${
              JSON.stringify(titles[1])
            }`,
          );
          await web.click(`${row(1)} button`, 'Undo');
          await see(web, `${row(1)} [role=status]`, 'Undone');
          assertEquals(await readTextTags(`${source}/1.mp3`), originals[1]);
          await capture(web, 'tag-fixes-undone');
          await noClipping(web);
        },
      );
      assertEquals(web.exceptions, []);
      await eventually(async () =>
        (await store.candidates.proposal(ids[1]))?.state === 'rejected'
      );
      if (scenario.name === 'ordinary') {
        await step(
          'a decision pins fifty rows but explicit next suggestions reaches the unshown file',
          async () => {
            for (let index = 0; index < 51; index++) {
              await tagged(`${source}/next-${index}.mp3`, {
                TIT2: `Fixture Artist - Next ${index}`,
                TPE1: 'Fixture Artist',
              });
            }
            await scansEnded(() => request('admin/scans/current'));
            await scanLibrary(store);
            const remaining = await request(
              'admin/proposals?kind=fields&state=open&limit=200',
            );
            assertEquals(remaining.proposals.length, 51);
            await web.evaluate(
              `location.hash = '#/settings/proposals?filter=tags'`,
            );
            await web.poll(
              `document.querySelectorAll('[data-proposal]').length === 50`,
            );
            const pinned = await web.evaluate<string[]>(
              `[...document.querySelectorAll('[data-proposal]')].map(el => el.dataset.proposal)`,
            );
            const hidden =
              remaining.proposals.find((proposal: { id: string }) =>
                !pinned.includes(proposal.id)
              ).id;
            await web.click(`[data-proposal="${pinned[0]}"] button`, 'Dismiss');
            await see(
              web,
              `[data-proposal="${pinned[0]}"] [role=status]`,
              'Dismissed',
            );
            assertEquals(
              await web.evaluate<string[]>(
                `[...document.querySelectorAll('[data-proposal]')].map(el => el.dataset.proposal)`,
              ),
              pinned,
            );
            await see(
              web,
              '.proposal-next-suggestions',
              'Show the next suggestions',
            );
            await web.click('.proposal-next-suggestions');
            await web.poll(
              `!!document.querySelector('[data-proposal="${hidden}"]')`,
            );
            assertEquals(
              await web.evaluate(
                `document.querySelectorAll('[data-proposal]').length`,
              ),
              50,
            );
            assertEquals(
              await web.evaluate(
                `!!document.querySelector('[data-proposal="${pinned[0]}"]')`,
              ),
              false,
            );
          },
        );
      }
    } finally {
      releaseFollowupScan();
      for (const gate of held.values()) gate.resolve();
      await cleanupBrowserFixture(
        root,
        ingress,
        () => browser?.close(),
        () => server?.shutdown(),
      );
    }
  });
}
