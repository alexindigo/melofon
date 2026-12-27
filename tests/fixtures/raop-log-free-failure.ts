import { verifyFailedNativeFree } from '../raop-log-timers.test.ts';

await verifyFailedNativeFree(Deno.args[0]);
