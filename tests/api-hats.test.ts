import { assert, assertEquals, assertRejects } from '@std/assert';
import { cp } from 'node:fs/promises';
import { apiFixture, error } from './helpers/api.ts';
import type { hatPayload } from '../layers/melofon/admin-payloads.ts';
import { hangGuard } from './helpers/http.ts';

type Hat = ReturnType<typeof hatPayload>;

const base = '/api/v1/admin/hats';

async function fixtureHat(
  root: string,
  name: string,
  manifest = {},
  source?: string,
) {
  await Deno.mkdir(`${root}/${name}/routes/probe`, { recursive: true });
  await Deno.writeTextFile(
    `${root}/${name}/manifest.json`,
    JSON.stringify({
      routes: `/${name}`,
      ...manifest,
    }),
  );
  await Deno.writeTextFile(
    `${root}/${name}/routes/probe/get.ts`,
    source ??
      `export default () => ({hat: ${JSON.stringify(name)}});`,
  );
}
async function fixture() {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-api-hats-' });
  const root = `${dir}/layers`;
  try {
    await cp('layers', root, { recursive: true });
    await fixtureHat(root, 'extra', {
      port: 12345,
      settings: { 'fixture.message': { type: 'string', default: 'ready' } },
    });
    await fixtureHat(root, 'bad-json');
    await Deno.writeTextFile(`${root}/bad-json/manifest.json`, '{bad');
    await fixtureHat(
      root,
      'bad-import',
      {},
      'throw new Error("fixture import failure"); export default () => "never";',
    );
    await fixtureHat(
      root,
      'setup-fixture',
      { setup: true },
      'throw new Error("setup must not import"); export default () => "never";',
    );
    // This hat deliberately bypasses API middleware to observe the core port's
    // authorization and loader scope through a real HTTP consumer.
    await fixtureHat(
      root,
      'service-probe',
      {},
      `
export default async (request, context) => {
  const p = new URL(request._raw.url).searchParams;
  const hats = context.app.hats;
  try {
    const result = await hats[p.get('op')](p.get('caller'), p.get('name'));
    return {result, methods: Object.keys(hats).sort()};
  } catch (error) {
    return new Response(JSON.stringify({code: error.code, type: error.name}), {
      status: error.code === 'forbidden' ? 403 : 409,
      headers: {'Content-Type': 'application/json'}
    });
  }
};`,
    );
    const f = await apiFixture({
      hats: {
        layersRoot: root,
        extraPorts: 3,
        env: ([own, ws, actual]) => ({
          MELOFON_LISTEN_owntone: `${own},${ws}`,
          MELOFON_LISTEN_extra: String(actual),
        }),
      },
    });
    return {
      ...f,
      root,
      actual: f.extraPorts[2],
      async list(credential: string) {
        const response = await f.get(base, credential);
        assertEquals(response.status, 200);
        return await response.json() as {
          hats: Hat[];
          isRestartRequired: boolean;
          offset: number;
          limit: number;
          total: number;
        };
      },
      async close() {
        await f.close();
        await Deno.remove(dir, { recursive: true });
      },
    };
  } catch (error) {
    await Deno.remove(dir, { recursive: true });
    throw error;
  }
}

