import { assert, assertEquals } from '@std/assert';
import type { AlbumNames, Proposal } from '../web/src/protocol/admin.ts';
import { rawSql } from '../src/store/testing.ts';
import { eventually } from './helpers/lookup.ts';
import { belongings, places, tree } from './helpers/relocation-library.ts';
import { proposalsPath, tidyFilesApi } from './helpers/tidy-files-api.ts';

type Fixture = Awaited<ReturnType<typeof tidyFilesApi>>;
function apiTest(
  name: string,
  work: (t: Fixture) => Promise<void>,
  options?: Parameters<typeof tidyFilesApi>[0],
) {
  Deno.test(name, async () => {
    const t = await tidyFilesApi(options);
    try {
      await work(t);
    } finally {
      await t.close();
    }
  });
}
const naming = (t: Fixture) => `/api/v1/admin/libraries/${t.library.id}/naming`;
const names = (proposal: Proposal) =>
  proposal.details.names as unknown as AlbumNames;
async function one(t: Fixture, id: string): Promise<Proposal> {
  return (await t.call(`${proposalsPath}/${id}`)).proposal;
}
/** The move has ended, one way or the other. */
async function settled(t: Fixture, id: string): Promise<Proposal> {
  await eventually(async () =>
    (await one(t, id)).publication!.state !== 'pending'
  );
  return await one(t, id);
}
/** Turns it on, and waits for what is suggested. */
async function suggested(t: Fixture, count: number): Promise<Proposal[]> {
  await t.scan.run();
  await t.call(naming(t), 'PATCH', { isEnabled: true });
  await eventually(async () => (await t.proposals()).length === count);
  return await t.proposals();
}

apiTest(
  'API file names: off until asked for, with a template that is checked',
  async (t) => {
    await t.song('In/a.mp3');
    await t.song('Mira/Ebb (2011)/01 One.mp3', { TALB: 'Ebb' });
    await t.scan.run();
    const template = '{albumArtist}/{album} ({year})/{track} {title}';
    assertEquals((await t.call(naming(t))).naming, {
      isEnabled: false,
      template,
    });
    assertEquals(await t.proposals(), []);

    const { preview } = await t.call(`${naming(t)}/preview`, 'POST', {
      template: '{album}/{title}',
    });
    assertEquals(preview, {
      albumCount: 2,
      renamedCount: 2,
      tidyCount: 0,
      unnamedCount: 0,
      examples: [
        { old: 'Mira/Ebb (2011)/01 One.mp3', new: 'Ebb/One.mp3' },
        { old: 'In/a.mp3', new: 'Tide/One.mp3' },
      ],
      reasons: [],
      unnamed: [],
      problem: null,
    });
    // A look alone turns nothing on.
    assertEquals((await t.call(naming(t))).naming.isEnabled, false);

    for (
      const [path, method, body, field] of [
        [naming(t), 'PATCH', { template: '{title}' }, 'template'],
        [naming(t), 'PATCH', { isEnabled: 'yes' }, 'isEnabled'],
        [
          `${naming(t)}/preview`,
          'POST',
          { template: '{x}/{title}' },
          'template',
        ],
        [`${naming(t)}/preview`, 'POST', {}, 'template'],
      ] as const
    ) {
      const answer = await t.call(path, method, body);
      assertEquals([answer.status, answer.code, answer.details.field], [
        400,
        'invalid_field',
        field,
      ]);
    }
    for (const method of ['GET', 'PATCH']) {
      const none = await t.call(
        '/api/v1/admin/libraries/none/naming',
        method,
        {},
      );
      assertEquals([none.status, none.code], [404, 'not_found']);
    }
    const changed = await t.call(naming(t), 'PATCH', {
      template: '{album}/{title}',
    });
    assertEquals(changed.naming, {
      isEnabled: false,
      template: '{album}/{title}',
    });
  },
);

