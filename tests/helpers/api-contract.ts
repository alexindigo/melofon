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

/** Routes a handler names as a type argument, which the type check verifies. */
export function linkedRoutes(source: string): string[] {
  const link = new RegExp(`<\\s*'((?:${methods}) /[^']*)',?\\s*>`, 'gi');
  return [...new Set([...source.matchAll(link)].map((match) => match[1]))];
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
