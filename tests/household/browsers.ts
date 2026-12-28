import { assertEquals } from '@std/assert';
import { browserIngress, chromium } from '../helpers/browser.ts';
import { persistentLosses, songPersonalFacts } from './checks.ts';
import type {
  Episode,
  Podcast,
  SavedQueueSnapshot,
  Song,
} from '../../web/src/protocol/types.ts';
import { browserQueueFacts, waitForSavedPause } from './podcast-checks.ts';
import { closeHousehold } from './lifecycle.ts';

type Browser = Awaited<ReturnType<typeof chromium>>;
const q = JSON.stringify;

async function signIn(page: Browser, username: string) {
  await page.send('Page.navigate', { url: 'http://melofon.home/' });
  await page.poll(`!!document.querySelector('.sign-in')`);
  for (
    const [name, value] of [['username', username], [
      'password',
      'household-password',
    ]]
  ) {
    await page.click(`.sign-in [name="${name}"]`);
    await page.send('Input.insertText', { text: value });
  }
  await page.click('.sign-in button[type=submit]');
  await page.poll(`!!document.querySelector('.playback-bar .player-picker')`);
  await page.click('.playback-bar .player-picker');
  await page.click('.surface-popover:popover-open .picker-local button');
}

async function json<T>(
  page: Browser,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  return await page.evaluate(`fetch('/api/v1' + ${q(path)}, {
    method:${q(method)}, headers:${
    q(body === undefined ? {} : { 'Content-Type': 'application/json' })
  },
    ${body === undefined ? '' : `body:JSON.stringify(${q(body)}),`}
  }).then(async r => {
    if (!r.ok) throw Error(r.status + ' ' + ${q(path)} + ' ' + await r.text());
    return r.status === 204 ? null : r.json();
  })`);
}

export async function createHouseholdBrowsers(root: string, songs: string[]) {
  await Deno.mkdir(root, { recursive: true });
  const ingress = browserIngress('http://127.0.0.1:8000', root);
  const pages: Browser[] = [];
  const lists: string[] = [];
  try {
    await ingress.start();
    for (const username of ['admin', 'friend']) {
      const page = await chromium();
      pages.push(page);
      await signIn(page, username);
    }
    for (let i = 0; i < pages.length; i++) {
      const { playlist } = await json<{ playlist: { id: string } }>(
        pages[i],
        '/playlists',
        'POST',
        {
          name: `Browser ${i + 1} retained order`,
          songIds: [songs[i], songs[i + 2], songs[i]],
        },
      );
      lists.push(playlist.id);
      await json(pages[i], `/songs/${songs[i]}/star`, 'PUT');
    }
  } catch (error) {
    try {
      await closeHousehold(pages, ingress);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'Browser setup failed');
    }
    throw error;
  }
  async function play(index: number) {
    const page = pages[index];
    await page.send('Page.navigate', {
      url: `http://melofon.home/#/playlists/${lists[index]}`,
    });
    await page.poll(`!!document.querySelector('main button')`);
    await page.click('main button', 'Play now (replaces queue)');
    await page.poll(
      `document.querySelector('audio')?.currentTime > 0 && !document.querySelector('audio').paused`,
    );
  }
  async function snapshot() {
    const state = [];
    for (const page of pages) {
      const { songs: catalog } = await json<{ songs: Song[] }>(
        page,
        '/songs?limit=200',
      );
      const { playlists } = await json<
        { playlists: { id: string; name: string }[] }
      >(page, '/playlists?limit=200');
      const retained = [];
      for (const list of playlists) {
        const { songs: entries } = await json<{ songs: Song[] }>(
          page,
          `/playlists/${list.id}/songs?limit=500`,
        );
        retained.push({
          id: list.id,
          name: list.name,
          songs: entries.map((song) => song.id),
        });
      }
      state.push({
        queue: await json(page, '/me/queue'),
        personal: {
          playlists: retained.sort((a, b) => a.id.localeCompare(b.id)),
          ...songPersonalFacts(catalog),
        },
        audio: await page.evaluate<
          { position?: number; paused?: boolean; title?: string }
        >(`({
          position: document.querySelector('audio')?.currentTime,
          paused: document.querySelector('audio')?.paused,
          title: document.querySelector('.playback-title')?.textContent,
        })`),
        exceptions: [...page.exceptions],
      });
    }
    return state;
  }
  async function episodeAlone(podcast: Podcast, episode: Episode) {
    const page = pages[0];
    // Reuse running audio; only start a queue if the earlier exercise has ended.
    if (
      await page.evaluate<boolean>(
        `document.querySelector('audio')?.paused !== false`,
      )
    ) {
      await play(0);
    }
    const beforePause = await json<SavedQueueSnapshot>(page, '/me/queue');
    await page.click('.playback-bar button[aria-label="Pause"]');
    await page.poll(`document.querySelector('audio')?.paused`);
    const positionMs = await page.evaluate<number>(
      `document.querySelector('audio').currentTime * 1000`,
    );
    const before = browserQueueFacts(
      await waitForSavedPause({
        read: () => json<SavedQueueSnapshot>(page, '/me/queue'),
        before: beforePause,
        positionMs,
        wait: () => new Promise((resolve) => setTimeout(resolve, 50)),
      }),
    );
    const title = await page.evaluate<string>(
      `document.querySelector('.playback-title').textContent`,
    );
    await page.send('Page.navigate', {
      url: `http://melofon.home/#/podcasts/${podcast.id}`,
    });
    await page.click(`main button[aria-label=${q(`Play ${episode.title}`)}]`);
    await page.poll(
      `document.querySelector('.playback-title')?.textContent === ${
        q(episode.title)
      } &&
      document.querySelector('audio')?.currentTime > 0 && !document.querySelector('audio').paused`,
    );
    const during = browserQueueFacts(
      await json<SavedQueueSnapshot>(page, '/me/queue'),
    );
    assertEquals(during, before);
    // Observe the actual source ending and the saved song returning, without a
    // seek, a new song selection or a page reload concealing the boundary.
    await page.poll(
      `document.querySelector('.playback-title')?.textContent === ${q(title)} &&
      document.querySelector('audio')?.paused`,
      60000,
    );
    const after = browserQueueFacts(
      await json<SavedQueueSnapshot>(page, '/me/queue'),
    );
    assertEquals(after, before);
    assertEquals(page.exceptions, []);
    await page.click('.playback-bar button[aria-label="Play"]');
    await page.poll(
      `document.querySelector('.playback-title')?.textContent === ${q(title)} &&
      document.querySelector('audio')?.currentTime > 0 && !document.querySelector('audio').paused`,
    );
    return { before, during, after, restoredTitle: title };
  }
  return {
    episodeAlone,
    async exercise() {
      await play(0);
      await play(1);
      const state = await snapshot();
      for (let i = 0; i < pages.length; i++) {
        const queue = state[i].queue as { queue: { songIds: string[] } };
        assertEquals(queue.queue.songIds, [songs[i], songs[i + 2], songs[i]]);
        assertEquals(pages[i].exceptions, []);
        await pages[i].poll(
          `document.querySelector('audio')?.currentTime > 0 && !document.querySelector('audio').paused`,
        );
      }
      return state;
    },
    snapshot,
    losses(
      before: Awaited<ReturnType<typeof snapshot>>,
      after: Awaited<ReturnType<typeof snapshot>>,
    ) {
      return before.flatMap((row, i) =>
        persistentLosses(row.personal, after[i].personal).map((loss) =>
          `browser ${i + 1}: ${loss}`
        )
      );
    },
    async close() {
      await closeHousehold(pages, ingress);
    },
  };
}
