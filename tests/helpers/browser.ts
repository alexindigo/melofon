import { assert } from '@std/assert';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface BrowserIngress {
  stop(): Promise<void>;
  waitForExit(): Promise<void>;
}

/** Run each teardown step, but never remove data an owned ingress may still use. */
export async function cleanupBrowserFixture(
  root: string,
  ingress: BrowserIngress | undefined,
  ...release: (() => unknown)[]
): Promise<void> {
  const failures: unknown[] = [];
  async function attempt(step: () => unknown): Promise<boolean> {
    try {
      await step();
      return true;
    } catch (error) {
      failures.push(error);
      return false;
    }
  }
  for (const step of release) await attempt(step);
  await attempt(() => ingress?.stop());
  if (await attempt(() => ingress?.waitForExit())) {
    await attempt(() => Deno.remove(root, { recursive: true }));
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) {
    throw new AggregateError(failures, 'Browser fixture cleanup failed');
  }
}

/** Skip only an absent browser, not a broken installed browser. */
export async function browserTestsIgnored() {
  try {
    const output = await new Deno.Command('chromium', { args: ['--version'] })
      .output();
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

async function processStart(pid: number): Promise<string | undefined> {
  try {
    const stat = await Deno.readTextFile(`/proc/${pid}/stat`);
    // The parenthesized command name may contain spaces. Fields after it
    // start at field 3 (state); field 22 records the process start time.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    assert(fields[19], `Cannot identify nginx PID ${pid}`);
    return fields[0] === 'Z' || fields[0] === 'X' ? undefined : fields[19];
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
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

// Public HTTP ingress without rewriting URLs or injecting credentials.
export async function browserIngress(
  origin: string,
  root: string,
  locations = '',
): Promise<BrowserIngress> {
  const config = `${root}/nginx.conf`;
  const pidFile = `${root}/nginx.pid`;
  await Deno.writeTextFile(
    config,
    `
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
`,
  );
  const args = ['-n', 'nginx', '-p', root, '-c', config];
  const start = await new Deno.Command('sudo', { args }).output();
  assert(start.success, new TextDecoder().decode(start.stderr));
  let pid: number | undefined;
  await waitForIngress(
    async () => !!(pid = await ingressPid(pidFile)),
    'nginx wrote its PID',
  );
  assert(pid);
  const started = await processStart(pid);
  assert(started, 'owned nginx started');
  const ownedPid = pid;
  const isRunning = async () => await processStart(ownedPid) === started;
  return {
    async stop() {
      // The control command reads the PID file itself. Never use it when its
      // target is no longer the process this fixture started.
      assert(
        await ingressPid(pidFile) === ownedPid && await isRunning(),
        'No owned nginx to stop at the recorded PID',
      );
      // Don't drain outstanding media or WebSocket traffic after assertions.
      const stop = await new Deno.Command('sudo', {
        args: [...args, '-s', 'stop'],
      }).output();
      assert(stop.success, new TextDecoder().decode(stop.stderr));
    },
    waitForExit: () =>
      waitForIngress(
        async () => !await isRunning(),
        `Owned nginx PID ${ownedPid} is still running; keeping ${root}`,
      ),
  };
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
  const targetErrors = new Map<string | undefined, unknown[]>();
  async function send<T>(
    method: string,
    params = {},
    sessionId?: string,
  ): Promise<T> {
    assert(ws?.readyState === WebSocket.OPEN, 'CDP is connected');
    const requestId = ++id;
    const result = new Promise<unknown>((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      ws!.send(JSON.stringify({ id: requestId, method, params, sessionId }));
    });
    const timer = setTimeout(() => {
      pending.get(requestId)?.reject(new Error(`CDP timeout: ${method}`));
      pending.delete(requestId);
    }, 20000);
    try {
      return await result as T;
    } finally {
      clearTimeout(timer);
    }
  }
  function tab(sessionId?: string) {
    const exceptions: unknown[] = [];
    targetErrors.set(sessionId, exceptions);
    function dispatch<T>(method: string, params = {}) {
      return send<T>(method, params, sessionId);
    }
    async function evaluate<T>(expression: string): Promise<T> {
      const result = await dispatch<{
        result: { value: T };
        exceptionDetails?: unknown;
      }>('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      assert(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
      return result.result.value;
    }
    async function poll<T>(expression: string, ms = 20000): Promise<T> {
      const deadline = Date.now() + ms;
      while (true) {
        const value = await evaluate<T>(expression);
        if (value) return value;
        assert(Date.now() < deadline, `Browser timeout: ${expression}`);
        await sleep(50);
      }
    }
    return { send: dispatch, evaluate, poll, exceptions };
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
    const page = tab(sessionId);
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    return page;
  }
  async function close() {
    if (ws?.readyState === WebSocket.OPEN) {
      await send('Browser.close').catch(() => {});
    } else {
      process.kill('SIGTERM');
    }
    await process.status;
    if (ws && ws.readyState < WebSocket.CLOSING) ws.close();
    await Deno.remove(dir, { recursive: true });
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
    const targets = await (await fetch(
      `http://127.0.0.1:${port}/json/list`,
      { signal: AbortSignal.timeout(5000) },
    )).json();
    ws = new WebSocket(
      targets.find((t: { type: string }) => t.type === 'page')
        .webSocketDebuggerUrl,
    );
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method === 'Runtime.exceptionThrown') {
        targetErrors.get(message.sessionId)?.push(message.params);
      }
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
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('CDP open timeout')),
        5000,
      );
      ws!.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws!.onerror = () => {
        clearTimeout(timer);
        reject(new Error('CDP error'));
      };
    });
    const page = tab();
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    return { ...page, close, openTab };
  } catch (error) {
    await close();
    throw error;
  }
}
