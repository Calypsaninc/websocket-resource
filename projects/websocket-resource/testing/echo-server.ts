import type { AddressInfo, Socket } from 'node:net';
import type { TestProject } from 'vitest/node';
import { WebSocketServer } from 'ws';

import type {} from './provided-context';

/**
 * Starts a real WebSocket server for the browser tests, on a free port of
 * the loopback interface. It echoes each message back as it came, text or
 * binary, and answers a few paths and messages the tests ask for:
 *
 * - `/refuse` refuses the opening handshake with a 403.
 * - `/stall` never answers the opening handshake, as a server behind a dead
 *   network doesn't.
 * - `/unauthorized` accepts the handshake, then closes at once with 4001, as
 *   a server refusing a stale token does.
 * - `/tickets?ticket=<ticket>` takes each ticket that starts with `fresh-`
 *   once, as better-auth-native's one-time socket tickets are taken, and
 *   refuses the handshake with a 401 for any other, or one used before.
 * - `close <code> <reason>` closes the socket with that code and reason.
 * - `drop` ends the TCP connection without the closing handshake.
 * - Each socket is first sent the subprotocol it agreed, as `protocol:<name>`,
 *   when it asked for one.
 *
 * @param project - The test project, to which the server's origin is given.
 * @returns A function that stops the server.
 */
export default async function startEchoServer(project: TestProject): Promise<() => Promise<void>> {
  // The connections of the handshakes `/stall` holds, ended when it stops.
  const stalled = new Set<Socket>();
  // The tickets `/tickets` has taken, each good for one handshake.
  const usedTickets = new Set<string>();
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: ({ req }, done) => {
      if (req.url === '/stall') {
        stalled.add(req.socket);
        return;
      }
      if (req.url === '/refuse') {
        done(false, 403);
        return;
      }
      const { pathname, searchParams } = new URL(req.url ?? '/', 'ws://localhost');
      if (pathname === '/tickets') {
        const ticket = searchParams.get('ticket') ?? '';
        const valid = ticket.startsWith('fresh-') && !usedTickets.has(ticket);
        usedTickets.add(ticket);
        done(valid, valid ? undefined : 401);
        return;
      }
      done(true);
    },
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  server.on('connection', (socket, request) => {
    if (request.url === '/unauthorized') {
      socket.close(4001, 'unauthorized');
      return;
    }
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
      for (const connection of stalled) connection.destroy();
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
}
