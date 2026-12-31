// The server's own standard streams, written without waiting for their reader.
import { fstatSync } from 'node:fs';

type Bytes = Uint8Array<ArrayBuffer>;
type Stream = 'stdout' | 'stderr';
const encoder = new TextEncoder();

// Linux, the same on x86-64 and ARM.
const O_WRONLY = 0o1, O_NOCTTY = 0o400, O_NONBLOCK = 0o4000;
const O_CLOEXEC = 0o2000000;
const MSG_DONTWAIT = 0x40, MSG_NOSIGNAL = 0x4000;
/** POLLERR, POLLHUP and POLLNVAL: nobody will ever read this. */
const POLL_GONE = 0x8 | 0x10 | 0x20;

/** Deno's own writes wait in the kernel: `writeSync` holds the whole server,
 * `write` one of the 32 threads on which all file access runs. The C library
 * can ask for a write which takes only what fits now. Undefined where that is
 * not possible: for a file, or on another system. */
function withoutWaiting(
  stream: Stream,
): ((bytes: Bytes) => number) | undefined {
  try {
    if (
      Deno.build.os !== 'linux' ||
      Deno.permissions.querySync({ name: 'ffi' }).state !== 'granted'
    ) return;
    const fd = stream === 'stdout' ? 1 : 2;
    const stat = fstatSync(fd);
    const socket = stat.isSocket();
    if (!socket && !stat.isFIFO() && !stat.isCharacterDevice()) return;
    const { symbols: libc } = Deno.dlopen('libc.so.6', {
      open: { parameters: ['buffer', 'i32'], result: 'i32' },
      write: { parameters: ['i32', 'buffer', 'usize'], result: 'isize' },
      send: { parameters: ['i32', 'buffer', 'usize', 'i32'], result: 'isize' },
      poll: { parameters: ['buffer', 'u64', 'i32'], result: 'i32' },
    });
    // Opened once more, since others share the inherited one and its flags.
    const own = socket ? fd : libc.open(
      encoder.encode(`/proc/self/fd/${fd}\0`),
      O_WRONLY | O_NOCTTY | O_NONBLOCK | O_CLOEXEC,
    );
    if (own < 0) return;
    return (bytes) => {
      const size = BigInt(bytes.length);
      const written = Number(
        socket
          ? libc.send(own, bytes, size, MSG_DONTWAIT | MSG_NOSIGNAL)
          : libc.write(own, bytes, size),
      );
      if (written >= 0) return written;
      const state = new Int16Array(4); // struct pollfd: fd, events, revents
      new Int32Array(state.buffer)[0] = own;
      libc.poll(state, 1n, 0);
      if (state[3] & POLL_GONE) throw new Error('Log reader is gone');
      return 0;
    };
  } catch { /* The way below always works. */ }
}

/** A sink for lines. It returns a promise only if the line has to wait. */
export function createLogOutput(
  stream: Stream,
): (line: string) => void | Promise<void> {
  const write = withoutWaiting(stream);
  if (!write) {
    return async (line) => {
      const bytes = encoder.encode(line);
      for (let at = 0; at < bytes.length;) {
        at += await Deno[stream].write(bytes.subarray(at));
      }
    };
  }
  return (line) => {
    const bytes = encoder.encode(line);
    let at = 0;
    function all() {
      while (at < bytes.length) {
        const taken = write!(bytes.subarray(at));
        if (!taken) return false;
        at += taken;
      }
      return true;
    }
    if (all()) return;
    return new Promise((resolve, reject) => {
      let wait = 1;
      function again() {
        const before = at;
        try {
          if (all()) return resolve();
        } catch (error) {
          return reject(error);
        }
        wait = at > before ? 1 : Math.min(wait * 2, 100);
        setTimeout(again, wait);
      }
      setTimeout(again, wait);
    });
  };
}
