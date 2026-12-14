import { assert, assertEquals, assertRejects } from '@std/assert';
import { createPodcastFiles } from '../src/podcast-files.ts';

Deno.test('podcast file reconciliation retains a checked legacy or generation reference and never follows entries', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-podcast-files-' });
  const files = createPodcastFiles(dir);
  const channel = `podcast-${crypto.randomUUID()}`;
  const episode = `episode-${crypto.randomUUID()}`;
  try {
    const legacy = await files.path(channel, episode, 'mp3');
    const first = await files.publicationPath(channel, episode, 'mp3');
    const second = await files.publicationPath(channel, episode, 'mp3');
    assert(first !== second && first !== legacy);
    assert(first.endsWith('.mp3'));
    const folder = `${dir}/podcasts/${channel}`;
    const outside = `${dir}/sentinel.mp3`;
    const link = `${folder}/${episode}.link.mp3`;
    const nested = `${folder}/${episode}.nested`;
    const unrelated = `${folder}/unrelated.mp3`;
    const cover = `${folder}/cover.jpg`;
    const staging = `${folder}/${episode}.download.stale.part`;
    for (
      const path of [legacy, first, second, outside, unrelated, cover, staging]
    ) {
      await Deno.writeTextFile(path, 'keep or retire');
    }
    await Deno.mkdir(nested);
    await Deno.writeTextFile(`${nested}/sentinel`, 'nested');
    await Deno.symlink(outside, link);
    await files.reconcile(channel, episode, legacy);
    assertEquals(await files.episodePath(channel, episode, legacy), legacy);
    for (const path of [first, second, link, staging]) {
      await assertRejects(() => Deno.lstat(path), Deno.errors.NotFound);
    }
    for (const path of [outside, unrelated, cover]) {
      assertEquals(await Deno.readTextFile(path), 'keep or retire');
    }
    assertEquals(await Deno.readTextFile(`${nested}/sentinel`), 'nested');
    await Deno.writeTextFile(first, 'published');
    await files.reconcile(channel, episode, first);
    assertEquals(await Deno.readTextFile(first), 'published');
    await assertRejects(() => Deno.stat(legacy), Deno.errors.NotFound);
    assertEquals(await files.episodePath(channel, episode, outside), null);
    await files.reconcile(channel, episode, outside);
    assertEquals(await Deno.readTextFile(outside), 'keep or retire');
    await assertRejects(() => Deno.stat(first), Deno.errors.NotFound);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const deletion of ['replacement', 'episode', 'channel'] as const) {
  Deno.test(`podcast leases retain old bytes through ${deletion} until every reader releases`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'melofon-podcast-leases-' });
    const files = createPodcastFiles(dir);
    const channel = `podcast-${crypto.randomUUID()}`;
    const episode = `episode-${crypto.randomUUID()}`;
    try {
      const old = await files.publicationPath(channel, episode, 'mp3');
      await Deno.writeTextFile(old, 'old');
      const first = await files.acquire(channel, episode, old);
      const second = await files.acquire(channel, episode, old);
      assert(first && second);
      const current = await files.publicationPath(channel, episode, 'mp3');
      await Deno.writeTextFile(current, 'new');
      if (deletion === 'replacement') {
        await files.reconcile(channel, episode, current);
      } else if (deletion === 'episode') {
        await files.deleteEpisode(channel, episode, old);
      } else await files.deleteChannel(channel);
      assertEquals(await Deno.readTextFile(first.path), 'old');
      await Promise.all([first.release(), first.release()]);
      assertEquals(await Deno.readTextFile(second.path), 'old');
      await second.release();
      await assertRejects(() => Deno.stat(old), Deno.errors.NotFound);
      if (deletion === 'replacement') {
        assertEquals(await Deno.readTextFile(current), 'new');
      } else if (deletion === 'channel') {
        await assertRejects(
          () => Deno.stat(`${dir}/podcasts/${channel}`),
          Deno.errors.NotFound,
        );
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

for (const deletion of ['episode', 'channel'] as const) {
  Deno.test(`podcast acquisition declines ${deletion} retirement during file validation`, async () => {
    const dir = await Deno.makeTempDir({
      prefix: 'melofon-podcast-admission-',
    });
    const files = createPodcastFiles(dir);
    const channel = `podcast-${crypto.randomUUID()}`;
    const episode = `episode-${crypto.randomUUID()}`;
    const lstat = Deno.lstat;
    const observed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    try {
      const path = await files.publicationPath(channel, episode, 'mp3');
      await Deno.writeTextFile(path, 'old');
      Deno.lstat = async (input) => {
        const stat = await lstat(input);
        if (input === path) {
          observed.resolve();
          await resume.promise;
        }
        return stat;
      };
      const pending = files.acquire(channel, episode, path);
      try {
        await observed.promise;
        if (deletion === 'episode') {
          await files.deleteEpisode(channel, episode, path);
        } else await files.deleteChannel(channel);
      } finally {
        resume.resolve();
        const lease = await pending;
        await lease?.release();
        assertEquals(lease, null);
      }
      await assertRejects(() => lstat(path), Deno.errors.NotFound);
    } finally {
      Deno.lstat = lstat;
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('failed retired-generation removal remains owned for release retry', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-lease-retry-' });
  const files = createPodcastFiles(dir);
  const channel = `podcast-${crypto.randomUUID()}`;
  const episode = `episode-${crypto.randomUUID()}`;
  try {
    const path = await files.publicationPath(channel, episode, 'mp3');
    await Deno.writeTextFile(path, 'old');
    const lease = await files.acquire(channel, episode, path);
    assert(lease);
    await files.deleteEpisode(channel, episode, path);
    // A nonempty directory makes unlink fail without an injected global hook.
    await Deno.remove(path);
    await Deno.mkdir(path);
    await Deno.writeTextFile(`${path}/blocker`, 'owned test blocker');
    await assertRejects(() => lease.release());
    await Deno.remove(`${path}/blocker`);
    await lease.release();
    await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('deferred lease retirement revalidates channel containment', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-lease-containment-' });
  const files = createPodcastFiles(dir);
  const channel = `podcast-${crypto.randomUUID()}`;
  const episode = `episode-${crypto.randomUUID()}`;
  try {
    const path = await files.publicationPath(channel, episode, 'mp3');
    await Deno.writeTextFile(path, 'leased');
    const lease = await files.acquire(channel, episode, path);
    assert(lease);
    await files.deleteEpisode(channel, episode, path);
    const folder = `${dir}/podcasts/${channel}`;
    const outside = `${dir}/outside`;
    await Deno.mkdir(outside);
    const sentinel = `${outside}/${path.split('/').pop()}`;
    await Deno.writeTextFile(sentinel, 'must survive');
    await Deno.rename(folder, `${folder}.saved`);
    await Deno.symlink(outside, folder);
    await assertRejects(
      () => lease.release(),
      Error,
      'Unsafe podcast directory',
    );
    assertEquals(await Deno.readTextFile(sentinel), 'must survive');
    await Deno.remove(folder);
    await Deno.rename(`${folder}.saved`, folder);
    await lease.release();
    await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
