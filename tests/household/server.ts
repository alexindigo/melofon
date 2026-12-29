// Production composition, with an optional test-only startup traversal barrier.
// The same entry runs old releases when producing an upgrade fixture.
import { claimPlaceFault, pauseFaultMatches } from './place-fault.ts';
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
      const save = store.podcastProgress.set;
      const path = Deno.env.get('HOUSEHOLD_PLACE_FAULT')!;
      async function applyHistoricalFault() {
        const fault = await claimPlaceFault(
          path,
          (f) => f.mode === 'historical',
        );
        if (!fault) return;
        const before =
          (await store.podcastProgress.getMany(fault.user, [fault.episode]))[
            fault.episode
          ];
        if (!before) {
          throw new Error('Historical fault has no previously saved place');
        }
        const after = { ...before, positionMs: 0 };
        await save(fault.user, fault.episode, after);
        await Deno.writeTextFile(
          `${path}.applied`,
          JSON.stringify({ ...fault, key: undefined, before, after }),
        );
      }
      Deno.unrefTimer(setInterval(() => void applyHistoricalFault(), 250));
      store.podcastProgress.set = async (
        user: string,
        episode: string,
        row: { positionMs: number },
      ) => {
        const fault = await claimPlaceFault(path, async (f) => {
          if (
            f.mode === 'historical' || f.user !== user || f.episode !== episode
          ) return false;
          const response = await fetch(
            `http://127.0.0.1:8000/api/v1/players/${f.player}`,
            {
              headers: { authorization: `Bearer ${f.key}` },
            },
          );
          const { player } = await response.json();
          return pauseFaultMatches(f, user, episode, row.positionMs, {
            ...player,
            episode: player.current?.episode?.id ?? null,
          });
        });
        if (fault) {
          console.log(`PLACE FAULT ${fault.mode}`);
          await Deno.writeTextFile(
            `${path}.applied`,
            JSON.stringify({
              ...fault,
              key: undefined,
              positionMs: row.positionMs,
            }),
          );
          if (fault.mode === 'drop') return row;
          if (fault.mode === 'other') user = fault.other;
          if (fault.mode === 'old') row = { ...row, positionMs: 0 };
        }
        return await save(user, episode, row);
      };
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