Deno.test('API hats: admin list exposes shipped and fixture lifecycle facts; every route rejects users', async () => {
  const f = await fixture();
  try {
    const admin = await f.login('cookie');
    await f.auth.users.create(f.admin.id, {
      username: 'reader',
      password: 'password-reader',
      role: 'user',
    });
    const user = await f.login('bearer', 'reader', 'password-reader');
    for (
      const [method, path, body] of [
        ['GET', base, undefined],
        ['POST', `${base}/rescan`, {}],
        ['PUT', `${base}/extra/active`, { isActive: true }],
        ['PUT', `${base}/extra/active`, { isActive: false }],
      ] as const
    ) {
      await error(
        await f.json(path, method, body, user.credential),
        403,
        'forbidden',
      );
      await error(await f.json(path, method, body), 401, 'unauthenticated');
    }
    const list = await f.list(admin.credential);
    assertEquals(list.isRestartRequired, false);
    for (const name of ['melofon', 'opensubsonic', 'owntone', 'share']) {
      const hat = list.hats.find((hat) => hat.name === name)!;
      assertEquals([
        hat.state,
        hat.isActive,
        hat.isPendingRestart,
        hat.errors,
        hat.isSetup,
      ], ['active', true, false, [], false]);
    }
    const extra = list.hats.find((hat) => hat.name === 'extra')!;
    assertEquals(Object.keys(extra).sort(), [
      'errors',
      'isActive',
      'isPendingRestart',
      'isSetup',
      'mounts',
      'name',
      'ports',
      'settings',
      'state',
    ]);
    assertEquals(extra.ports, { claimed: [12345], actual: [f.actual] });
    assertEquals(extra.mounts, [{
      folder: `${f.root}/extra/routes`,
      prefix: '/extra',
    }]);
    assertEquals(extra.settings, ['fixture.message']);
    assertEquals(extra.state, 'loaded');
    for (
      const [name, phase, code] of [
        ['bad-json', 'manifest', 'hat_manifest_failed'],
        ['bad-import', 'import', 'hat_import_failed'],
      ]
    ) {
      const hat = list.hats.find((hat) => hat.name === name)!;
      assertEquals(hat.state, 'failed');
      assertEquals(hat.errors[0].phase, phase);
      assertEquals(hat.errors[0].code, code);
      assert(hat.errors[0].message.length > 0);
      assert(hat.errors[0].file?.startsWith(`${f.root}/${name}`));
    }
    assertEquals(
      list.hats.find((hat) => hat.name === 'setup-fixture')?.isSetup,
      true,
    );
    const rescan = await f.json(`${base}/rescan`, 'POST', {}, admin.credential);
    assertEquals(rescan.status, 200);
    const { offset, limit, total, ...snapshot } = list;
    assertEquals({ offset, limit, total }, {
      offset: 0,
      limit: list.hats.length,
      total: list.hats.length,
    });
    assertEquals(await rescan.json(), snapshot);
  } finally {
    await f.close();
  }
});

Deno.test('API hats: runtime activation opens a mapped port; deactivation keeps serving and notifies', async () => {
  const f = await fixture();
  try {
    const admin = await f.login('bearer');
    const fetchExtra = () =>
      fetch(`http://melofon.home:${f.actual}/extra/probe`, {
        signal: hangGuard(),
      });
    await assertRejects(fetchExtra, TypeError);
    const before = f.notifications.length;
    let response = await f.json(
      `${base}/extra/active`,
      'PUT',
      { isActive: true },
      admin.credential,
    );
    assertEquals(response.status, 200);
    let { hat } = await response.json();
    assertEquals([hat.state, hat.isActive, hat.isPendingRestart], [
      'active',
      true,
      false,
    ]);
    response = await fetchExtra();
    assertEquals(await response.json(), { hat: 'extra' });
    assertEquals((await f.list(admin.credential)).isRestartRequired, false);
    response = await f.json(
      `${base}/extra/active`,
      'PUT',
      { isActive: false },
      admin.credential,
    );
    assertEquals(response.status, 200);
    ({ hat } = await response.json());
    assertEquals([hat.state, hat.isActive, hat.isPendingRestart], [
      'active',
      false,
      true,
    ]);
    response = await fetchExtra();
    assertEquals(await response.json(), { hat: 'extra' });
    assertEquals((await f.list(admin.credential)).isRestartRequired, true);
    assertEquals(f.notifications.slice(before), [['hats'], ['hats']]);
    await error(
      await f.json(
        `${base}/melofon/active`,
        'PUT',
        { isActive: false },
        admin.credential,
      ),
      409,
      'hat_self',
    );
    await error(
      await f.json('/_melofon/api/v1/admin/hats/melofon/active', 'PUT', {
        isActive: false,
      }, admin.credential),
      409,
      'hat_self',
    );
    assertEquals(
      (await f.list(admin.credential)).hats.find((h) => h.name === 'melofon')
        ?.isActive,
      true,
    );
  } finally {
    await f.close();
  }
});

