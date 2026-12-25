// Ties every /api/v1 method handler to its own entry in the response contract.
const methods = 'get|head|post|put|patch|delete';

/** `players/#id/get.ts` serves `GET /players/{id}`. Middleware and error
 * pages are not method handlers and have no route. */
export function routeKey(path: string): string | undefined {
  const match = new RegExp(`^(.+)/(${methods})\\.ts$`).exec(path);
  if (!match) return undefined;
  const route = match[1].replaceAll(/#(\w+)/g, '{$1}');
  return `${match[2].toUpperCase()} /${route}`;
}

/** Shared handlers that check their response against the route they are given. */
const checkingHelpers = new Set([
  'catalogResponse',
  'changePersonal',
  'mixResponse',
  'playlistResponse',
  'radioStationResponse',
  'refreshPodcasts',
  'videoPlayback',
]);

/** Whether a type constrains a value: `value satisfies T` or `name: T`,
 * directly or inside another type such as `Promise<T>`. */
function constrainsValue(type: Deno.lint.TSTypeReference): boolean {
  let node: Deno.lint.Node = type;
  while (
    node.type === 'TSTypeReference' ||
    node.type === 'TSTypeParameterInstantiation'
  ) node = node.parent;
  return node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSTypeAnnotation';
}

/** Routes whose contract a handler's code is checked against. Reads the syntax
 * tree, so comments, strings and unrelated types never count. */
export function linkedRoutes(source: string): string[] {
  const routes = new Set<string>();
  function link(args: Deno.lint.TSTypeParameterInstantiation | undefined) {
    const route = args?.params[0];
    if (
      route?.type === 'TSLiteralType' && route.literal.type === 'Literal' &&
      typeof route.literal.value === 'string'
    ) routes.add(route.literal.value);
  }
  const plugin: Deno.lint.Plugin = {
    name: 'api-contract',
    rules: {
      links: {
        create: () => ({
          TSTypeReference(node) {
            if (
              node.typeName.type === 'Identifier' &&
              node.typeName.name === 'SentResponse' && constrainsValue(node)
            ) link(node.typeArguments);
          },
          CallExpression(node) {
            if (
              node.callee.type === 'Identifier' &&
              checkingHelpers.has(node.callee.name)
            ) link(node.typeArguments ?? undefined);
          },
        }),
      },
    },
  };
  Deno.lint.runPlugin(plugin, 'handler.ts', source);
  return [...routes];
}

/** The keys of the `ApiResponses` table, read from its source. */
export function contractRoutes(source: string): string[] {
  const table = source.split('export interface ApiResponses {')[1]
    ?.split('\n}')[0] ?? '';
  return [...table.matchAll(/^ {2}'([A-Z]+ \/[^']*)':/gm)]
    .map((match) => match[1]);
}

export function contractProblems({ handlers, contract, withoutJson }: {
  /** Handler source by its own route. */
  handlers: ReadonlyMap<string, string>;
  contract: readonly string[];
  /** Routes that never answer with JSON, and what they answer with. */
  withoutJson: Readonly<Record<string, string>>;
}): string[] {
  const problems: string[] = [];
  for (const [route, source] of handlers) {
    const links = linkedRoutes(source);
    for (const link of links) {
      if (link !== route) problems.push(`${route} is checked as ${link}`);
    }
    if (Object.hasOwn(withoutJson, route)) {
      if (links.length) {
        problems.push(`${route} is linked but listed as ${withoutJson[route]}`);
      }
    } else if (!links.includes(route)) {
      problems.push(`${route} is not linked to the contract`);
    } else if (!contract.includes(route)) {
      problems.push(`${route} is missing from the contract`);
    }
  }
  for (const route of contract) {
    if (!handlers.has(route)) problems.push(`${route} has no handler`);
  }
  for (const [route, kind] of Object.entries(withoutJson)) {
    if (!handlers.has(route)) {
      problems.push(`${route} is listed as ${kind} but has no handler`);
    }
  }
  return problems;
}
