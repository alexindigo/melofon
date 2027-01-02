import { assert, assertEquals } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import { dirname } from 'node:path';
import { createLibraries } from '../src/libraries.ts';
import { startServer } from '../src/server.ts';
import { openStore } from '../src/store/index.ts';
import type { NameDetails } from '../src/name-suggestions.ts';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { eventually } from './helpers/lookup.ts';
import { pictured } from './helpers/pictured.ts';
import { reservePorts } from './helpers/ports.ts';
import { tree } from './helpers/relocation-library.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
const origin = 'http://melofon.home';
const username = 'names-admin';
const password = 'names-fixture-password';
const js = JSON.stringify;

const row = (album: string) =>
  `[...document.querySelectorAll('[data-proposal]')].find(el =>
    el.querySelector('h3')?.textContent.trim() === ${js(album)})`;
const button = (scope: string, label: string) =>
  `[...(${scope})?.querySelectorAll('button') ?? []]
    .find(el => el.textContent.trim() === ${js(label)})`;
const page = `document.querySelector('.settings-page')`;
const sees = (scope: string, text: string) =>
  `(${scope})?.innerText.includes(${js(text)})`;

/** A refresh disables the buttons for a moment, so look and click at once. */
async function press(web: Browser, scope: string, label: string) {
  await web.poll(`(() => {
    const el = ${button(scope, label)};
    if (!el?.matches(':not(:disabled)')) return false;
    el.click();
    return true;
  })()`);
}
/** Nothing has moved. What Melofon tries out in its own folder goes again. */
async function assertUntouched(
  root: string,
  before: Awaited<ReturnType<typeof tree>>,
) {
  const { files, folders } = await tree(root);
  assertEquals({ files, folders, own: [] }, before);
  await eventually(async () => !(await tree(root)).own.length);
}
async function fill(
  web: Browser,
  selector: string,
  value: string,
  event = 'input',
) {
  const input = `document.querySelector(${js(selector)})`;
  await web.poll(`${input}?.matches(':not(:disabled)')`);
  await web.evaluate(`(() => {
    ${input}.value = ${js(value)};
    ${input}.dispatchEvent(new Event(${js(event)}, { bubbles: true }));
  })()`);
}
async function open(web: Browser, hash: string) {
  await web.evaluate(`location.hash = ${js(hash)}`);
}
async function resize(web: Browser, width: number, height: number) {
  await web.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await web.poll(`innerWidth === ${width} && innerHeight === ${height}`);
  await web.evaluate(
    `new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`,
  );
}
/** The whole page, as high as it is, at a width. */
async function capture(web: Browser, name: string, width = 1280) {
  await resize(web, width, 900);
  const height = await web.evaluate<number>(
    `document.querySelector('.main-region').scrollHeight + 260`,
  );
  await resize(web, width, Math.max(900, height));
  assertEquals(
    await web.evaluate(`(() => {
      const main = document.querySelector('.main-region');
      return main.scrollWidth > main.clientWidth ||
        document.documentElement.scrollWidth > innerWidth;
    })()`),
    false,
    `${name} is wider than the page`,
  );
  const { data } = await web.send<{ data: string }>('Page.captureScreenshot', {
    format: 'png',
  });
  await Deno.writeFile(
    `${Deno.env.get('TMPDIR')}/${name}.png`,
    decodeBase64(data),
  );
  await resize(web, 1280, 900);
}

const cedar = [
  'First Snow',
  'Low Tide',
  'Paper Boats',
  'The Long Pier',
  'Harbour Lights',
  'What Did the Gulls Say?',
];

