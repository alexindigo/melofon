// The stall probe's proof that the host still runs: an idle HTTP server which
// also flushes one small file a second, so that a slow disk shows up here too.
const file = await Deno.open(Deno.args[1], {
  create: true,
  write: true,
  truncate: true,
});
let slowestMs = 0;
let flushing: number | undefined;
setInterval(async () => {
  if (flushing !== undefined) return;
  flushing = Date.now();
  await file.seek(0, Deno.SeekMode.Start);
  await file.write(new Uint8Array(4096));
  await file.syncData();
  slowestMs = Math.max(slowestMs, Date.now() - flushing);
  flushing = undefined;
}, 1000);

/** The slowest flush since the last question, including one still running. */
Deno.serve(
  { hostname: '127.0.0.1', port: Number(Deno.args[0]), onListen() {} },
  (request) => {
    if (new URL(request.url).pathname !== '/disk') return new Response('ok');
    const now = flushing === undefined ? 0 : Date.now() - flushing;
    const answer = { flushMs: Math.max(slowestMs, now) };
    slowestMs = 0;
    return Response.json(answer);
  },
);
