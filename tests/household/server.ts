// Production composition, with an optional test-only startup traversal barrier.
// The same entry runs old releases when producing an upgrade fixture.
const root = Deno.env.get('HOUSEHOLD_APP_ROOT') ?? '/app';
const logging = await import(`file://${root}/src/logging.ts`);
const log = logging.appLogger();
log.registerSecrets(
  ['MELOFON_PASSWORD', 'MELOFON_SECRET'].map((key) => Deno.env.get(key)),
);
const { installDependencyLogging } = await import(
  `file://${root}/src/logging-dependencies.ts`
);
installDependencyLogging(log);
const gate = Deno.env.get('HOUSEHOLD_SCAN_GATE')!;
let stopping = false;
Deno.addSignalListener('SIGTERM', () => {
  stopping = true;
});
try {
  const { startServer } = await import(`file://${root}/src/server.ts`);
  const { openStore } = await import(`file://${root}/src/store/index.ts`);
  await startServer({
    async openStore(...args: unknown[]) {
      const store = await openStore(...args);
      const read = store.catalog.identitySnapshot;
      store.catalog.identitySnapshot = async () => {
        while (
          !stopping && await Deno.stat(gate).then(() => true, () => false)
        ) {
          await Deno.writeTextFile(`${gate}.entered`, 'entered');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return await read();
      };
      return store;
    },
  });
} catch (error) {
  log.event('startup_failed', { error });
  await log.flush();
  Deno.exit(1);
}
