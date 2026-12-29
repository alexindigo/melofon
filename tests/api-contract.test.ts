import { assert, assertEquals } from '@std/assert';
import type { Sent } from '../web/src/protocol/compatibility.ts';
import type { Playlist } from '../web/src/protocol/types.ts';
import {
  contractProblems,
  contractRoutes,
  linkedRoutes,
  routeKey,
  uncheckedAnswers,
} from './helpers/api-contract.ts';

const api = 'layers/melofon/api';

/** Every handler that does not answer with JSON, by what it answers with. */
const withoutJson = {
  'DELETE /admin/libraries/{id}': 'no content',
  'DELETE /admin/log': 'no content',
  'GET /admin/log/text': 'text',
  'GET /admin/proposals/{id}/image': 'image',
  'HEAD /admin/proposals/{id}/image': 'image',
  'DELETE /admin/users/{id}': 'no content',
  'DELETE /admin/users/{id}/sessions': 'no content',
  'GET /albums/{id}/download': 'archive',
  'HEAD /albums/{id}/download': 'archive',
  'DELETE /albums/{id}/star': 'no content',
  'GET /artists/{id}/download': 'archive',
  'HEAD /artists/{id}/download': 'archive',
  'DELETE /artists/{id}/star': 'no content',
  'GET /artwork/{id}': 'image',
  'POST /cleanup/files': 'media',
  'GET /events': 'WebSocket',
  'DELETE /me/bookmarks/{songId}': 'no content',
  'DELETE /me/sessions': 'no content',
  'DELETE /me/sessions/{id}': 'no content',
  'DELETE /players/{id}': 'no content',
  'POST /players/{id}/default': 'no content',
  'POST /players/{id}/next': 'no content',
  'POST /players/{id}/pause': 'no content',
  'POST /players/{id}/play': 'no content',
  'POST /players/{id}/previous': 'no content',
  'DELETE /players/{id}/queue': 'no content',
  'POST /players/{id}/queue/copy/add': 'no content',
  'POST /players/{id}/queue/copy/replace': 'no content',
  'DELETE /players/{id}/queue/items/{entryId}': 'no content',
  'POST /players/{id}/restart': 'no content',
  'POST /players/{id}/seek': 'no content',
  'DELETE /players/{id}/speakers/{speakerId}': 'no content',
  'POST /players/{id}/stop': 'no content',
  'DELETE /playlists/{id}': 'no content',
  'GET /playlists/{id}/download': 'archive',
  'HEAD /playlists/{id}/download': 'archive',
  'GET /playlists/{id}/m3u': 'playlist',
  'DELETE /playlists/{id}/songs': 'no content',
  'DELETE /podcast-episodes/{id}/download': 'no content',
  'GET /podcast-episodes/{id}/stream': 'media',
  'HEAD /podcast-episodes/{id}/stream': 'media',
  'DELETE /podcasts/{id}': 'no content',
  'DELETE /radio-stations/{id}': 'no content',
  'DELETE /radio-stations/{id}/artwork': 'no content',
  'GET /radio-stations/{id}/stream': 'media',
  'HEAD /radio-stations/{id}/stream': 'media',
  'DELETE /session': 'no content',
  'DELETE /shares/{id}': 'no content',
  'GET /songs/{id}/download': 'media',
  'HEAD /songs/{id}/download': 'media',
  'DELETE /songs/{id}/star': 'no content',
  'GET /songs/{id}/stream': 'media',
  'HEAD /songs/{id}/stream': 'media',
  'DELETE /speakers/{id}': 'no content',
  'DELETE /speakers/{id}/ignore': 'no content',
  'DELETE /speakers/{id}/pair': 'no content',
  'DELETE /speakers/{id}/password': 'no content',
  'GET /videos/{id}/captions': 'text',
  'GET /videos/{id}/hls.m3u8': 'playlist',
  'GET /videos/{id}/hls/segments/{index}.ts': 'media',
};

async function handlerSources(directory: string, prefix = '') {
  const found = new Map<string, string>();
  for await (const entry of Deno.readDir(directory)) {
    const path = `${prefix}${entry.name}`;
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory) {
      for (const [route, source] of await handlerSources(file, `${path}/`)) {
        found.set(route, source);
      }
    } else {
      const route = routeKey(path);
      if (route) found.set(route, await Deno.readTextFile(file));
    }
  }
  return found;
}

Deno.test('API contract: a handler path converts to the route it serves', () => {
  assertEquals(routeKey('players/get.ts'), 'GET /players');
  assertEquals(
    routeKey('players/#id/queue/items/#entryId/patch.ts'),
    'PATCH /players/{id}/queue/items/{entryId}',
  );
  assertEquals(
    routeKey('videos/#id/hls/segments/#index.ts/get.ts'),
    'GET /videos/{id}/hls/segments/{index}.ts',
  );
  for (const path of ['404.ts', '05-cache-control.ts', 'me/20-auth.ts']) {
    assertEquals(routeKey(path), undefined);
  }
});

