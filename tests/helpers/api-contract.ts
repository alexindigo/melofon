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

/** `SentResponse<R>`, directly or as the result of a promise. */
function isSentResponse(type: Deno.lint.TypeNode | undefined): boolean {
  if (
    type?.type !== 'TSTypeReference' || type.typeName.type !== 'Identifier'
  ) return false;
  return type.typeName.name === 'SentResponse' ||
    (type.typeName.name === 'Promise' &&
      isSentResponse(type.typeArguments?.params[0]));
}

/** Whether a function's result is the handler's answer: the default export, or
 * the callback which it hands to `core`. */
function answers(node: Deno.lint.Node): boolean {
  const { parent } = node as Deno.lint.Node & { parent: Deno.lint.Node };
  return parent.type === 'ExportDefaultDeclaration' ||
    (parent.type === 'CallExpression' &&
      parent.callee.type === 'Identifier' && parent.callee.name === 'core' &&
      parent.parent.type === 'ReturnStatement');
}

/** Whether a function's declared return type constrains what it returns. */
function returnsSentResponse(node: Deno.lint.Node): boolean {
  const { returnType } = node as { returnType?: Deno.lint.TSTypeAnnotation };
  return isSentResponse(returnType?.typeAnnotation);
}

/** Returned directly as the JSON answer. Calls answer for themselves. */
const answerNodes = new Set([
  'Identifier',
  'ObjectExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
]);

/** JSON answers in a handler's code which no contract type constrains, such as
 * a second branch beside a checked one. */
export function uncheckedAnswers(source: string): string[] {
  const unchecked: string[] = [];
  const checkedNames = new Set<string>();
  // A name also declared without the type is not trusted anywhere.
  const uncheckedNames = new Set<string>();
  function check(answer: Deno.lint.Node | null | undefined, code: string) {
    if (
      !answer ||
      (answer.type === 'TSSatisfiesExpression' &&
        isSentResponse(answer.typeAnnotation)) ||
      (answer.type === 'Identifier' && checkedNames.has(answer.name) &&
        !uncheckedNames.has(answer.name))
    ) return;
    unchecked.push(code);
  }
  const plugin: Deno.lint.Plugin = {
    name: 'api-contract',
    rules: {
      answers: {
        create: (context) => ({
          VariableDeclarator(node) {
            if (node.id.type !== 'Identifier') return;
            (isSentResponse(node.id.typeAnnotation?.typeAnnotation)
              ? checkedNames
              : uncheckedNames).add(node.id.name);
          },
          CallExpression(node) {
            if (
              node.callee.type === 'MemberExpression' &&
              node.callee.object.type === 'Identifier' &&
              node.callee.object.name === 'Response' &&
              node.callee.property.type === 'Identifier' &&
              node.callee.property.name === 'json'
            ) check(node.arguments[0], context.sourceCode.getText(node));
          },
          ArrowFunctionExpression(node) {
            if (
              answerNodes.has(node.body.type) && answers(node) &&
              !returnsSentResponse(node)
            ) {
              check(node.body, context.sourceCode.getText(node.body));
            }
          },
          ReturnStatement(node) {
            if (!node.argument || !answerNodes.has(node.argument.type)) return;
            let owner: Deno.lint.Node = node.parent;
            while (
              !/Function(Declaration|Expression)$/.test(owner.type) &&
              owner.type !== 'Program'
            ) owner = (owner as { parent: Deno.lint.Node }).parent;
            if (
              owner.type !== 'Program' && answers(owner) &&
              !returnsSentResponse(owner)
            ) {
              check(node.argument, context.sourceCode.getText(node));
            }
          },
        }),
      },
    },
  };
  Deno.lint.runPlugin(plugin, 'handler.ts', source);
  return unchecked;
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
    if (uncheckedAnswers(source).length) {
      problems.push(`${route} has a JSON answer without a contract check`);
    }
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