apiTest(
  'API file names: a yes moves the files, Undo brings them back, and everything stays with the songs',
  async (t) => {
    await t.song('In/a.mp3');
    await t.song('In/b.mp3', { TIT2: 'Two', TRCK: '2' });
    for (
      const file of ['In/a.lrc', 'In/cover.jpg', 'In/album.cue', 'else.txt']
    ) {
      await t.file(file);
    }
    const [proposal] = await suggested(t, 1);
    const before = await tree(t.root);
    const known = await places(t.f.store, t.root);
    const [a, b] = Object.keys(known);
    const username = (await t.call('/api/v1/me')).me.username;
    await t.f.store.annotations.appendStarEvent(username, a, 'song', 'star');
    await t.f.store.annotations.setRating(username, b, 4);
    await t.f.store.listens.record(username, b, { source: 'test' });
    const list = await t.f.store.playlists.create(username, 'Tide', [b, a]);
    const own = () => belongings(t.f.store);
    assert(list);
    const kept = await own();

    assertEquals([proposal.kind, proposal.entityType, proposal.imageUrl], [
      'path',
      'album',
      null,
    ]);
    assertEquals(names(proposal).staying, [
      { path: 'In/album.cue', reason: 'names_old_files' },
    ]);
    const receipt = await t.call(
      `${proposalsPath}/${proposal.id}/accept`,
      'POST',
    );
    assertEquals(receipt.status, 200);
    const moved = await settled(t, proposal.id);
    assertEquals([moved.state, moved.publication!.state], ['accepted', 'none']);
    const after = await tree(t.root);
    assertEquals(after.files, {
      'In/album.cue': before.files['In/album.cue'],
      'else.txt': before.files['else.txt'],
      ...Object.fromEntries(
        names(proposal).files.map((file) => [file.new, before.files[file.old]]),
      ),
    });
    assertEquals(Object.values(await places(t.f.store, t.root)).sort(), [
      'Mira/Tide (2011)/01 One.mp3',
      'Mira/Tide (2011)/02 Two.mp3',
    ]);
    await t.scan.run();
    assertEquals(await own(), kept);
    assertEquals(await t.proposals(), []);
    // The song plays from its new place.
    const sound = await t.f.get(
      `/api/v1/songs/${a}/download`,
      (await t.f.login('bearer')).credential,
    );
    assertEquals(sound.status, 200);
    assertEquals(
      new Uint8Array(await sound.arrayBuffer()),
      await Deno.readFile(`${t.root}/${(await places(t.f.store, t.root))[a]}`),
    );

    // Found again by its day.
    const at = moved.decidedAtMs!;
    const during = (from: number, to: number) =>
      t.proposals(`state=accepted&decidedFromMs=${from}&decidedToMs=${to}`);
    assertEquals((await during(at, at + 1)).length, 1);
    assertEquals((await during(at + 1, at + 9)).length, 0);
    assertEquals((await during(0, at)).length, 0);
    assertEquals(
      (await t.call(`${proposalsPath}?decidedFromMs=today`)).code,
      'invalid_field',
    );

    assertEquals(
      (await t.call(`${proposalsPath}/${proposal.id}/reject`, 'POST')).code,
      'proposal_changed',
    );
    const undo = await t.call(`${proposalsPath}/${proposal.id}/revert`, 'POST');
    assertEquals(undo.status, 200);
    const undone = await settled(t, proposal.id);
    assertEquals([undone.state, undone.publication!.state], [
      'rejected',
      'none',
    ]);
    assertEquals(undone.details.isUndone, true);
    assertEquals(await tree(t.root), before);
    assertEquals(await places(t.f.store, t.root), known);
    await t.scan.run();
    await t.tidyFiles.names.refresh();
    assertEquals(await own(), kept);
    // Whoever undid it does not want to be asked again.
    assertEquals(await t.proposals(), []);
    assertEquals(
      (await t.call(`${proposalsPath}/${proposal.id}/revert`, 'POST')).code,
      'proposal_changed',
    );
  },
);