Deno.test('API contract: links are the checks a handler runs on its response', () => {
  assertEquals(
    linkedRoutes(`
      const body: SentResponse<'GET /a'> = { a: 1 };
      send({ a: 1 } satisfies SentResponse<'GET /b'>);
      read() satisfies Promise<SentResponse<'GET /c'>>;
      catalogResponse<
        'PUT /d/{id}'
      >(request);
      mixResponse<'GET /a'>(request);`),
    ['GET /a', 'GET /b', 'GET /c', 'PUT /d/{id}'],
  );
});

Deno.test('API contract: a key outside a response check is not a link', () => {
  const cases = {
    'line comment': `// body satisfies SentResponse<'GET /a'>`,
    'block comment': `/* catalogResponse<'GET /a'>(request) */`,
    'unrelated generic': `export type Unrelated = Array<'GET /a'>;`,
    'unrelated call': `unrelated<'GET /a'>(request);`,
    'unused alias': `type Unused = SentResponse<'GET /a'>;`,
    string: `const text = "body satisfies SentResponse<'GET /a'>";`,
    template: "const text = `catalogResponse<'GET /a'>(request)`;",
  };
  const linked = Object.entries(cases)
    .filter(([, source]) => linkedRoutes(source).length > 0)
    .map(([name]) => name);
  assertEquals(linked, []);
});

Deno.test('API contract: every JSON answer of a handler needs its own check', () => {
  const type = `SentResponse<'GET /a'>`;
  const checked = {
    plain: `export default () => { return { a: 1 } satisfies ${type}; }`,
    response:
      `export default () => { return Response.json({ a: 1 } satisfies ${type}); }`,
    annotated: `export default function () {
      const body: ${type} = { a: 1 };
      return Response.json(body, { status: 201 });
    }`,
    core: `export default function () {
      return core(async () => ({ a: 1 } satisfies ${type}));
    }`,
    'inner value': `export default function () {
      const rows = list.map((id) => { return { id }; });
      return { rows } satisfies ${type};
    }`,
    'return type': `export default function (): ${type} { return { a: 1 }; }`,
    'arrow return type':
      `export default async (): Promise<${type}> => ({ a: 1 });`,
    'returned name': `export default function () {
      const body: ${type} = { a: 1 };
      return body;
    }`,
    'no content': `export default () => new Response(null, { status: 204 });`,
  };
  for (const [name, source] of Object.entries(checked)) {
    assertEquals(uncheckedAnswers(source), [], name);
  }
  const good = `return { a: 1 } satisfies ${type};`;
  const unchecked = {
    'second object': `if (x) return { b: 1 }; ${good}`,
    'second response': `if (x) return Response.json({ b: 1 }); ${good}`,
    'untyped name':
      `const b = { b: 1 }; if (x) return Response.json(b); ${good}`,
    'other type': `if (x) return Response.json({ b: 1 } satisfies B); ${good}`,
    'reused name': `const c: ${type} = { a: 1 };
      if (x) { const c = { b: 1 }; return Response.json(c); } ${good}`,
    'returned name': `const b = { b: 1 }; if (x) return b; ${good}`,
    'returned other type': `if (x) return { b: 1 } satisfies B; ${good}`,
    'core object': `if (x) return core(async () => ({ b: 1 })); ${good}`,
    'core body':
      `if (x) return core(async () => { return { b: 1 }; }); ${good}`,
  };
  for (const [name, body] of Object.entries(unchecked)) {
    const source = `export default function () { ${body} }`;
    assertEquals(uncheckedAnswers(source).length, 1, name);
    assertEquals(
      contractProblems({
        handlers: new Map([['GET /a', source]]),
        contract: ['GET /a'],
        withoutJson: {},
      }),
      ['GET /a has a JSON answer without a contract check'],
      name,
    );
  }
});

Deno.test('API contract: returned bindings are resolved in their lexical scope', () => {
  const type = `SentResponse<'GET /a'>`;
  for (
    const source of [
      `function helper() { const body = { b: 1 }; }
     export default function () {
       const body: ${type} = { a: 1 }; return Response.json(body);
     }`,
      `export default function () {
       const body: ${type} = { a: 1 };
       if (x) { const body = { b: 1 }; }
       return body;
     }`,
    ]
  ) assertEquals(uncheckedAnswers(source), [], source);
  for (
    const source of [
      `const body: ${type} = { a: 1 };
     export default function (body) { return body; }`,
      `const body: ${type} = { a: 1 };
     export default function () { const { body } = input; return body; }`,
      `const body: ${type} = { a: 1 };
     export default function () { if (x) { var body = input; } return body; }`,
      `const body: ${type} = { a: 1 };
     export default function () { class body {} return body; }`,
      `const body: ${type} = { a: 1 };
     export default function () { enum body { value } return body; }`,
    ]
  ) assertEquals(uncheckedAnswers(source).length, 1, source);
});

Deno.test('API contract: class-static and namespace bindings do not authorize outer answers', () => {
  for (const kind of ['const', 'var']) {
    for (
      const declaration of [
        `class Helper { static { ${kind} body: SentResponse<'GET /a'> = { a: 1 }; } }`,
        `namespace Helper { ${kind} body: SentResponse<'GET /a'> = { a: 1 }; }`,
      ]
    ) {
      assertEquals(
        uncheckedAnswers(`
      const body = { b: 1 };
      ${declaration}
      export default () => body;
    `).length,
        1,
      );
    }
  }
});

