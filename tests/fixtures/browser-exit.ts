// Run by a test, with a Chromium on PATH which does not exit when it is closed.
import { chromium } from '../helpers/browser.ts';

// `deno run` has no tests. The household session uses the helper like this.
if (Deno.args.includes('without-tests')) await (await chromium()).close();

Deno.test('fails, and its browser does not exit', async () => {
  const browser = await chromium();
  try {
    throw new Error('Injected failure of the test');
  } finally {
    await browser.close();
  }
});

Deno.test('passes, but its browser does not exit', async () => {
  await (await chromium()).close();
});

Deno.test('has no browser', () => {});