apiTest(
  'API file names: a refused move or undo says what is in the way and changes nothing',
  async (t) => {
    await t.song('In/a.mp3');
    const [proposal] = await suggested(t, 1);
    const accept = () =>
      t.call(`${proposalsPath}/${proposal.id}/accept`, 'POST');
    await t.file('Mira/Tide (2011)/01 One.mp3');
    const before = await tree(t.root);
    assertEquals((await accept()).status, 200);
    const refused = await settled(t, proposal.id);
    assertEquals([refused.state, refused.publication!.error], ['open', {
      code: 'suggestion_changed',
      message:
        'Nothing was moved. The tags or files are different now. If other names fit, Melofon suggests them.',
    }]);
    assertEquals(await tree(t.root), before);

    // Out of the way, and the same button works.
    await Deno.remove(`${t.root}/Mira`, { recursive: true });
    assertEquals((await accept()).status, 200);
    assertEquals((await settled(t, proposal.id)).state, 'accepted');
    await t.file('In/a.mp3');
    const now = await tree(t.root);
    await t.call(`${proposalsPath}/${proposal.id}/revert`, 'POST');
    const kept = await settled(t, proposal.id);
    assertEquals([kept.state, kept.publication!.error], ['accepted', {
      code: 'file_exists',
      message:
        'Not undone. The files stay where they are. There is another file or folder with this name: In/a.mp3',
    }]);
    assertEquals(await tree(t.root), now);
  },
);

for (const fits of [false, true]) {
  apiTest(
    `API file names: after a refusal the suggestion goes, and ${
      fits ? 'other names that fit come' : 'nothing comes when no names fit'
    }`,
    async (t) => {
      await t.song('In/a.mp3');
      const [proposal] = await suggested(t, 1);
      if (fits) {
        await t.f.store.naming.set(t.library.id, {
          enabled: true,
          template: '{album}/{title}',
        });
      } else await t.file('Mira/Tide (2011)/01 One.mp3');
      await t.call(`${proposalsPath}/${proposal.id}/accept`, 'POST');
      assertEquals(
        (await settled(t, proposal.id)).publication!.error!.code,
        'suggestion_changed',
      );
      await t.tidyFiles.names.refresh();
      const left = await t.proposals();
      assertEquals(left.map((row) => names(row).to), fits ? ['Tide'] : []);
      assert(left.every(({ id }) => id !== proposal.id));
    },
  );
}

apiTest(
  'API file names: many albums wait for the scan, move in turn, and Stop leaves the rest',
  async (t) => {
    for (const album of ['A', 'B', 'C', 'D']) {
      await t.song(`In ${album}/a.mp3`, { TALB: album });
    }
    const all = await suggested(t, 4);
    assertEquals((await t.call('/api/v1/admin/moves')).moves, {
      albumCount: 0,
      doneCount: 0,
      waitingFor: null,
    });
    const held = Promise.withResolvers<void>();
    const scanning = t.tidyFiles.relocations.scans.run(() => held.promise);
    const accepted = await t.call(`${proposalsPath}/accept`, 'POST', {
      ids: all.map(({ id }) => id),
    });
    assertEquals(
      accepted.results.map((r: { error: unknown }) => r.error),
      [null, null, null, null],
    );
    await eventually(async () =>
      (await t.call('/api/v1/admin/moves')).moves.waitingFor === 'scan'
    );
    assertEquals((await t.call('/api/v1/admin/moves')).moves, {
      albumCount: 4,
      doneCount: 0,
      waitingFor: 'scan',
    });
    assertEquals(
      (await t.call(`${proposalsPath}/${all[0].id}/accept`, 'POST')).code,
      'publication_pending',
    );
    assertEquals(
      (await t.call(`${proposalsPath}/${all[0].id}/reject`, 'POST')).code,
      'publication_pending',
    );
    assertEquals(
      (await t.call('/api/v1/admin/moves/stop', 'POST')).stoppedCount,
      4,
    );
    held.resolve();
    await scanning;
    const open = await t.proposals();
    assertEquals(open.map(({ publication }) => publication!.state), [
      'none',
      'none',
      'none',
      'none',
    ]);
    await t.call(`${proposalsPath}/accept`, 'POST', {
      ids: all.map(({ id }) => id),
    });
    await eventually(async () =>
      (await t.proposals('state=accepted')).length === 4
    );
    assertEquals(Object.keys((await tree(t.root)).files).sort(), [
      'Mira/A (2011)/01 One.mp3',
      'Mira/B (2011)/01 One.mp3',
      'Mira/C (2011)/01 One.mp3',
      'Mira/D (2011)/01 One.mp3',
    ]);
  },
);

