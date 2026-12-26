// Thread of receiver-sockets.ts: only reads, stamps, hands over and sends.
import dgram from 'node:dgram';
import { parentPort } from 'node:worker_threads';
import { queueDatagrams } from './datagram-queue.ts';
import type { SocketReply, SocketRequest } from './receiver-sockets.ts';

const sockets = new Map<number, dgram.Socket>();
const reply = (message: SocketReply, transfer: ArrayBuffer[] = []) =>
  parentPort!.postMessage(message, transfer);

function bind(id: number, bindAddress: string) {
  const socket = dgram.createSocket('udp4');
  sockets.set(id, socket);
  const fail = (error: unknown) => reply({ id, failed: String(error) });
  socket.once('error', fail);
  socket.on('message', (message, { address, port }) => {
    const at = performance.timeOrigin + performance.now();
    const data = Uint8Array.from(message);
    reply({ id, data, peer: { address, port }, at }, [data.buffer]);
  });
  socket.bind(0, bindAddress, () => {
    try {
      const { address, port } = socket.address();
      const queueBytes = queueDatagrams({ address, port });
      reply({ id, address: { address, port }, queueBytes });
    } catch (error) {
      fail(error);
    }
  });
}

parentPort!.on('message', (request: SocketRequest) => {
  const { id } = request;
  if ('bind' in request) return bind(id, request.bind);
  const socket = sockets.get(id);
  if ('send' in request) {
    socket?.send(request.send, request.peer.port, request.peer.address);
  } else {
    socket?.close();
    sockets.delete(id);
  }
});