Deno.test('API hats: rescan imports no code; found activation waits; failed/reserved/unknown and bind errors are typed', async () => {
  const f = await fixture();
  const held = Deno.listen({ hostname: '0.0.0.0', port: f.actual });
  let heldOpen = true;
  try {
    const admin = await f.login('bearer');
    const marker = `${f.root}/imported`;
    await fixtureHat(
      f.root,
      'later',
      {},
      `Deno.writeTextFileSync(${
        JSON.stringify(marker)
      }, 'imported'); throw new Error('must not import'); export default () => 'never';`,
    );
    let response = await f.json(`${base}/rescan`, 'POST', {}, admin.credential);
    assertEquals(response.status, 200);
    assertEquals(
      (await response.json()).hats.find((h: Hat) => h.name === 'later').state,
      'found',
    );
    response = await f.json(
      `${base}/later/active`,
      'PUT',
      { isActive: true },
      admin.credential,
    );
    assertEquals(response.status, 200);
    const { hat: later } = await response.json();
    assertEquals([later.state, later.isActive, later.isPendingRestart], [
      'found',
      true,
      true,
    ]);
    assertEquals((await f.list(admin.credential)).isRestartRequired, true);
    await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound);
    response = await f.get('/later/probe');
    assertEquals(response.status, 404);
    await response.body?.cancel();
    for (const active of [true, false]) {
      for (
        const [name, status, code] of [
          ['bad-json', 409, 'hat_failed'],
          ['bad-import', 409, 'hat_failed'],
          ['setup-fixture', 409, 'hat_reserved'],
          ['missing', 404, 'not_found'],
        ] as const
      ) {
        await error(
          await f.json(
            `${base}/${name}/active`,
            'PUT',
            { isActive: active },
            admin.credential,
          ),
          status,
          code,
        );
      }
    }
    const failed = await error(
      await f.json(
        `${base}/extra/active`,
        'PUT',
        { isActive: true },
        admin.credential,
      ),
      409,
      'activation_failed',
    );
    const extra = (await f.list(admin.credential)).hats.find((h) =>
      h.name === 'extra'
    )!;
    assertEquals([extra.state, extra.isActive], ['loaded', false]);
    assertEquals(extra.errors[0].phase, 'activate');
    assertEquals(failed.message, extra.errors[0].message);
    assertEquals(
      (await f.store.hats.list()).find((h) => h.name === 'extra'),
      undefined,
    );
    held.close();
    heldOpen = false;
    response = await f.json(
      `${base}/extra/active`,
      'PUT',
      { isActive: true },
      admin.credential,
    );
    assertEquals(response.status, 200);
    assertEquals((await response.json()).hat.errors, []);
    response = await fetch(`http://melofon.home:${f.actual}/extra/probe`, {
      signal: hangGuard(),
    });
    assertEquals(await response.json(), { hat: 'extra' });
  } finally {
    if (heldOpen) held.close();
    await f.close();
  }
});

Deno.test('API hats: repeated rescans replace discovery errors and retain load and activation errors', async () => {
  const f = await fixture();
  const held = Deno.listen({ hostname: '0.0.0.0', port: f.actual });
  try {
    const { credential } = await f.login('bearer');
    await error(
      await f.json(
        `${base}/extra/active`,
        'PUT',
        { isActive: true },
        credential,
      ),
      409,
      'activation_failed',
    );
    const names = ['extra', 'bad-json', 'bad-import'];
    const before = (await f.list(credential)).hats;
    const originals = new Map<string, string>();
    for (const name of names) {
      const file = `${f.root}/${name}/manifest.json`;
      originals.set(name, await Deno.readTextFile(file));
      await Deno.writeTextFile(file, JSON.stringify({ port: 0 }));
    }
    const rescan = async () => {
      const response = await f.json(`${base}/rescan`, 'POST', {}, credential);
      assertEquals(response.status, 200);
      const body = await response.json() as {
        hats: Hat[];
        isRestartRequired: boolean;
      };
      assertEquals(body.isRestartRequired, true);
      assertEquals(await f.list(credential), {
        ...body,
        offset: 0,
        limit: body.hats.length,
        total: body.hats.length,
      });
      return body.hats.filter((h) => names.includes(h.name));
    };
    const first = await rescan();
    for (const hat of first) {
      const retained = before.find((h) => h.name === hat.name)!.errors.filter((
        e,
      ) => e.phase === 'import' || e.phase === 'activate');
      assertEquals(hat.errors.slice(0, retained.length), retained);
      assertEquals(hat.errors.map((e) => e.code), [
        ...retained.map((e) => e.code),
        'hat_manifest_failed',
        'hat_changed',
      ]);
      assert(hat.errors[retained.length].message.includes('port'));
      assertEquals(hat.isPendingRestart, true);
    }
    assertEquals(await rescan(), first);
    assertEquals(await rescan(), first);
    // A different discovery failure replaces the previous one too.
    for (const name of names) {
      await Deno.writeTextFile(`${f.root}/${name}/manifest.json`, '[]');
    }
    for (const hat of await rescan()) {
      assertEquals(
        hat.errors.filter((e) => e.code === 'hat_manifest_failed').map((e) =>
          e.message
        ),
        ['manifest must be an object'],
      );
    }
    // Restoring bytes does not reload startup code or clear the restart marker.
    for (const [name, contents] of originals) {
      await Deno.writeTextFile(`${f.root}/${name}/manifest.json`, contents);
    }
    const restored = await rescan();
    for (const hat of restored) {
      assertEquals(
        hat.errors.slice(0, -1),
        before.find((h) => h.name === hat.name)!.errors,
      );
      assertEquals(hat.errors.at(-1)?.code, 'hat_changed');
      assertEquals(hat.isPendingRestart, true);
    }
    assertEquals(await rescan(), restored);
  } finally {
    held.close();
    await f.close();
  }
});

