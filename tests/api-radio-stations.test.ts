import { assert, assertEquals } from '@std/assert';
import { createRadio } from '../src/radio.ts';
import { apiFixture, error, unixMs } from './helpers/api.ts';
import { authFixture } from './helpers/authentication.ts';

const root = '/api/v1/radio-stations';
const streamUrl = 'http://station.home/live';
const homePageUrl = 'https://station.home/';

async function stationWrite(response: Response, status: number) {
  assertEquals(response.status, status, await response.clone().text());
  assertEquals(response.headers.get('cache-control'), 'private, no-store');
  assertEquals(response.headers.get('etag'), null);
  const body = await response.json();
  assertEquals(Object.keys(body), ['radioStation']);
  assertEquals(typeof body.radioStation.id, 'string');
  unixMs(body.radioStation.createdAtMs);
  unixMs(body.radioStation.updatedAtMs);
  assert(Object.hasOwn(body.radioStation, 'artwork'));
  return stationFields(body.radioStation);
}

function stationFields<T extends { artwork: unknown }>(station: T) {
  const { artwork: _artwork, ...fields } = station;
  return fields;
}

Deno.test('API station CRUD: either signed-in role writes the same shared collection', async () => {
  const f = await apiFixture();
  try {
    await f.auth.users.create(f.admin.id, {
      username: 'listener',
      password: 'password-listener',
      role: 'user',
    });
    const listener = (await f.login('cookie', 'listener', 'password-listener'))
      .credential;
    const admin = (await f.login('bearer')).credential;
    const created = await stationWrite(
      await f.json(root, 'POST', {
        name: '  Station  ',
        streamUrl,
      }, listener),
      201,
    );
    assertEquals([created.name, created.streamUrl, created.homePageUrl], [
      'Station',
      streamUrl,
      null,
    ]);
    const path = `${root}/${created.id}`;
    const detail = await f.get(path, admin);
    assertEquals(detail.status, 200);
    const previousTag = detail.headers.get('etag')!;
    assert(previousTag);
    assertEquals(stationFields((await detail.json()).radioStation), created);
    const updated = await stationWrite(
      await f.json(
        path,
        'PATCH',
        {
          homePageUrl,
        },
        admin,
        null,
      ),
      200,
    );
    assertEquals(
      [updated.id, updated.name, updated.streamUrl, updated.homePageUrl],
      [created.id, 'Station', streamUrl, homePageUrl],
    );
    const cleared = await stationWrite(
      await f.json(path, 'PATCH', {
        name: 'Renamed',
        homePageUrl: null,
      }, listener),
      200,
    );
    assertEquals(
      [
        cleared.name,
        cleared.streamUrl,
        cleared.homePageUrl,
        cleared.createdAtMs,
      ],
      ['Renamed', streamUrl, null, created.createdAtMs],
    );
    const after = await f.get(path, admin, { 'If-None-Match': previousTag });
    assertEquals(after.status, 200);
    assertEquals(stationFields((await after.json()).radioStation), cleared);
    const page = await f.get(root, listener);
    assertEquals(page.status, 200);
    const { radioStations, ...window } = await page.json();
    assertEquals(radioStations.map(stationFields), [cleared]);
    assertEquals(window, { offset: 0, limit: 50, total: 1 });
    const remove = () =>
      f.request(path, {
        method: 'DELETE',
        headers: { Cookie: listener, Origin: f.origin },
      });
    const deleted = await remove();
    assertEquals(deleted.status, 204);
    assertEquals(deleted.headers.get('cache-control'), 'private, no-store');
    assertEquals(await deleted.text(), '');
    await error(await f.get(path, admin), 404, 'not_found');
    await error(await remove(), 404, 'not_found');
  } finally {
    await f.close();
  }
});

Deno.test('API station CRUD: strict fields, core URL validation, origin and missing IDs', async () => {
  const f = await apiFixture();
  try {
    const { credential } = await f.login('cookie');
    const station = { name: 'Station', streamUrl };
    await error(await f.json(root, 'POST', station), 401, 'unauthenticated');
    await error(
      await f.json(root, 'POST', station, credential, null),
      403,
      'origin',
    );
    for (
      const [body, field, code] of [
        [{ streamUrl }, 'name', 'invalid_field'],
        [{ name: 'Station' }, 'streamUrl', 'invalid_field'],
        [{ ...station, name: ' ' }, 'name', 'invalid_field'],
        [{ ...station, name: 'nul\0arg' }, 'name', 'invalid_field'],
        [
          { ...station, streamUrl: 'ftp://station.home/' },
          'streamUrl',
          'invalid_field',
        ],
        [
          { ...station, homePageUrl: '/relative' },
          'homePageUrl',
          'invalid_field',
        ],
        [{ ...station, homePageUrl: '' }, 'homePageUrl', 'invalid_field'],
        [
          { ...station, homepageUrl: homePageUrl },
          'homepageUrl',
          'unknown_field',
        ],
      ] as const
    ) {
      await error(
        await f.json(root, 'POST', body, credential),
        400,
        code,
        field,
      );
    }
    const created = await stationWrite(
      await f.json(root, 'POST', station, credential),
      201,
    );
    const path = `${root}/${created.id}`;
    await error(
      await f.json(path, 'PATCH', { streamUrl: 'https://' }, credential),
      400,
      'invalid_field',
      'streamUrl',
    );
    await error(
      await f.json(path, 'PATCH', { name: null }, credential),
      400,
      'invalid_field',
      'name',
    );
    await error(
      await f.json(`${root}/missing`, 'PATCH', station, credential),
      404,
      'not_found',
    );
    await error(
      await f.json(`${root}/%00`, 'PATCH', station, credential),
      404,
      'not_found',
    );
    await error(
      await f.json(`${path}?name=ignored`, 'PATCH', station, credential),
      400,
      'unknown_field',
      'name',
    );
    const detail = await f.get(path, credential);
    assertEquals(detail.status, 200);
    assertEquals(stationFields((await detail.json()).radioStation), created);
  } finally {
    await f.close();
  }
});

Deno.test('radio.patch merges concurrent partial edits against serialized station state', async () => {
  const f = await authFixture();
  try {
    const radio = createRadio(f.store);
    const created = await radio.create({
      name: 'Station',
      streamUrl,
      homePageUrl,
    });
    assert(!('invalid' in created));
    const edits = await Promise.all([
      radio.patch(created.id, { name: 'Renamed' }),
      radio.patch(created.id, { homePageUrl: null }),
      radio.patch(created.id, { streamUrl: 'https://station.home/new' }),
    ]);
    const final = await radio.get(created.id);
    assert(final);
    assertEquals(
      [final.name, final.homePageUrl, final.streamUrl],
      ['Renamed', null, 'https://station.home/new'],
    );
    assertEquals(edits[2], final);
  } finally {
    await f.close();
  }
});
