import type { AddressInfo } from 'node:net';
import type { TestProject } from 'vitest/node';
import { WebSocketServer } from 'ws';

import type {} from './provided-context';

/**
 * Starts a real WebSocket server for the browser tests, on a free port of
 * the loopback interface. It echoes each message back as it came, text or
 * binary, and answers a few paths and messages the tests ask for:
 *
 * - `/refuse` refuses the opening handshake with a 403.
 * - `close <code> <reason>` closes the socket with that code and reason.
 * - `drop` ends the TCP connection without the closing handshake.
 * - Each socket is first sent the subprotocol it agreed, as `protocol:<name>`,
 *   when it asked for one.
 *
 * @param project - The test project, to which the server's origin is given.
 * @returns A function that stops the server.
 */
export default async function startEchoServer(project: TestProject): Promise<() => Promise<void>> {
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: ({ req }, done) => {
      if (req.url === '/refuse') done(false, 403);
      else done(true);
    },
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  server.on('connection', (socket) => {
    if (socket.protocol) socket.send(`protocol:${socket.protocol}`);
    socket.on('message', (data, isBinary) => {
      const text = isBinary
        ? undefined
        : Buffer.concat(
            Array.isArray(data) ? data : [data instanceof ArrayBuffer ? Buffer.from(data) : data],
          ).toString('utf8');
      if (text === 'drop') {
        socket.terminate();
        return;
      }
      const close = text === undefined ? null : /^close (\d+) ?(.*)$/.exec(text);
      if (close) {
        socket.close(Number(close[1]), close[2]);
        return;
      }
      socket.send(data, { binary: isBinary });
    });
  });
  const { port } = server.address() as AddressInfo;
  project.provide('echoOrigin', `ws://127.0.0.1:${String(port)}`);
  return () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
}
