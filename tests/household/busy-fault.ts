// Manual watchdog qualification only. Never imported by a test or product.
function spinFor(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Deliberate nonprogress: prove that an independent monitor sees it.
  }
}

if (new URL(import.meta.url).searchParams.has('worker')) {
  self.addEventListener('message', () => {
    spinFor(34_000);
  });
} else if (import.meta.main) {
  const [port, mode] = Deno.args;
  let worker: Worker | undefined;
  Deno.serve(
    { hostname: '127.0.0.1', port: Number(port), onListen() {} },
    (request) => {
      if (new URL(request.url).pathname === '/fault') {
        setTimeout(() => {
          if (mode === 'worker') {
            worker = new Worker(
              new URL('./busy-fault.ts?worker', import.meta.url).href,
              { type: 'module' },
            );
            worker.postMessage('start');
          } else spinFor(9_000);
        }, 0);
      }
      return Response.json({ ok: true });
    },
  );
}
