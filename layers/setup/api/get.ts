import { encodeBase64 } from '@std/encoding/base64';
import type { SetupContext, SetupRequest } from '../types.ts';

const style = `
  :root {
    color-scheme: light;
    --bg-canvas: #ffffff;
    --bg-bar: #f8fbff;
    --fg-primary: #0f223d;
    --fg-secondary: #475a73;
    --accent: #166ee0;
    --accent-strong: #0f223d;
    --border-subtle: #dce6f2;
    --danger: #b82323;
    --space-small: 0.5rem;
    --space-medium: 1rem;
    --space-large: 2rem;
    font: 1rem/1.5 system-ui, sans-serif;
  }
  body {
    margin: 0;
    background: var(--bg-bar);
    color: var(--fg-primary);
  }
  main {
    box-sizing: border-box;
    max-inline-size: 30rem;
    margin: var(--space-large) auto;
    padding: var(--space-large);
    background: var(--bg-canvas);
    border: 1px solid var(--border-subtle);
    border-radius: 0.75rem;
    display: grid;
    gap: var(--space-medium);
  }
  h1, p, fieldset { margin: 0; }
  header p { color: var(--fg-secondary); }
  fieldset {
    display: grid;
    gap: var(--space-medium);
    min-inline-size: 0;
    padding: 0;
    border: 0;
  }
  label { display: grid; gap: var(--space-small); white-space: nowrap; }
  input, button {
    min-inline-size: 0;
    padding: var(--space-small) var(--space-medium);
    font: inherit;
    border-radius: 0.375rem;
  }
  input { border: 1px solid var(--fg-secondary); }
  button {
    justify-self: start;
    border: 1px solid var(--accent-strong);
    background: var(--accent-strong);
    color: var(--bg-canvas);
  }
  button:disabled { opacity: 0.65; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .error { color: var(--danger); }
`;

const script = `
  const form = document.querySelector('form');
  const fields = form.querySelector('fieldset');
  const status = document.getElementById('setup-status');
  // The setup mount also tolerates a trailing slash.
  const base = new URL(location.pathname.endsWith('/') ? '../' : './', location.href);
  const setup = new URL('./setup', base);
  const me = new URL('./api/v1/me', base);

  function report(message, error = false) {
    status.classList.toggle('error', error);
    status.textContent = message;
  }

  async function waitForRestart() {
    const signal = AbortSignal.timeout(30000);
    const options = { cache: 'no-store', headers: { Accept: 'application/json' }, signal };
    while (!signal.aborted) {
      try {
        const [setupStatus, meStatus] = await Promise.all([probe(setup), probe(me)]);
        if (setupStatus === 404 && meStatus === 401) {
          location.replace(base.href);
          return;
        }
      } catch {
        // A restart may briefly close the connection or take the proxy offline.
      }
      if (!signal.aborted) await new Promise(function pause(resolve) { setTimeout(resolve, 500); });
    }
    report('Melofon has not restarted. Start it again manually, then open Melofon.');

    async function probe(url) {
      const response = await fetch(url, options);
      await response.body?.cancel();
      return response.status;
    }
  }

  async function submitSetup(event) {
    event.preventDefault();
    if (fields.disabled) return;
    const values = new FormData(form);
    if (values.get('password') !== values.get('confirm')) {
      report('The passwords do not match.', true);
      form.elements.confirm.focus();
      return;
    }
    const body = {
      code: values.get('code'),
      username: values.get('username'),
      password: values.get('password'),
    };
    const displayName = values.get('displayName');
    if (displayName) body.displayName = displayName;
    fields.disabled = true;
    report('Creating the administrator account...');
    try {
      const response = await fetch(setup, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.status === 201) {
        await response.arrayBuffer();
        form.reset();
        report('Account created. Waiting for Melofon to restart...');
        await waitForRestart();
        return;
      }
      if (response.status === 400) {
        const error = await response.json();
        report(error.message || 'Check the account details and try again.', true);
      } else if (response.status === 401) {
        report('The setup code was rejected. Check the current code in the server log.', true);
      } else if (response.status === 429) {
        const seconds = Number(response.headers.get('Retry-After'));
        report(seconds > 0
          ? 'Too many attempts. Try again in ' + seconds + ' seconds.'
          : 'Too many attempts. Wait before trying again.', true);
      } else if (response.status === 403) {
        report('Origin not allowed. Check the server base URL and proxy Host header.', true);
      } else {
        report('Setup failed. Check the server log before trying again.', true);
      }
    } catch {
      report('Could not confirm setup. Check the server before trying again.', true);
    }
    fields.disabled = false;
  }

  form.addEventListener('submit', submitSetup);
  fields.disabled = false;
`;

async function cspHash(source: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(source),
  );
  return `'sha256-${encodeBase64(new Uint8Array(bytes))}'`;
}

function setupPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Melofon setup</title>
  <style>${style}</style>
</head>
<body>
  <main>
    <header>
      <h1>Melofon setup</h1>
      <p>Use the one-time code from the server log to create the first administrator account.</p>
    </header>
    <noscript>Enable JavaScript to complete setup in this browser.</noscript>
    <form method="post">
      <fieldset disabled aria-label="Administrator account">
        <label>Setup code <input name="code" required autocomplete="off" autocapitalize="characters" spellcheck="false"></label>
        <label>Username <input name="username" required autocomplete="username" autocapitalize="none" spellcheck="false"></label>
        <label>Display name (optional) <input name="displayName" autocomplete="name"></label>
        <label>Password <input name="password" type="password" required autocomplete="new-password"></label>
        <label>Confirm password <input name="confirm" type="password" required autocomplete="new-password"></label>
        <button type="submit">Create administrator</button>
      </fieldset>
    </form>
    <p id="setup-status" role="status"></p>
  </main>
  <script>${script}</script>
</body>
</html>`;
}

export default async function getSetup(
  request: SetupRequest,
  context: SetupContext,
) {
  const headers = { vary: 'Accept', 'cache-control': 'no-store' };
  if (!context.app.setup.acceptsHtml(request)) {
    return Response.json({ setupRequired: true }, { headers });
  }
  const [scriptHash, styleHash] = await Promise.all([
    cspHash(script),
    cspHash(style),
  ]);
  return new Response(setupPage(), {
    headers: {
      ...headers,
      'content-type': 'text/html; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy':
        `default-src 'none'; script-src ${scriptHash}; style-src ${styleHash}; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}
