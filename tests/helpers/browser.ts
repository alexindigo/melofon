import { assert } from '@std/assert';
import { waitForBrowser } from './browser-wait.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const browserWaitMs = 20_000;
const clickBinding = '__melofonBrowserClickDelivered';
const fixtureCommands = new Map<string, Set<Promise<Deno.CommandStatus>>>();

function trackBrowserCommand(root: string, exit: Promise<Deno.CommandStatus>) {
  const commands = fixtureCommands.get(root) ?? new Set();
  fixtureCommands.set(root, commands);
  commands.add(exit);
  void exit.then(() => {
    commands.delete(exit);
    if (!commands.size) fixtureCommands.delete(root);
  }, () => {
    // A failed status read is not proof that the child released the fixture.
  });
}

export async function browserCommand(
  command: string,
  args: string[],
  { root, timeoutMs = browserWaitMs }: { root?: string; timeoutMs?: number } =
    {},
) {
  const child = new Deno.Command(command, {
    args,
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
  if (root) trackBrowserCommand(root, child.status);
  const output = child.output();
  let exited = false;
  void child.status.then(() => {
    exited = true;
  }, () => {});
  const description = `${command} ${args.join(' ')}`;
  try {
    return await waitForBrowser(description, output, timeoutMs);
  } catch (error) {
    if (!exited) child.kill('SIGTERM');
    try {
      await waitForBrowser(
        `${description} to exit after SIGTERM`,
        child.status,
        1_000,
      );
    } catch {
      if (!exited) child.kill('SIGKILL');
      await waitForBrowser(
        `${description} to exit after SIGKILL`,
        child.status,
        5_000,
      );
    }
    throw error;
  }
}

// CDP mouse commands only take coordinates. At capture time the native event
// has a target, and the renderer can check both its identity and the current
// hit in the same turn before the application receives it.
const prepareClick = `function prepareClick(find) {
  window.__melofonBrowserFinishClick?.();
  function resolve() {
    const el = find();
    return el?.isConnected && !el.matches(':disabled') &&
        getComputedStyle(el).visibility === 'visible'
      ? el
      : null;
  }
  const target = resolve();
  if (!target) return null;
  target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  const box = target.getBoundingClientRect();
  const x = Math.floor((box.left + box.right) / 2);
  const y = Math.floor((box.top + box.bottom) / 2);
  if (!box.width || !box.height || !target.contains(document.elementFromPoint(x, y))) return null;

  const listeners = new AbortController();
  let result = 'no pointer event';
  let pressed = false;
  let failure;
  function finish() {
    listeners.abort();
    delete window.__melofonBrowserFinishClick;
    return failure ?? result;
  }
  window.__melofonBrowserFinishClick = finish;
  function guard(event) {
    if (!event.isTrusted || event.button !== 0) return;
    if (!failure) {
      const hitsTarget = resolve() === target && target.contains(event.target) &&
        target.contains(document.elementFromPoint(event.clientX, event.clientY));
      if (event.type === 'pointerdown' && hitsTarget) pressed = true;
      if (!pressed || !hitsTarget) {
        failure = pressed ? 'target changed during ' + event.type : 'missed before press';
      }
    }
    if (failure) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (event.type === 'click') {
      finish();
      window.${clickBinding}('clicked');
    } else {
      result = event.type + ' reached target without a click';
    }
  }
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    window.addEventListener(type, guard, { capture: true, signal: listeners.signal });
  }
  return { x, y };
}`;

export interface BrowserIngress {
  stop(): Promise<void>;
  waitForExit(): Promise<void>;
}

/** Run each teardown step, keeping data that a fixture process may still use. */
export async function cleanupBrowserFixture(
  root: string,
  ingress: BrowserIngress | undefined,
  ...release: (() => unknown)[]
): Promise<void> {
  const failures: unknown[] = [];
  async function attempt(
    description: string,
    step: () => unknown,
  ): Promise<boolean> {
    try {
      await waitForBrowser(description, Promise.resolve(step()), 60_000);
      return true;
    } catch (error) {
      failures.push(error);
      return false;
    }
  }
  for (const [index, step] of release.entries()) {
    await attempt(step.name || `fixture cleanup step ${index + 1}`, step);
  }
  await attempt('nginx stop', () => ingress?.stop());
  const ingressExited = await attempt(
    'nginx exit',
    () => ingress?.waitForExit(),
  );
  const commands = fixtureCommands.get(root);
  const commandsExited = !commands || await attempt(
    `fixture commands using ${root} to exit`,
    () => Promise.all(commands),
  );
  // A timeout only stops our wait. The operation may still own fixture data.
  const pendingRelease = failures.some((error) =>
    error instanceof DOMException && error.name === 'TimeoutError'
  );
  if (ingressExited && commandsExited && !pendingRelease) {
    await attempt(
      `removal of ${root}`,
      () => Deno.remove(root, { recursive: true }),
    );
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) {
    throw new AggregateError(failures, 'Browser fixture cleanup failed');
  }
}

// Tests close their browser in `finally`, where an error replaces the one which
// ended the test. Report a slow exit after the test: its own error comes first.
let slowExits: unknown[] | undefined;
Deno.test.beforeEach(function collectSlowExits() {
  slowExits = [];
});
Deno.test.afterEach(function reportSlowExit() {
  const [error] = slowExits ?? [];
  slowExits = undefined;
  if (error) throw error;
});

/** Skip only an absent browser, not a broken installed browser. */
export async function browserTestsIgnored() {
  try {
    const output = await browserCommand('chromium', ['--version']);
    assert(output.success, 'Installed Chromium failed its version check');
    return false;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    assert(
      Deno.env.get('MELOFON_BROWSER_TESTS') !== '1',
      'MELOFON_BROWSER_TESTS=1 requires chromium on PATH',
    );
    console.log(
      'SKIP browser tests: chromium is not installed (MELOFON_BROWSER_TESTS=1 requires it)',
    );
    return true;
  }
}

/**
 * Whether a failed /proc read means the process is gone. The kernel reports
 * ESRCH, which Deno does not map to NotFound, if it exits after the file opens.
 */
export function isProcessGone(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    error instanceof Error && error.message.includes('(os error 3)');
}

async function processStart(pid: number): Promise<string | undefined> {
  try {
    const stat = await Deno.readTextFile(`/proc/${pid}/stat`);
    // The parenthesized command name may contain spaces. Fields after it
    // start at field 3 (state); field 22 records the process start time.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    assert(fields[19], `Cannot identify nginx PID ${pid}`);
    return fields[0] === 'Z' || fields[0] === 'X' ? undefined : fields[19];
  } catch (error) {
    if (!isProcessGone(error)) throw error;
  }
}

async function ingressPid(path: string): Promise<number | undefined> {
  try {
    const text = (await Deno.readTextFile(path)).trim();
    if (!text) return undefined;
    const pid = Number(text);
    assert(Number.isSafeInteger(pid) && pid > 1, 'Invalid nginx PID');
    return pid;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

async function waitForIngress(
  condition: () => Promise<boolean>,
  message: string,
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!await condition()) {
    assert(Date.now() < deadline, message);
    await sleep(20);
  }
}

// Create the cleanup handle before starting public HTTP ingress.
export function browserIngress(
  origin: string,
  root: string,
  locations = '',
) {
  const config = `${root}/nginx.conf`;
  const pidFile = `${root}/nginx.pid`;
  const contents = `
pid ${pidFile};
error_log ${root}/nginx-error.log;
user tester;
worker_processes 1;
events { worker_connections 128; }
http {
  map $http_cookie $cookie_seen { "" 0; default 1; }
  log_format proof '$request_method $request_uri $status cookie=$cookie_seen';
  access_log ${root}/requests.log proof;
  client_body_temp_path ${root}/body;
  proxy_temp_path ${root}/proxy;
  server {
    listen 80;
    server_name melofon.home;
    ${locations}
    location / {
      proxy_pass ${origin};
      proxy_set_header Host $http_host;
      proxy_http_version 1.1;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection "upgrade";
      proxy_buffering off;
    }
  }
}
`;
  const args = ['-n', 'nginx', '-p', root, '-c', config];
  let attempted = false;
  let startupError: unknown;
  let owned: { pid: number; started: string } | undefined;
  const isRunning = async ({ pid, started }: NonNullable<typeof owned>) =>
    await processStart(pid) === started;
  return {
    async start() {
      assert(!attempted, 'nginx startup already attempted');
      await Deno.writeTextFile(config, contents);
      attempted = true;
      try {
        const start = await browserCommand('sudo', args, { root });
        assert(start.success, new TextDecoder().decode(start.stderr));
        let pid: number | undefined;
        await waitForIngress(
          async () => !!(pid = await ingressPid(pidFile)),
          'nginx wrote its PID',
        );
        assert(pid);
        const started = await processStart(pid);
        assert(started, 'owned nginx started');
        owned = { pid, started };
      } catch (error) {
        startupError = error;
        throw error;
      }
    },
    async stop() {
      // Without the original identity it is unsafe to send a signal, even if
      // the PID file exists. waitForExit will retain the fixture for inspection.
      if (!owned) return;
      // The control command reads the PID file itself. Never use it when its
      // target is no longer the process this fixture started.
      assert(
        await ingressPid(pidFile) === owned.pid && await isRunning(owned),
        'No owned nginx to stop at the recorded PID',
      );
      // Don't drain outstanding media or WebSocket traffic after assertions.
      const stop = await browserCommand('sudo', [...args, '-s', 'stop'], {
        root,
      });
      assert(stop.success, new TextDecoder().decode(stop.stderr));
    },
    async waitForExit() {
      if (!attempted) return;
      const process = owned;
      if (!process) {
        throw new Error(`Cannot verify nginx exit; keeping ${root}`, {
          cause: startupError,
        });
      }
      await waitForIngress(
        async () => !await isRunning(process),
        `Owned nginx PID ${process.pid} is still running; keeping ${root}`,
      );
    },
  } satisfies BrowserIngress & { start(): Promise<void> };
}

/** Raw CDP, like the existing Kosmozoo driver; no browser package dependency. */
export async function chromium() {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-chromium-' });
  const process = new Deno.Command('chromium', {
    args: [
      '--headless',
      '--no-sandbox',
      '--disable-gpu',
      '--mute-audio',
      '--no-first-run',
      '--no-proxy-server',
      '--disable-background-networking',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=800,600',
      '--remote-debugging-port=0',
      `--user-data-dir=${dir}/profile`,
      `--disk-cache-dir=${dir}/cache`,
      'about:blank',
    ],
    stdout: 'null',
    stderr: 'null',
  }).spawn();
  let ws: WebSocket | undefined;
  const pending = new Map<number, {
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
  }>();
  let id = 0;
  const targetEvents = new Map<
    string | undefined,
    (message: {
      method: string;
      params: Record<string, unknown>;
    }) => void
  >();
  async function send<T>(
    method: string,
    params = {},
    sessionId?: string,
    signal?: AbortSignal,
    description = method,
    ms = browserWaitMs,
  ): Promise<T> {
    signal?.throwIfAborted();
    assert(ws?.readyState === WebSocket.OPEN, 'CDP is connected');
    const requestId = ++id;
    const result = new Promise<unknown>((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
    });
    function abort() {
      pending.get(requestId)?.reject(signal!.reason);
    }
    signal?.addEventListener('abort', abort, { once: true });
    try {
      ws!.send(JSON.stringify({ id: requestId, method, params, sessionId }));
      return await waitForBrowser(`CDP ${description}`, result, ms) as T;
    } finally {
      pending.delete(requestId);
      signal?.removeEventListener('abort', abort);
    }
  }
  function tab(sessionId?: string) {
    const exceptions: unknown[] = [];
    const unexpectedDialog = new AbortController();
    let clickDelivered: (() => void) | undefined;
    targetEvents.set(sessionId, ({ method, params }) => {
      if (method === 'Runtime.exceptionThrown') exceptions.push(params);
      if (method === 'Runtime.bindingCalled' && params.name === clickBinding) {
        clickDelivered?.();
      }
      if (method === 'Page.javascriptDialogOpening') {
        const error = new Error(
          `Unexpected ${params.type} dialog: ${params.message} (${params.url})`,
        );
        // Reject this tab's pending commands on notification, before waiting
        // for any command ACK. Dismiss for teardown without accepting the prompt.
        unexpectedDialog.abort(error);
        void send(
          'Page.handleJavaScriptDialog',
          { accept: false },
          sessionId,
        )
          .catch((cause) => {
            error.cause = cause;
          });
      }
    });
    async function dispatch<T>(
      method: string,
      params = {},
      description = method,
    ) {
      const result = await send<T>(
        method,
        params,
        sessionId,
        unexpectedDialog.signal,
        description,
      );
      unexpectedDialog.signal.throwIfAborted();
      return result;
    }
    async function evaluate<T>(expression: string): Promise<T> {
      const result = await dispatch<{
        result: { value: T };
        exceptionDetails?: unknown;
      }>(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        `Runtime.evaluate: ${expression}`,
      );
      assert(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    }
    async function poll<T>(
      expression: string,
      ms = browserWaitMs,
      description = expression,
    ): Promise<T> {
      const deadline = Date.now() + ms;
      while (true) {
        const value = await evaluate<T>(expression);
        if (value) return value;
        assert(
          Date.now() < deadline,
          `Browser timeout waiting for ${description}`,
        );
        await sleep(50);
      }
    }
    async function clickElement(find: string, description: string) {
      assert(!clickDelivered, 'Only one click can be active on a page');
      const deadline = Date.now() + browserWaitMs;
      let clicked = false;
      clickDelivered = () => {
        clicked = true;
      };
      try {
        do {
          const at = await evaluate<{ x: number; y: number } | null>(
            `(${prepareClick})(() => (${find}))`,
          );
          if (at) {
            for (const type of ['mousePressed', 'mouseReleased']) {
              await dispatch('Input.dispatchMouseEvent', {
                ...at,
                type,
                button: 'left',
                clickCount: 1,
              });
            }
            if (clicked) return;
            // The binding can arrive before or after the browser's input ACK.
            // Use a renderer round trip before deciding what it delivered.
            const result = await evaluate(
              'window.__melofonBrowserFinishClick?.()',
            );
            if (clicked) return;
            assert(
              result === 'missed before press',
              `Browser click failed: ${description}: ${result}`,
            );
            // The renderer blocked the entire gesture before it got to the
            // app. Re-resolve readiness; never replay a delivered press.
          }
          await sleep(50);
        } while (Date.now() < deadline);
        throw new Error(
          `Browser timeout: no actionable click target for ${description}`,
        );
      } finally {
        clickDelivered = undefined;
      }
    }
    function click(selector: string, text?: string) {
      const query = JSON.stringify(selector);
      if (text === undefined) {
        return clickElement(`document.querySelector(${query})`, selector);
      }
      return clickElement(
        `[...document.querySelectorAll(${query})].find(el => el.textContent.trim() === ${
          JSON.stringify(text)
        } && !el.matches(':disabled') && el.getClientRects().length &&
          getComputedStyle(el).visibility === 'visible')`,
        `${selector} with text ${JSON.stringify(text)}`,
      );
    }
    return { send: dispatch, evaluate, poll, click, clickElement, exceptions };
  }
  async function enablePage(page: ReturnType<typeof tab>) {
    await page.send('Runtime.enable');
    await page.send('Runtime.addBinding', { name: clickBinding });
    await page.send('Page.enable');
    return page;
  }
  async function openTab() {
    const { targetId } = await send<{ targetId: string }>(
      'Target.createTarget',
      { url: 'about:blank' },
    );
    const { sessionId } = await send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
    );
    return await enablePage(tab(sessionId));
  }
  async function close() {
    let exitError: unknown;
    try {
      if (ws?.readyState === WebSocket.OPEN) {
        // Chromium can close the socket before acknowledging the command.
        await send(
          'Browser.close',
          {},
          undefined,
          undefined,
          'Browser.close',
          5_000,
        )
          .catch(() => {});
      } else {
        process.kill('SIGTERM');
      }
      try {
        await waitForBrowser('Chromium to exit', process.status, 5_000);
      } catch (error) {
        exitError = error;
        process.kill('SIGKILL');
        await waitForBrowser(
          'Chromium to exit after SIGKILL',
          process.status,
          5_000,
        );
      }
      await Deno.remove(dir, { recursive: true });
    } finally {
      if (ws && ws.readyState < WebSocket.CLOSING) ws.close();
    }
    if (!exitError) return;
    // The household session has no test which could report it later.
    if (!slowExits) throw exitError;
    slowExits.push(exitError);
  }
  try {
    const deadline = Date.now() + 15000;
    let port = '';
    while (!port) {
      try {
        port = (await Deno.readTextFile(`${dir}/profile/DevToolsActivePort`))
          .split('\n')[0];
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      assert(Date.now() < deadline, 'Chromium debugging endpoint started');
      if (!port) await sleep(50);
    }
    const endpoint = `http://127.0.0.1:${port}/json/list`;
    const targets = await waitForBrowser(
      `Chromium targets from ${endpoint}`,
      fetch(endpoint, { signal: AbortSignal.timeout(6000) })
        .then((response) => response.json()),
      5000,
    );
    ws = new WebSocket(
      targets.find((t: { type: string }) => t.type === 'page')
        .webSocketDebuggerUrl,
    );
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method) targetEvents.get(message.sessionId)?.(message);
      if (!message.id) return;
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) request?.reject(new Error(message.error.message));
      else request?.resolve(message.result);
    };
    ws.onclose = () => {
      for (const request of pending.values()) {
        request.reject(new Error('CDP closed'));
      }
      pending.clear();
    };
    await waitForBrowser(
      'CDP socket to open',
      new Promise<void>((resolve, reject) => {
        ws!.onopen = () => resolve();
        ws!.onerror = () => reject(new Error('CDP socket failed to open'));
      }),
      5000,
    );
    const page = await enablePage(tab());
    return { ...page, close, openTab };
  } catch (error) {
    await close();
    throw error;
  }
}
