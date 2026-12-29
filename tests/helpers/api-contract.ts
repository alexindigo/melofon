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

function parentOf(node: Deno.lint.Node): Deno.lint.Node {
  return (node as Deno.lint.Node & { parent: Deno.lint.Node }).parent;
}

function scopeKey(node: Deno.lint.Node): string {
  // Lint nodes are views: retrieving a parent need not return the same object.
  return `${node.type}:${node.range[0]}:${node.range[1]}`;
}

/** A var belongs to the function; other bindings belong to their block. */
function bindingScope(
  node: Deno.lint.Node,
  functionOnly = false,
): Deno.lint.Node {
  let owner = parentOf(node);
  while (
    owner.type !== 'Program' &&
    owner.type !== 'StaticBlock' &&
    owner.type !== 'TSModuleBlock' &&
    !/Function(Declaration|Expression)$/.test(owner.type) &&
    (functionOnly ||
      ![
        'BlockStatement',
        'SwitchStatement',
        'ForStatement',
        'ForInStatement',
        'ForOfStatement',
        'CatchClause',
      ].includes(owner.type))
  ) owner = parentOf(owner);
  return owner;
}

/** Destructured and defaulted parameters can shadow a checked outer name too. */
function bindingNames(node: Deno.lint.Node): string[] {
  switch (node.type) {
    case 'Identifier':
      return [node.name];
    case 'RestElement':
      return bindingNames(node.argument);
    case 'AssignmentPattern':
      return bindingNames(node.left);
    case 'ObjectPattern':
      return node.properties.flatMap((property) =>
        bindingNames(
          property.type === 'RestElement' ? property : property.value,
        )
      );
    case 'ArrayPattern':
      return node.elements.flatMap((element) =>
        element ? bindingNames(element) : []
      );
    default:
      return [];
  }
}

/** JSON answers in a handler's code which no contract type constrains, such as
 * a second branch beside a checked one. */
export function uncheckedAnswers(source: string): string[] {
  const unchecked: string[] = [];
  type Binding = { checked: boolean; bodyOnly: boolean };
  const bindings = new Map<string, Map<string, Binding[]>>();
  const pending: { answer: Deno.lint.Node; code: string }[] = [];
  function bind(
    scope: Deno.lint.Node,
    node: Deno.lint.Node,
    checked = false,
    bodyOnly = false,
  ) {
    const key = scopeKey(scope);
    const names = bindings.get(key) ?? new Map<string, Binding[]>();
    for (const name of bindingNames(node)) {
      names.set(name, [...(names.get(name) ?? []), { checked, bodyOnly }]);
    }
    bindings.set(key, names);
  }
  function parameters(
    node:
      | Deno.lint.FunctionDeclaration
      | Deno.lint.FunctionExpression
      | Deno.lint.ArrowFunctionExpression,
  ) {
    for (const parameter of node.params) {
      let binding = parameter.type === 'TSParameterProperty'
        ? parameter.parameter
        : parameter;
      if (binding.type === 'AssignmentPattern') binding = binding.left;
      bind(
        node,
        binding,
        binding.type === 'Identifier' &&
          isSentResponse(binding.typeAnnotation?.typeAnnotation),
      );
    }
  }
  function checkedBinding(answer: Deno.lint.Identifier) {
    let owner: Deno.lint.Node = answer;
    let child: Deno.lint.Node = owner;
    while (true) {
      const inParameters = (owner.type === 'FunctionDeclaration' ||
        owner.type === 'FunctionExpression' ||
        owner.type === 'ArrowFunctionExpression') &&
        owner.body && scopeKey(child) !== scopeKey(owner.body);
      const inDiscriminant = owner.type === 'SwitchStatement' &&
        scopeKey(child) === scopeKey(owner.discriminant);
      const visible = inDiscriminant ? undefined : bindings.get(scopeKey(owner))
        ?.get(answer.name)?.filter(({ bodyOnly }) =>
          !inParameters || !bodyOnly
        );
      if (visible?.length) return visible.some(({ checked }) => checked);
      if (owner.type === 'Program') return false;
      child = owner;
      owner = parentOf(owner);
    }
  }
  function check(answer: Deno.lint.Node | null | undefined, code: string) {
    if (
      !answer ||
      (answer.type === 'TSSatisfiesExpression' &&
        isSentResponse(answer.typeAnnotation))
    ) return;
    pending.push({ answer, code });
  }
  const plugin: Deno.lint.Plugin = {
    name: 'api-contract',
    rules: {
      answers: {
        create: (context) => ({
          VariableDeclarator(node) {
            const bodyOnly = node.parent.type === 'VariableDeclaration' &&
              node.parent.kind === 'var';
            bind(
              bindingScope(node, bodyOnly),
              node.id,
              node.id.type === 'Identifier' &&
                isSentResponse(node.id.typeAnnotation?.typeAnnotation),
              bodyOnly,
            );
          },
          FunctionDeclaration(node) {
            parameters(node);
            if (node.id) bind(bindingScope(node), node.id);
          },
          FunctionExpression(node) {
            parameters(node);
            if (node.id) bind(node, node.id);
          },
          CatchClause(node) {
            if (node.param) bind(node, node.param);
          },
          ClassDeclaration(node) {
            if (node.id) bind(bindingScope(node), node.id);
          },
          ClassExpression(node) {
            if (node.id) bind(node, node.id);
          },
          TSEnumDeclaration(node) {
            bind(bindingScope(node), node.id);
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
            parameters(node);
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
  // Resolve only after every declaration is known, including module bindings
  // declared after a handler which will execute after module initialization.
  for (const { answer, code } of pending) {
    if (answer.type !== 'Identifier' || !checkedBinding(answer)) {
      unchecked.push(code);
    }
  }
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