async function library(root: string) {
  let songs = 0;
  async function song(path: string, tags: Record<string, string>) {
    const place = `${root}/${path}`;
    await Deno.mkdir(dirname(place), { recursive: true });
    await pictured(place, undefined, tags);
    // Every song sounds different.
    await Deno.truncate(place, (await Deno.stat(place)).size - 420 * ++songs);
  }
  const file = (path: string) => Deno.writeTextFile(`${root}/${path}`, path);
  const old = 'Downloads/cedar trio - harbour lights 2011';
  const trio = { TPE1: 'The Cedar Trio', TPE2: 'The Cedar Trio' };
  for (const [index, title] of cedar.entries()) {
    const name = `${old}/0${index + 1}-${
      title.toLowerCase().replaceAll(' ', '_').replace('?', '')
    }`;
    await song(`${name}.mp3`, {
      ...trio,
      TIT2: title,
      TRCK: String(index + 1),
      TALB: 'Harbour Lights',
      TDRC: '2011',
    });
    if (index === 1) await file(`${name}.lrc`);
  }
  for (const name of ['cover.jpg', 'harbour lights.cue', 'checksums.sfv']) {
    await file(`${old}/${name}`);
  }
  const nika = { TPE1: 'Nika Belova', TPE2: 'Nika Belova', TDRC: '1998' };
  for (
    const [disc, titles] of [['Station', 'First Frost'], ['Night Bus']]
      .entries()
  ) {
    for (const [index, title] of titles.entries()) {
      await song(
        `Nika Belova/Winter Cities/CD${disc + 1}/0${index + 1} ${title}.mp3`,
        {
          ...nika,
          TIT2: title,
          TRCK: String(index + 1),
          TPOS: String(disc + 1),
          TALB: 'Winter Cities',
        },
      );
    }
  }
  const lanterns = {
    TPE1: 'The Paper Lanterns',
    TPE2: 'The Paper Lanterns',
    TRCK: '1',
  };
  await song('unsorted/lanterns.mp3', {
    ...lanterns,
    TIT2: 'Slow Water',
    TALB: 'Paper Boats',
    TDRC: '2004',
  });
  await song('unsorted/glass.mp3', {
    ...lanterns,
    TIT2: 'Glass',
    TALB: 'Prism Studies',
    TDRC: '2020',
  });
  await song('The Paper Lanterns/quiet harbour (2009)/01 First Light.mp3', {
    ...lanterns,
    TIT2: 'First Light',
    TALB: 'Quiet Harbour',
    TDRC: '2009',
  });
  await song('Elisa Voss/Abendwege/01.mp3', {
    TPE1: 'Elisa Voss',
    TPE2: 'Elisa Voss',
    TIT2: 'Heimweg',
    TRCK: '1',
    TALB: 'Abendwege',
  });
}

