import { assertAlmostEquals, assertEquals, assertThrows } from '@std/assert';
import {
  AA_CONTROL,
  AA_TEXT,
  composite,
  contrastRatio,
  parseColor,
  relativeLuminance,
  verifyContrast,
} from '../web/src/client/contrast.ts';

Deno.test('Web contrast: WCAG sRGB linearization, compositing and ratios', () => {
  assertAlmostEquals(relativeLuminance([255, 0, 0]), 0.2126);
  assertAlmostEquals(relativeLuminance([10, 10, 10]), 10 / 255 / 12.92);
  assertEquals(contrastRatio([0, 0, 0], [255, 255, 255]), 21);
  assertEquals(contrastRatio([42, 42, 42], [42, 42, 42]), 1);
  assertEquals(parseColor('#cbe6f9'), [203, 230, 249, 1]);
  assertEquals(composite(parseColor('rgba(100, 20, 30, 0.5)'), [0, 0, 0]), [
    50,
    10,
    15,
  ]);
  assertThrows(() => parseColor('rgba(256, 0, 0, 1)'));
  const pair = { foreground: 'ink', background: ['paper'], minimum: AA_TEXT };
  assertEquals(
    verifyContrast({ ink: '#777777', paper: '#ffffff' }, [pair]).length,
    1,
  );
  assertThrows(() => verifyContrast({ ink: '#000000' }, [pair]));
});

// Test the shipping token declarations, not a parallel copy of the palette.
Deno.test('Web contrast: all light and glass text pairs and active controls meet AA', async () => {
  const css = await Deno.readTextFile(
    new URL('../web/src/ui/styles/tokens.css', import.meta.url),
  );
  const tokens = Object.fromEntries([...css.matchAll(/--([\w-]+):\s*([^;]+);/g)]
    .map((match) => [match[1], match[2]]));
  assertEquals(
    verifyContrast({ ...tokens, 'darkest-underlay': '#000000' }, [
      ...[
        'bg-canvas',
        'bg-sidebar',
        'bg-bar',
        'bg-row-alt',
        'bg-row-active',
        'bg-surface-hover',
        'bg-surface',
      ]
        .flatMap((bg) =>
          ['fg-primary', 'fg-secondary'].map((foreground) => ({
            foreground,
            background: [bg],
            minimum: AA_TEXT,
          }))
        ),
      ...[
        ['glass-expanded-bg'],
        ['glass-expanded-bg', 'glass-card-highlight'],
        ['darkest-underlay', 'glass-compact-bg'],
        ['darkest-underlay', 'glass-compact-bg', 'glass-card-highlight'],
      ].flatMap((background) =>
        ['fg-primary', 'fg-glass-secondary'].map((foreground) => ({
          foreground,
          background,
          minimum: AA_TEXT,
        }))
      ),
      { foreground: 'fg-applied', background: ['bg-canvas'], minimum: AA_TEXT },
      {
        foreground: 'fg-placeholder',
        background: ['bg-canvas'],
        minimum: AA_TEXT,
      },
      {
        foreground: 'bg-canvas',
        background: ['accent-strong'],
        minimum: AA_TEXT,
      },
      { foreground: 'danger', background: ['bg-canvas'], minimum: AA_TEXT },
      { foreground: 'danger', background: ['bg-surface'], minimum: AA_TEXT },
      { foreground: 'accent', background: ['bg-bar'], minimum: AA_CONTROL },
      {
        foreground: 'accent',
        background: ['bg-row-active'],
        minimum: AA_CONTROL,
      },
    ]),
    [],
  );
});