apiTest(
  'API file names: folders for somebody else take a second yes',
  async (t) => {
    await t.song('In/a.mp3');
    const [proposal] = await suggested(t, 1);
    // As the check finds it where the server may not give folders away.
    await rawSql(t.f.store).run(
      `UPDATE candidates SET details = json_merge_patch(details,
      '{"names":{"otherAccess":"Mira"}}') WHERE id = '${proposal.id}'`,
    );
    const path = `${proposalsPath}/${proposal.id}/accept`;
    const first = await t.call(path, 'POST');
    assertEquals([first.status, first.code], [409, 'folder_access']);
    assertEquals(
      (await t.call(path, 'POST', { isOtherAccessAllowed: 'yes' })).code,
      'invalid_field',
    );
    assertEquals((await one(t, proposal.id)).publication!.state, 'none');
    const second = await t.call(path, 'POST', { isOtherAccessAllowed: true });
    assertEquals(second.status, 200);
    assertEquals((await settled(t, proposal.id)).state, 'accepted');
  },
);

apiTest(
  'API file names: a dismissed tag fix lets names be suggested',
  async (t) => {
    await t.song('In/a.mp3', { TIT2: 'One\u200b' });
    await t.scan.run();
    await t.call(naming(t), 'PATCH', { isEnabled: true });
    await t.tidyFiles.names.refresh();
    assertEquals(await t.proposals(), []);
    const { preview } = await t.call(`${naming(t)}/preview`, 'POST', {
      template: '{album}/{title}',
    });
    assertEquals(
      preview.unnamed[0].message,
      'It has an open tag fix. Decide on that first.',
    );
    const { proposals } = await t.call(
      `${proposalsPath}?kind=fields&state=open`,
    );
    await t.call(`${proposalsPath}/${proposals[0].id}/reject`, 'POST');
    await eventually(async () => (await t.proposals()).length === 1);
  },
);

apiTest('API file names: only an admin sees or moves anything', async (t) => {
  await t.f.auth.users.create(t.f.admin.id, {
    username: 'listener',
    password: 'password-listener',
    role: 'user',
  });
  const { credential } = await t.f.login(
    'bearer',
    'listener',
    'password-listener',
  );
  for (const path of [naming(t), '/api/v1/admin/moves']) {
    assertEquals((await t.f.get(path, credential)).status, 403);
  }
  const stop = await t.f.json(
    '/api/v1/admin/moves/stop',
    'POST',
    {},
    credential,
  );
  assertEquals(stop.status, 403);
});

apiTest(
  'API file names: an album can move into a folder inside its own',
  async (t) => {
    await t.song('Mira/a.mp3');
    const [proposal] = await suggested(t, 1);
    await t.call(`${proposalsPath}/${proposal.id}/accept`, 'POST');
    assertEquals((await settled(t, proposal.id)).state, 'accepted');
    // The scan of both folders that a move asks for.
    await t.scan.run();
    assertEquals((await t.scan.status()).lastError, null);
    assertEquals(Object.values(await places(t.f.store, t.root)), [
      'Mira/Tide (2011)/01 One.mp3',
    ]);
  },
);