Deno.test({
  name:
    'WebUI browser: file names are turned on, looked at, moved after a scan, undone, and found again by day',
  ignore: await browserTestsIgnored(),
}, async () => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-file-names-' });
  using sockets = reservePorts(3);
  const [port, own, ws] = sockets.ports;
  const music = `${root}/music`;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let ingress: BrowserIngress | undefined;
  let browser: Browser | undefined;
  let store!: Awaited<ReturnType<typeof openStore>>;
  let held: PromiseWithResolvers<void> | undefined;
  try {
    await library(music);
    sockets.release();
    server = await startServer({
      exit: (code) => assertEquals(code, 0),
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'generated-names-secret',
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
          candidates: {
            ...store.candidates,
            // As if this artist's new folder could not get its owner.
            reconcileNames: (libraryId, suggestions, unknown) =>
              store.candidates.reconcileNames(
                libraryId,
                suggestions.map((suggestion) => {
                  const names = suggestion.details!.names as NameDetails;
                  const otherAccess = names.artistName === 'The Paper Lanterns'
                    ? 'The Paper Lanterns/New'
                    : null;
                  return {
                    ...suggestion,
                    details: { names: { ...names, otherAccess } },
                  };
                }),
                unknown,
              ),
          },
          catalog: {
            ...store.catalog,
            async scanFilesSnapshot(...args) {
              // A scan that takes as long as the test wants.
              await held?.promise;
              return await store.catalog.scanFilesSnapshot(...args);
            },
          },
        };
      },
    });
    const nginx = ingress = browserIngress(`http://127.0.0.1:${port}`, root);
    await nginx.start();
    const base = `${origin}/music/api/v1/`;
    const login = await fetch(`${base}session`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: js({ username, password, use: 'bearer', deviceName: 'Fixture' }),
    });
    const { key } = await login.json();
    const scan = async () => {
      const response = await fetch(`${base}admin/scans`, {
        method: 'POST',
        headers: {
          Origin: origin,
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assertEquals(response.ok, true, await response.text());
    };
    await createLibraries(store).add('Music', music);
    await scan();
    await eventually(async () =>
      (await store.catalog.scanFilesSnapshot()).length === 13
    );
    const before = await tree(music);

    const web = browser = await chromium();
    await resize(web, 1280, 900);
    await web.send('Page.navigate', {
      url: `${origin}/music/#/settings/libraries`,
    });
    await fill(web, '.sign-in [name=username]', username);
    await fill(web, '.sign-in [name=password]', password);
    await web.click('.sign-in button[type=submit]');

    // The setting: off, with examples of what it would do.
    await press(web, page, 'File names');
    await web.poll(sees(page, '4 of 6 albums would get other names'));
    await web.poll(sees(
      page,
      '2 albums get no suggestion: ',
    ));
    await web.poll(sees(
      page,
      'Other programs that use these files will find them under their new names.',
    ));
    assertEquals(
      await web.evaluate(`document.querySelector('[name=naming]').checked`),
      false,
    );
    await press(web, page, 'Show them');
    await web.poll(sees(page, 'It has no year.'));
    await web.poll(sees(
      page,
      "Only capital letters differ. Melofon can't change that yet.",
    ));
    await fill(web, '[name=template]', '{title}');
    await web.poll(sees(page, 'One of the folders needs {album}'));
    assertEquals(
      await web.evaluate(`${button(page, 'Save')}.disabled`),
      true,
    );
    await fill(web, '[name=template]', '{albumArtist}/{album}/{title}');
    await web.poll(sees(page, 'The Cedar Trio/Harbour Lights/First Snow.mp3'));
    await fill(
      web,
      '[name=template]',
      '{albumArtist}/{album} ({year})/{track} {title}',
    );
    await web.poll(
      sees(page, 'Nika Belova/Winter Cities (1998)/1-01 Station.mp3'),
    );
    await web.click('[name=naming]');
    assertEquals(
      await web.evaluate(`(() => {
        const box = document.querySelector('[name=naming]');
        return box.getBoundingClientRect().bottom <=
          box.parentElement.getBoundingClientRect().bottom &&
          box.parentElement.getBoundingClientRect().height < 40;
      })()`),
      true,
      'the text is beside its box',
    );
    await capture(web, 'names-setting');
    await capture(web, 'names-setting-640', 640);
    await press(web, page, 'Save');
    // Saved, the form closes.
    await web.poll(`!document.querySelector('[name=template]')`);
    await assertUntouched(music, before);

    // The suggestions.
    await open(web, '#/settings/proposals?filter=names');
    await web.poll(
      `document.querySelectorAll('[data-proposal]').length === 4`,
    );
    const cedarRow = row('Harbour Lights');
    await web.poll(sees(
      cedarRow,
      "The Cedar Trio, 6 songs. 8 files move, 2 stay. harbour lights.cue names the old files, and won't find them any more.",
    ));
    assertEquals(
      await web.evaluate(`${cedarRow}.querySelectorAll('.path-row').length`),
      4,
    );
    await press(web, cedarRow, 'Show all 10 files');
    await web.poll(sees(cedarRow, '06 What Did the Gulls Say_.mp3'));
    await web.poll(sees(cedarRow, "Melofon doesn't know this file"));
    await web.poll(
      sees(row('Paper Boats'), 'Songs of other albums are in unsorted/ too'),
    );
    // Reasons begin where the new names begin.
    assertEquals(
      await web.evaluate(`(() => {
        const row = ${cedarRow};
        const left = el => Math.round(el.getBoundingClientRect().left);
        return left(row.querySelector('.path-stay li > :last-child')) -
          left(row.querySelector('.path-row > :last-child'));
      })()`),
      0,
    );
    await capture(web, 'names-suggestions');
    await capture(web, 'names-suggestions-640', 640);

    // Accepted during a scan: it says so, and starts by itself.
    held = Promise.withResolvers();
    await scan();
    await press(web, cedarRow, 'Move files');
    await web.poll(sees(cedarRow, 'Waiting for the scan.'));
    await web.poll(sees(page, '1 album is waiting for the scan.'));
    await web.poll(sees(page, 'Stop'));
    await press(web, row('Winter Cities'), 'Move files');
    await web.poll(sees(page, '0 of 2 albums done. Waiting for the scan.'));
    await assertUntouched(music, before);
    await capture(web, 'names-waiting');
    held.resolve();
    held = undefined;
    await web.poll(sees(cedarRow, 'Moved.'));
    await web.poll(sees(row('Winter Cities'), 'Moved.'));
    const { files } = await tree(music);
    const to = 'The Cedar Trio/Harbour Lights (2011)';
    const from = 'Downloads/cedar trio - harbour lights 2011';
    assertEquals(
      files[`${to}/01 First Snow.mp3`],
      before.files[`${from}/01-first_snow.mp3`],
    );
    assertEquals(
      files[`${to}/02 Low Tide.lrc`],
      before.files[`${from}/02-low_tide.lrc`],
    );
    assertEquals(
      Object.keys(files).filter((path) => path.startsWith('Downloads')).sort(),
      [`${from}/checksums.sfv`, `${from}/harbour lights.cue`],
    );
    assertEquals(Object.keys(files).length, Object.keys(before.files).length);

    // A second yes, before the first one counts.
    const boats = row('Paper Boats');
    await web.poll(sees(boats, 'Other programs may not be able to read'));
    assertEquals(
      await web.evaluate(`${button(boats, 'Move files')}.disabled`),
      true,
    );
    await web.click('[aria-label="Select all on this page"]');
    await web.poll(`${button(page, 'Move 2 albums')}?.disabled === true`);
    await capture(web, 'names-second-yes');
    await web.click('.path-access input');
    await press(web, page, 'Move 2 albums');
    await web.poll(sees(boats, 'Moved.'));
    await web.poll(sees(row('Prism Studies'), 'Moved.'));

    // Found again by the day, and undone.
    await open(web, '#/settings/proposals?filter=names&decided=1');
    const today = await web.evaluate<string>(`(() => {
      const now = new Date();
      return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
        .map(n => String(n).padStart(2, '0')).join('-');
    })()`);
    await fill(web, '[name=day]', '2001-01-01', 'change');
    await web.poll(sees(page, 'No matching proposals.'));
    await fill(web, '[name=day]', today, 'change');
    await web.poll(`document.querySelectorAll('[data-proposal]').length === 4`);
    await press(web, cedarRow, 'Undo');
    await web.poll(
      sees(cedarRow, 'Undone. The files have their old names again.'),
    );

    // An undo that another file is in the way of.
    await Deno.mkdir(`${music}/unsorted`);
    await Deno.writeTextFile(`${music}/unsorted/lanterns.mp3`, 'Another one');
    await press(web, boats, 'Undo');
    await web.poll(sees(
      boats,
      'Not undone. The files stay where they are. There is another file or folder with this name: unsorted/lanterns.mp3',
    ));
    await web.poll(`!!${button(boats, 'Try again (Undo)')}`);
    await capture(web, 'names-after');
    const after = (await tree(music)).files;
    for (const [path, content] of Object.entries(before.files)) {
      if (path.startsWith(from)) assertEquals(after[path], content, path);
    }
    assertEquals(
      await Deno.readTextFile(`${music}/unsorted/lanterns.mp3`),
      'Another one',
    );
    assert(after['The Paper Lanterns/Paper Boats (2004)/01 Slow Water.mp3']);

    // One album by its address, as a link from elsewhere would open it.
    const id = await web.evaluate<string>(
      `${row('Winter Cities')}.dataset.proposal`,
    );
    await open(web, `#/settings/proposals/${id}`);
    const detail = `document.querySelector('[aria-label="Proposal details"]')`;
    await web.poll(sees(detail, '3 files moved.'));
    await press(web, detail, 'Undo');
    await web.poll(
      sees(detail, 'Undone. The files have their old names again.'),
    );
    assertEquals(
      (await tree(music))
        .files['Nika Belova/Winter Cities/CD2/01 Night Bus.mp3'],
      before.files['Nika Belova/Winter Cities/CD2/01 Night Bus.mp3'],
    );
    assertEquals(web.exceptions, []);
  } catch (error) {
    if (browser) {
      await capture(browser, 'names-failure').catch(() => {});
      console.log(
        'FILE NAMES PAGE',
        await browser.evaluate(`${page}?.innerText`).catch(String),
        browser.exceptions,
      );
    }
    throw error;
  } finally {
    held?.resolve();
    await cleanupBrowserFixture(
      root,
      ingress,
      () => browser?.close(),
      () => server?.shutdown(),
    );
  }
});
