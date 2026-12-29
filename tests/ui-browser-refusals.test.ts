import { assertEquals } from '@std/assert';
import { Buffer } from 'node:buffer';
import { createLibraries } from '../src/libraries.ts';
import { imageHash, writeCandidateImage } from '../src/images.ts';
import { startServer } from '../src/server.ts';
import { openStore } from '../src/store/index.ts';
import {
  type BrowserIngress,
  browserIngress,
  browserTestsIgnored,
  chromium,
  cleanupBrowserFixture,
} from './helpers/browser.ts';
import { eventually } from './helpers/lookup.ts';
import {
  damagedApeTag,
  id3Tag,
  id3Text,
  mpegAudio,
} from './helpers/old-tags.ts';
import { reservePorts } from './helpers/ports.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
const origin = 'http://melofon.home';
const username = 'refusal-admin';
const password = 'refusal-fixture-password';
const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  ),
);

async function see(web: Browser, selector: string, text: string) {
  await web.poll(
    `[...document.querySelectorAll(${
      JSON.stringify(selector)
    })].some(el => el.textContent.includes(${JSON.stringify(text)}))`,
  );
}
async function press(web: Browser, label: string) {
  const button = `[...document.querySelectorAll('.main-region button')]
    .find(el => el.textContent.trim() === ${JSON.stringify(label)})`;
  await web.poll(`${button}?.matches(':not(:disabled)')`);
  await web.evaluate(`${button}.click()`);
}
async function fill(web: Browser, name: string, value: string) {
  const input = `document.querySelector('.sign-in [name=${name}]')`;
  await web.poll(`${input}?.matches(':not(:disabled)')`);
  await web.evaluate(`(() => {
    ${input}.value = ${JSON.stringify(value)};
    ${input}.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
}

Deno.test({
  name:
    'WebUI browser: fixes that cannot be saved are listed apart, and a cover names the songs left out',
  ignore: await browserTestsIgnored(),
}, async () => {
  const root = await Deno.makeTempDir({ prefix: 'melofon-refusals-' });
  using sockets = reservePorts(3);
  const [port, own, ws] = sockets.ports;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let ingress: BrowserIngress | undefined;
  let browser: Browser | undefined;
  let store!: Awaited<ReturnType<typeof openStore>>;
  try {
    const album = `${root}/music/Quiet Harbour`;
    await Deno.mkdir(album, { recursive: true });
    const audio = await mpegAudio();
    const song = (n: number, title: string, ape: boolean) =>
      Deno.writeFile(
        `${album}/${n}.mp3`,
        Buffer.concat([
          id3Tag(4, [
            ['TIT2', id3Text(title)],
            ['TPE1', id3Text('The Paper Lanterns')],
            ['TPE2', id3Text('The Paper Lanterns')],
            ['TALB', id3Text('Quiet Harbour')],
            ['TRCK', id3Text(String(n))],
          ]),
          audio.subarray(0, 8000 + n * 100),
          ...(ape ? [damagedApeTag()] : []),
        ]),
      );
    await song(1, 'First Light', false);
    await song(2, 'The Paper Lanterns - Low Tide', true);
    await song(3, 'The Paper Lanterns - Slow Boats', false);
    sockets.release();
    server = await startServer({
      exit: (code) => assertEquals(code, 0),
      env: {
        MELOFON_DATA: `${root}/data`,
        MELOFON_SECRET: 'generated-refusal-secret',
        MELOFON_USER: username,
        MELOFON_PASSWORD: password,
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_BASE_URL: `${origin}/music`,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
      async openStore(...args) {
        return store = await openStore(...args);
      },
    });
    const nginx = ingress = browserIngress(`http://127.0.0.1:${port}`, root);
    await nginx.start();
    const base = `${origin}/music/api/v1/`;
    const login = await fetch(`${base}session`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        password,
        use: 'bearer',
        deviceName: 'Fixture',
      }),
    });
    const { key } = await login.json();
    const library = await createLibraries(store).add('Music', `${root}/music`);
    // The server's own scan, with its own trial folder.
    const scan = await fetch(`${base}admin/scans`, {
      method: 'POST',
      headers: {
        Origin: origin,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assertEquals(scan.ok, true, await scan.text());
    await eventually(async () =>
      (await store.candidates.page({ offset: 0, limit: 9, refused: true }))
          .total === 1 &&
      (await store.candidates.page({ offset: 0, limit: 9 })).total === 1
    );
    const [{ albumId }] = await store.catalog.scanFilesSnapshot();
    const image = (await writeCandidateImage(library, PNG, 'png'))!;
    const [cover] = await store.candidates.addCandidates([{
      entityType: 'album',
      entityId: albumId!,
      kind: 'cover',
      source: 'fixture',
      confidence: 'strong',
      imageHash: image.hash,
      imageExt: image.ext,
      libraryId: library.id,
      origin: 'https://covers.example.invalid/1',
    }]);

    const low = (await store.catalog.scanFilesSnapshot())
      .find(({ path }) => path === `${album}/2.mp3`)!;
    const [lyrics] = await store.candidates.addCandidates([{
      entityType: 'song',
      entityId: low.id,
      kind: 'lyrics',
      source: 'fixture',
      confidence: 'strong',
      imageHash: await imageHash(Buffer.from('Down by the quiet water')),
      imageExt: 'lyrics',
      libraryId: library.id,
      origin: 'https://lyrics.example.invalid/1',
      details: {
        lyrics: {
          origin: 'online',
          entry: {
            language: 'eng',
            kind: 'main',
            synced: false,
            lines: [{ text: 'Down by the quiet water' }],
          },
        },
      },
    }]);

    const web = browser = await chromium();
    await web.send('Page.navigate', {
      url: `${origin}/music/#/settings/proposals?filter=tags`,
    });
    await fill(web, 'username', username);
    await fill(web, 'password', password);
    await web.click('.sign-in button[type=submit]');
    await see(
      web,
      '.proposal-refused',
      "1 song has a fix that can't be saved.",
    );
    await see(web, '[data-proposal]', 'Slow Boats');
    assertEquals(
      await web.evaluate(`document.querySelectorAll('[data-proposal]').length`),
      1,
    );
    await press(web, 'Show them');
    await see(web, '[data-proposal]', 'Low Tide');
    await see(
      web,
      '[data-proposal]',
      'Its APE tag is damaged, or of a kind that cannot be saved.',
    );
    const actions = `[...document.querySelectorAll('[data-proposal] button')]
      .map(el => el.textContent.trim())`;
    assertEquals(await web.evaluate(actions), ['Dismiss']);

    await web.send('Page.navigate', {
      url: `${origin}/music/#/settings/proposals/${cover.id}`,
    });
    await see(
      web,
      '.proposal-files',
      "1 of 3 songs can't be changed. The others get this cover, and it is saved as cover.png.",
    );
    await see(web, '.proposal-files li', 'The Paper Lanterns - Low Tide');
    await press(web, 'Accept proposal');
    await see(
      web,
      '.proposal-files',
      "2 of 3 songs have this cover, 1 can't be changed.",
    );
    await see(web, '.proposal-files li', 'The Paper Lanterns - Low Tide');
    await see(
      web,
      '.proposal-files li',
      'Its APE tag is damaged, or of a kind that cannot be saved.',
    );
    assertEquals(await Deno.readFile(`${album}/cover.png`), PNG);

    // Lyrics for the song that can't be changed: shown, but nothing to accept.
    await web.send('Page.navigate', {
      url: `${origin}/music/#/settings/proposals/${lyrics.id}`,
    });
    await see(
      web,
      '[aria-label="Proposal details"]',
      "These lyrics can't be saved into the song's file. Its APE tag is damaged, or of a kind that cannot be saved.",
    );
    assertEquals(
      await web.evaluate(
        `[...document.querySelectorAll('[aria-label="Proposal details"] button')]
          .map(el => el.textContent.trim())`,
      ),
      ['Reject proposal'],
    );
    assertEquals(web.exceptions, []);
  } finally {
    await cleanupBrowserFixture(
      root,
      ingress,
      () => browser?.close(),
      () => server?.shutdown(),
    );
  }
});