apiTest(
  'API file names: whoever asks twice at once gets one move, and one undo',
  async (t) => {
    await t.song('In/a.mp3');
    const [proposal] = await suggested(t, 1);
    const twice = async (action: string) => {
      const path = `${proposalsPath}/${proposal.id}/${action}`;
      const answers = await Promise.all([
        t.call(path, 'POST'),
        t.call(path, 'POST'),
      ]);
      return answers.map(({ status, code }) => `${status} ${code ?? ''}`.trim())
        .sort();
    };
    assertEquals(await twice('accept'), ['200', '409 publication_pending']);
    assertEquals((await settled(t, proposal.id)).state, 'accepted');
    assertEquals(await twice('revert'), ['200', '409 publication_pending']);
    assertEquals((await settled(t, proposal.id)).state, 'rejected');
  },
);

apiTest(
  'API file names: a dismissed or undone suggestion can be accepted after all',
  async (t) => {
    await t.song('In/a.mp3');
    const [{ id }] = await suggested(t, 1);
    const before = await tree(t.root);
    const act = (action: string) =>
      t.call(`${proposalsPath}/${id}/${action}`, 'POST');
    assertEquals((await act('reject')).proposal.state, 'rejected');
    // Lyrics that came since are no new question, but they go along.
    await t.file('In/a.lrc');
    await t.tidyFiles.names.refresh();
    assertEquals(await t.proposals(), []);
    const accepted = await act('accept');
    assertEquals(accepted.status, 200);
    const moved = await settled(t, id);
    assertEquals([moved.state, moved.publication!.state], ['accepted', 'none']);
    assertEquals(Object.keys((await tree(t.root)).files).sort(), [
      'Mira/Tide (2011)/01 One.lrc',
      'Mira/Tide (2011)/01 One.mp3',
    ]);

    await act('revert');
    const undone = await settled(t, id);
    assertEquals([undone.state, undone.details.isUndone], ['rejected', true]);
    await t.scan.run();
    await t.tidyFiles.names.refresh();
    assertEquals((await one(t, id)).details.isUndone, true);
    assertEquals((await act('accept')).status, 200);
    const again = await settled(t, id);
    assertEquals([again.state, again.details.isUndone], [
      'accepted',
      undefined,
    ]);
    assertEquals((await act('accept')).code, 'proposal_changed');

    // Refused after all: it stays dismissed, with the reason.
    await act('revert');
    await settled(t, id);
    await t.file('Mira/Tide (2011)/01 One.mp3');
    assertEquals((await act('accept')).status, 200);
    const refused = await settled(t, id);
    assertEquals([refused.state, refused.publication!.error!.code], [
      'rejected',
      'suggestion_changed',
    ]);
    assertEquals(
      (await tree(t.root)).files['In/a.mp3'],
      before.files['In/a.mp3'],
    );
  },
);

apiTest(
  'API file names: Stop leaves a dismissed suggestion dismissed',
  async (t) => {
    await t.song('In/a.mp3');
    const [{ id }] = await suggested(t, 1);
    await t.call(`${proposalsPath}/${id}/reject`, 'POST');
    const held = Promise.withResolvers<void>();
    const scanning = t.tidyFiles.relocations.scans.run(() => held.promise);
    await t.call(`${proposalsPath}/${id}/accept`, 'POST');
    // A look at the library meanwhile does not offer the album anew.
    await t.tidyFiles.names.refresh();
    assertEquals(await t.proposals(), []);
    assertEquals((await one(t, id)).publication!.state, 'pending');
    await t.call('/api/v1/admin/moves/stop', 'POST');
    held.resolve();
    await scanning;
    const { state, publication } = await one(t, id);
    assertEquals([state, publication!.state], ['rejected', 'none']);
  },
);