Deno.test('API hats: active input and inherited JSON/Origin boundaries apply before mutations', async () => {
  const f = await fixture();
  try {
    const bearer = await f.login('bearer');
    const cookie = await f.login('cookie');
    const path = `${base}/extra/active`;
    for (const active of [undefined, null, 'true', 1, [], {}]) {
      await error(
        await f.json(path, 'PUT', { isActive: active }, bearer.credential),
        400,
        'invalid_field',
      );
    }
    await error(
      await f.json(
        path,
        'PUT',
        { isActive: true, extra: true },
        bearer.credential,
      ),
      400,
      'unknown_field',
    );
    await error(
      await f.json(
        `${base}/rescan`,
        'POST',
        { extra: true },
        bearer.credential,
      ),
      400,
      'unknown_field',
    );
    for (const body of ['{bad', '[]', 'null']) {
      await error(
        await f.request(path, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${bearer.credential}`,
            Origin: f.origin,
            'Content-Type': 'application/json',
          },
          body,
        }),
        400,
        'not_json',
      );
    }
    await error(
      await f.request(path, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${bearer.credential}`,
          Origin: f.origin,
          'Content-Type': 'text/plain',
        },
        body: '{}',
      }),
      415,
      'unsupported_media_type',
    );
    await error(
      await f.json(
        path,
        'PUT',
        { isActive: true, extra: 'x'.repeat(65536) },
        bearer.credential,
      ),
      413,
      'too_large',
    );
    for (
      const [target, method, body] of [
        [path, 'PUT', { isActive: true }],
        [`${base}/rescan`, 'POST', {}],
      ] as const
    ) {
      for (const origin of ['http://foreign.test', 'null']) {
        for (const signed of [bearer, cookie]) {
          await error(
            await f.json(target, method, body, signed.credential, origin),
            403,
            'origin',
          );
        }
      }
      await error(
        await f.json(target, method, body, cookie.credential, null),
        403,
        'origin',
      );
    }
    assertEquals(
      (await f.list(bearer.credential)).hats.find((h) => h.name === 'extra')
        ?.isActive,
      false,
    );
    const response = await f.json(
      path,
      'PUT',
      { isActive: true },
      bearer.credential,
      null,
    );
    assertEquals(response.status, 200);
    await response.body?.cancel();
  } finally {
    await f.close();
  }
});

Deno.test('API hats: core port checks fresh caller roles for every method and loader scopes self protection per hat', async () => {
  const f = await fixture();
  try {
    const admin = await f.login('bearer');
    const user = await f.auth.users.create(f.admin.id, {
      username: 'reader',
      password: 'password-reader',
      role: 'user',
    });
    const signed = await f.login('bearer', 'reader', 'password-reader');
    let response = await f.json(`${base}/service-probe/active`, 'PUT', {
      isActive: true,
    }, admin.credential);
    assertEquals(response.status, 200);
    await response.body?.cancel();
    const probe = (op: string, caller: string, name = 'extra') =>
      f.get(
        `/service-probe/probe?${new URLSearchParams({ op, caller, name })}`,
      );
    for (const op of ['list', 'rescan', 'activate', 'deactivate']) {
      for (const caller of [user.id, 'missing-user']) {
        response = await probe(op, caller);
        assertEquals(response.status, 403);
        assertEquals(await response.json(), {
          code: 'forbidden',
          type: 'HatServiceError',
        });
      }
    }
    response = await probe('list', f.admin.id);
    assertEquals(response.status, 200);
    assertEquals((await response.json()).methods, [
      'activate',
      'deactivate',
      'list',
      'rescan',
    ]);
    response = await probe('deactivate', f.admin.id, 'service-probe');
    assertEquals(response.status, 409);
    assertEquals(await response.json(), {
      code: 'hat_self',
      type: 'HatServiceError',
    });
    await f.auth.users.update(f.admin.id, user.id, { role: 'admin' });
    response = await probe('list', user.id);
    assertEquals(response.status, 200);
    await response.body?.cancel();
    response = await f.get(base, signed.credential);
    assertEquals(response.status, 200);
    await response.body?.cancel();
    await f.auth.users.update(f.admin.id, user.id, { role: 'user' });
    for (const op of ['list', 'rescan', 'activate', 'deactivate']) {
      response = await probe(op, user.id);
      assertEquals(response.status, 403);
      await response.body?.cancel();
    }
    await error(await f.get(base, signed.credential), 403, 'forbidden');
    assertEquals(
      (await f.list(admin.credential)).hats.find((h) => h.name === 'extra')
        ?.isActive,
      false,
    );
  } finally {
    await f.close();
  }
});
