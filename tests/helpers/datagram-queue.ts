import type { RaopEndpoint } from './fake-raop.ts';

const SOL_SOCKET = 1, SO_TYPE = 3, SO_RCVBUF = 8, SOCK_DGRAM = 2;
const libc = Deno.dlopen('libc.so.6', {
  getsockname: { parameters: ['i32', 'buffer', 'buffer'], result: 'i32' },
  getsockopt: {
    parameters: ['i32', 'i32', 'i32', 'buffer', 'buffer'],
    result: 'i32',
  },
  setsockopt: {
    parameters: ['i32', 'i32', 'i32', 'buffer', 'u32'],
    result: 'i32',
  },
}).symbols;

/** Twice the usual default: 184 audio packets, 1.5 s for a thread that only reads.
 * Every kernel grants it unless net.core.rmem_max was lowered. */
export const REQUIRED_QUEUE_BYTES = 425984;

function option(fd: number, name: number): number | undefined {
  const value = new Int32Array(1), length = new Uint32Array([4]);
  return libc.getsockopt(fd, SOL_SOCKET, name, value, length) === 0
    ? value[0]
    : undefined;
}

/** Enlarge the kernel's queue of a bound UDP/IPv4 socket and return its effective
 * size. node:dgram's own setting never reaches the socket, yet reports success. */
export function queueDatagrams(
  { address, port }: RaopEndpoint,
  bytes = 4 << 20,
): number {
  const local = [port >> 8, port & 255, ...address.split('.').map(Number)];
  for (const entry of Deno.readDirSync('/proc/self/fd')) {
    const fd = Number(entry.name), name = new Uint8Array(16);
    if (
      option(fd, SO_TYPE) !== SOCK_DGRAM ||
      libc.getsockname(fd, name, new Uint32Array([16])) !== 0 ||
      // sockaddr_in: the family, then the port and address in network order.
      local.some((byte, i) => name[2 + i] !== byte)
    ) continue;
    libc.setsockopt(fd, SOL_SOCKET, SO_RCVBUF, new Int32Array([bytes]), 4);
    const granted = option(fd, SO_RCVBUF) ?? 0;
    if (granted >= REQUIRED_QUEUE_BYTES) return granted;
    throw new Error(
      `The kernel queues only ${granted} bytes for ${address}:${port}, ` +
        `${REQUIRED_QUEUE_BYTES} needed; check net.core.rmem_max`,
    );
  }
  throw new Error(`No UDP socket is bound to ${address}:${port}`);
}
