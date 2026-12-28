import { assert, assertEquals } from '@std/assert';

const root = new URL('../', import.meta.url);
const tokensPath = 'web/src/ui/styles/tokens.css';

/**
 * Colors that can't be a token, by file. The setup page is served before the
 * WebUI exists for this server, so it carries copies of the light tokens.
 */
const exceptions: Record<string, string[]> = {
  'layers/setup/api/get.ts': [
    '#ffffff',
    '#f8fbff',
    '#0f223d',
    '#475a73',
    '#166ee0',
    '#0f223d',
    '#dce6f2',
    '#b82323',
  ],
};

const named =
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond
blue blueviolet brown burlywood cadetblue chartreuse chocolate coral
cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray
darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid
darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey
darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue
firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod
gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki
lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon
lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue
lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue
mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen
mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod
palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum
powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon
sandybrown seagreen seashell sienna silver skyblue slateblue slategray
slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet
wheat white whitesmoke yellow yellowgreen`.split(/\s+/).join('|');
const literal =
  /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([^)]*\)|\bcolor\(\s*(?:from|srgb|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz)[^)]*\)/
    .source;
// A color name only counts as the value of a property or attribute that takes
// a color: words such as "red" or "tan" are ordinary text elsewhere.
const painted =
  /(?:^|[\s;{,'"])(?:--[\w-]+|(?:[\w-]*-)?color|[\w]*Color|background(?:-image)?|border(?:-[\w-]+)?|outline|fill|stroke|box-shadow|text-shadow|text-decoration|column-rule)['"]?\s*[:=]\s*([^;}\n]*)/
    .source;

function rawColors(source: string): string[] {
  const code = source
    .replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const found = [...code.matchAll(new RegExp(literal, 'gi'))]
    .map((match) => match[0]);
  for (const [, value] of code.matchAll(new RegExp(painted, 'g'))) {
    // Token names such as var(--red) are references, not colors.
    const words = value.replace(/--[\w-]+/g, '');
    for (
      const match of words.matchAll(
        new RegExp(`(?<![\\w-])(?:${named})(?![\\w-])`, 'gi'),
      )
    ) found.push(match[0]);
  }
  return found;
}

async function sources(directory: string): Promise<string[]> {
  const paths: string[] = [];
  for await (const entry of Deno.readDir(new URL(directory, root))) {
    const path = `${directory}${entry.name}`;
    if (entry.isDirectory) paths.push(...await sources(`${path}/`));
    else if (/\.(css|tsx?|html)$/.test(entry.name)) paths.push(path);
  }
  return paths;
}

Deno.test('Web colors: raw values are found in styles and components', () => {
  for (
    const [source, expected] of [
      ['a { color: #FFF; background: #0f223d80 }', ['#FFF', '#0f223d80']],
      ['a { box-shadow: 0 1px rgb(15 34 61 / 16%); }', ['rgb(15 34 61 / 16%)']],
      ['a { border: 1px solid red; }', ['red']],
      ['a { --local: white; }', ['white']],
      [`<path fill='black' />`, ['black']],
      [`<i style={{ 'background-color': 'tan' }} />`, ['tan']],
      [`{ stopColor: 'hsl(1, 2%, 3%)' }`, ['hsl(1, 2%, 3%)']],
      ['a { color: color(display-p3 1 0 0) }', ['color(display-p3 1 0 0)']],
      // References, keywords, routes, prose and comments are not colors.
      ['a { color: var(--red); fill: currentColor; stroke: none }', []],
      ['a { white-space: nowrap; background: transparent }', []],
      [`<a href='#/settings'>The red one</a> /* #fff */`, []],
      [`<path fill='url(#stage-face)' />`, []],
      ['const shade = color(pair.foreground);', []],
    ] as const
  ) assertEquals(rawColors(source), [...expected], source);
});

Deno.test('Web colors: named colors in decoration and column shorthands are found', () => {
  assertEquals(
    rawColors(
      'a { text-decoration: underline red; column-rule: 1px solid blue; }',
    ),
    ['red', 'blue'],
  );
  assertEquals(
    rawColors(
      'a { text-decoration: underline var(--red); column-rule: 1px solid var(--blue); }',
    ),
    [],
  );
});

Deno.test('Web colors: only tokens.css and listed exceptions hold raw colors', async () => {
  const paths = [
    'web/index.html',
    ...await sources('web/src/'),
    ...Object.keys(exceptions),
  ];
  assert(paths.includes(tokensPath));
  const found: Record<string, string[]> = {};
  for (const path of paths) {
    if (path === tokensPath) continue;
    const colors = rawColors(await Deno.readTextFile(new URL(path, root)));
    if (colors.length) found[path] = colors;
  }
  assertEquals(found, exceptions, 'Use a token from tokens.css');
});

Deno.test('Web colors: the setup page repeats the light tokens exactly', async () => {
  function tokens(source: string): Map<string, string> {
    return new Map(
      [...source.matchAll(/(--[\w-]+):\s*(#[\da-f]{6});/g)]
        .map(([, name, value]) => [name, value]),
    );
  }
  const light = tokens(await Deno.readTextFile(new URL(tokensPath, root)));
  const setup = tokens(
    await Deno.readTextFile(new URL('layers/setup/api/get.ts', root)),
  );
  assertEquals(setup.size, 8);
  for (const [name, value] of setup) assertEquals(value, light.get(name), name);
});
