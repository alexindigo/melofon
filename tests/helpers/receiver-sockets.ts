// The fake receivers' UDP sockets, owned by one thread of their own: a stalled
// test can neither lose datagrams nor stamp them late or out of order. Nothing is
// requested again, so what a sender never sent stays missing.
import { Worker } from 'node:worker_threads';
import type { RaopEndpoint } from './fake-raop.ts';

export interface ReceivedDatagram {
  data: Uint8Array;
  peer: RaopEndpoint;
  /** Arrival on this thread's performance.now() clock. */
  at: number;
}
export interface ReceiverSocket {
  /** Effective size of the kernel's receive queue. */
  queueBytes: number;
  address(): RaopEndpoint;
  send(data: Uint8Array, peer: RaopEndpoint): void;
  close(): void;
}
type Bound = { address: RaopEndpoint; queueBytes: number };
export type SocketRequest =
  & { id: number }
  & (
    | { bind: string }
    | { send: Uint8Array; peer: RaopEndpoint }
    | { close: true }
  );
export type SocketReply =
  & { id: number }
  /** A datagram's `at` is absolute here: timeOrigin + now(). */
  & (Bound | { failed: string } | ReceivedDatagram);

const sockets = new Map<number, {
  bound: PromiseWithResolvers<Bound>;
  receive: (datagram: ReceivedDatagram) => void;
}>();
let lastId = 0;
// Started with the module, so that no test owns it. Like a socket, it keeps the
// process alive only while one is open.
const reader = new Worker(
  new URL('./receiver-sockets-worker.ts', import.meta.url),
);
reader.unref();
const request = (message: SocketRequest) => reader.postMessage(message);
reader.on('message', (reply: SocketReply) => {
  const socket = sockets.get(reply.id);
  if (!socket) return;
  if ('failed' in reply) socket.bound.reject(new Error(reply.failed));
  else if ('queueBytes' in reply) socket.bound.resolve(reply);
  else {
    const at = reply.at - performance.timeOrigin;
    socket.receive({ data: reply.data, peer: reply.peer, at });
  }
});

export async function bindReceiverSocket(
  bindAddress: string,
  receive: (datagram: ReceivedDatagram) => void,
): Promise<ReceiverSocket> {
  const id = ++lastId;
  const bound = Promise.withResolvers<Bound>();
  sockets.set(id, { bound, receive });
  reader.ref();
  request({ id, bind: bindAddress });
  const close = () => {
    sockets.delete(id);
    if (!sockets.size) reader.unref();
    request({ id, close: true });
  };
  const { address, queueBytes } = await bound.promise.catch((error) => {
    close(); // the caller gets nothing that it could close
    throw error;
  });
  return {
    queueBytes,
    address: () => address,
    send: (data, peer) => request({ id, send: data, peer }),
    close,
  };
}
