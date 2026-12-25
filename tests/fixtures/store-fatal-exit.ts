import { startServer } from '../../src/server.ts';
import { openStore, type Store } from '../../src/store/index.ts';
import { reservePorts } from '../helpers/ports.ts';

function fail(kind: string) {
  if (kind === 'rejection') {
    void Promise.reject(new Error('store fatal exit probe'));
  } else {
    queueMicrotask(() => {
      throw new Error('store fatal exit probe');
    });
  }
}

Deno.test({
  name: 'fail outside the test promise with an open store',
  sanitizeExit: false,
  async fn() {
    const [kind, dir] = Deno.args;
    using reserved = reservePorts(1);
    const [port] = reserved.ports;
    reserved.release();
    let store!: Store;
    function readAndFail() {
      console.log('probe: store open');
      void store.state.snapshot().then(() =>
        console.log('probe: read completed')
      );
      fail(kind);
    }
    await startServer({
      env: {
        MELOFON_DATA: dir,
        MELOFON_SECRET: 'store-fatal-exit-fixture',
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
      async openStore(...args) {
        store = await openStore(...args);
        const close = store.close;
        store.close = async () => {
          if (kind === 'stuck-release') {
            console.log('probe: store close held');
            // Keep the child alive after its other resources have closed.
            setInterval(() => {}, 60_000);
            await new Promise<void>(() => {});
          }
          await close();
          console.log('probe: store closed');
        };
        return store;
      },
      acquired(name) {
        if (kind === 'startup' && name === 'store') readAndFail();
      },
    });
    if (kind !== 'startup') readAndFail();
    await new Promise(() => {});
  },
});