Deno.test('API contract: typed bindings after a handler are recognized', () => {
  const type = `SentResponse<'GET /a'>`;
  for (
    const handler of [
      'export default () => body;',
      'export default () => { return body; };',
      'export default () => Response.json(body);',
    ]
  ) {
    assertEquals(
      uncheckedAnswers(`${handler}\nconst body: ${type} = { a: 1 };`),
      [],
    );
    assertEquals(
      uncheckedAnswers(`${handler}\nconst body = { a: 1 };`).length,
      1,
    );
  }
});

Deno.test('API contract: parameter initializers exclude body vars', () => {
  for (const outer of ['', ': SentResponse']) {
    for (const body of ['', ': SentResponse']) {
      const problems = uncheckedAnswers(`const body${outer} = {};
          function reply(response = Response.json(body)) {
            var body${body} = {}; Response.json(body);
          }`);
      assertEquals(problems.length, Number(!outer) + Number(!body));
    }
  }
});

Deno.test('API contract: repeated vars retain their constraint', () => {
  for (
    const source of [
      'var body: SentResponse; export default () => body; var body;',
      'var body; export default () => body; var body: SentResponse;',
    ]
  ) assertEquals(uncheckedAnswers(source), []);
});

Deno.test('API contract: parameters use their own constraint', () => {
  const parameters = [
    'body: SentResponse',
    'body: SentResponse = {}',
    'body',
    'body = input',
    '{ body }: SentResponse',
  ];
  for (const parameter of parameters) {
    for (
      const source of [
        `export default function (${parameter}) { return Response.json(body); }`,
        `const reply = function (${parameter}) { return Response.json(body); };`,
        `export default (${parameter}) => body;`,
      ]
    ) {
      assertEquals(
        uncheckedAnswers(`const body: SentResponse = {}; ${source}`).length,
        Number(!parameter.startsWith('body:')),
        source,
      );
    }
  }
  const property =
    'class C { constructor(public body: SentResponse) { Response.json(body); } }';
  assertEquals(uncheckedAnswers(property), []);
});

Deno.test('API contract: switch discriminants exclude case bindings', () => {
  for (const outer of ['', ': SentResponse']) {
    for (const body of ['', ': SentResponse']) {
      const problems = uncheckedAnswers(`const body${outer} = {};
          switch (Response.json(body)) {
            default: const body${body} = {}; Response.json(body);
          }`);
      assertEquals(problems.length, Number(!outer) + Number(!body));
    }
  }
});

Deno.test('API contract: table keys are routes', () => {
  assertEquals(
    contractRoutes(`
type Other = {
  'GET /other': 1;
};
export interface ApiResponses {
  'GET /a': { a: 1 };
  'PUT /c/{id}': {
    'GET /nested': 1;
  };
}
`),
    ['GET /a', 'PUT /c/{id}'],
  );
});

Deno.test('API contract: unlinked, mislinked and stale routes are problems', () => {
  const linked = (route: string) => `x satisfies SentResponse<'${route}'>`;
  const good = {
    handlers: new Map([['GET /a', linked('GET /a')], ['DELETE /a', '204']]),
    contract: ['GET /a'],
    withoutJson: { 'DELETE /a': 'no content' },
  };
  assertEquals(contractProblems(good), []);
  const problems = (handlers: [string, string][]) =>
    contractProblems({
      ...good,
      handlers: new Map([...good.handlers, ...handlers]),
    });
  assertEquals(problems([['GET /b', 'return {}']]), [
    'GET /b is not linked to the contract',
  ]);
  assertEquals(problems([['GET /b', linked('GET /a')]]), [
    'GET /b is checked as GET /a',
    'GET /b is not linked to the contract',
  ]);
  assertEquals(problems([['GET /b', linked('GET /b')]]), [
    'GET /b is missing from the contract',
  ]);
  assertEquals(problems([['DELETE /a', linked('DELETE /a')]]), [
    'DELETE /a is linked but listed as no content',
  ]);
  assertEquals(contractProblems({ ...good, handlers: new Map() }), [
    'GET /a has no handler',
    'DELETE /a is listed as no content but has no handler',
  ]);
});

Deno.test('API contract: every handler is tied to its own response type', async () => {
  const handlers = await handlerSources(api);
  const contract = contractRoutes(
    await Deno.readTextFile('web/src/protocol/responses.ts'),
  );
  assert(handlers.size > 0 && contract.length > 0);
  assertEquals(contractProblems({ handlers, contract, withoutJson }), []);
});

Deno.test('API contract: fields added later are optional to read, required to send', () => {
  type Optional<T, K extends keyof T> = undefined extends T[K] ? true : false;
  const read: Optional<Playlist, 'version'> = true;
  const sent: Optional<
    Sent<{ playlists: Playlist[] }>['playlists'][0],
    'version'
  > = false;
  assert(read && !sent);
});
