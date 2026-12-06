import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type {} from '../../testing/provided-context';
import { afterEach, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import {
  webSocketResource,
  WebSocketResourceError,
  type WebSocketMessageData,
  type WebSocketResourceOptions,
  type WebSocketResourceUrl,
} from './websocket-resource';

// These run in a real browser, against a real WebSocket server
// (testing/echo-server.ts): the browser's own WebSocket, with nothing faked.

const origin = inject('echoOrigin');

/** Every socket the resource opened, with the close event each one got. */
const opened: { socket: WebSocket; closed: Promise<CloseEvent> }[] = [];

/** The browser's own `WebSocket`, which the recorder below extends. */
const BrowserWebSocket = globalThis.WebSocket;

/** The browser's `WebSocket`, recording each socket it opens. */
class RecordingWebSocket extends BrowserWebSocket {
  /**
   * Opens a real socket, and records it.
   *
   * @param url - The URL.
   * @param protocols - The subprotocols.
   */
  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    opened.push({
      socket: this,
      closed: new Promise((resolve) => {
        this.addEventListener('close', resolve);
      }),
    });
  }
}

/**
 * Ticks Angular until `check` passes, as a socket's events arrive.
 *
 * @param check - Assertions that pass once the state is reached.
 * @returns A promise that settles once they pass.
 */
const until = (check: () => void): Promise<void> =>
  vi.waitFor(
    () => {
      TestBed.tick();
      check();
    },
    { timeout: 5000, interval: 10 },
  );

/**
 * Makes a resource in the test's injection context.
 *
 * @param url - Its URL.
 * @param options - Its options.
 * @returns The resource.
 */
const create = <T>(url: WebSocketResourceUrl, options?: WebSocketResourceOptions<T>) =>
  TestBed.runInInjectionContext(() => webSocketResource<T>(url, options));

/**
 * The socket opened `index`th, counting from 0.
 *
 * @param index - Which.
 * @returns It, and its close event.
 * @throws An `Error` when there's no such socket.
 */
const socketAt = (index: number) => {
  const entry = opened[index];
  if (!entry) throw new Error(`No socket ${String(index)} was opened.`);
  return entry;
};

beforeEach(() => {
  opened.length = 0;
  vi.stubGlobal('WebSocket', RecordingWebSocket);
  TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
});

afterEach(() => {
  TestBed.resetTestingModule();
  vi.unstubAllGlobals();
});

describe('webSocketResource in a browser', () => {
  it('opens, sends and has each echo as its value, parsed', async () => {
    const echo = create<{ text: string }>(`${origin}/chat`, {
      parse: (data) => JSON.parse(data as string) as { text: string },
    });
    expect(echo.status()).toBe('loading');
    await until(() => {
      expect(echo.status()).toBe('resolved');
    });
    expect(echo.readyState()).toBe(WebSocket.OPEN);
    echo.send(JSON.stringify({ text: 'hello' }));
    await until(() => {
      expect(echo.value()).toEqual({ text: 'hello' });
    });
    echo.send(JSON.stringify({ text: 'again' }));
    await until(() => {
      expect(echo.value()).toEqual({ text: 'again' });
    });
  });

  it('gives onMessage each of a burst of echoes in order, where value() reads only the last', async () => {
    const seen: number[] = [];
    const events = create<{ seq: number }>(`${origin}/events`, {
      parse: (data) => JSON.parse(data as string) as { seq: number },
      onMessage: (data) => {
        seen.push((JSON.parse(data as string) as { seq: number }).seq);
      },
    });
    await until(() => {
      expect(events.status()).toBe('resolved');
    });
    const sent = Array.from({ length: 50 }, (_, index) => index + 1);
    for (const seq of sent) events.send(JSON.stringify({ seq }));
    await until(() => {
      expect(events.value()).toEqual({ seq: 50 });
    });
    expect(seen).toEqual(sent);
  });

  it('asks for the subprotocols, and reads binary as binaryType says', async () => {
    const buffers = create<WebSocketMessageData>(`${origin}/binary`, {
      protocols: ['chat'],
      binaryType: 'arraybuffer',
    });
    await until(() => {
      expect(buffers.value()).toBe('protocol:chat');
    });
    expect(buffers.protocol()).toBe('chat');
    const bytes = new Uint8Array(1024 * 1024).map((_, index) => index % 251);
    buffers.send(bytes);
    await until(() => {
      expect(buffers.value()).toBeInstanceOf(ArrayBuffer);
    });
    expect(new Uint8Array(buffers.value() as ArrayBuffer)).toEqual(bytes);

    const blobs = create(`${origin}/blob`);
    await until(() => {
      expect(blobs.status()).toBe('resolved');
    });
    blobs.send(new Uint8Array([1, 2, 3]));
    await until(() => {
      expect(blobs.value()).toBeInstanceOf(Blob);
    });
    expect(await (blobs.value() as Blob).bytes()).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('closes the socket with 1000 and connects again when the URL changes, and for no URL', async () => {
    const room = signal<string | undefined>('general');
    const chat = create(() => {
      const name = room();
      return name ? `${origin}/rooms/${name}` : undefined;
    });
    await until(() => {
      expect(chat.status()).toBe('resolved');
    });
    room.set('random');
    await until(() => {
      expect(opened).toHaveLength(2);
      expect(chat.readyState()).toBe(WebSocket.OPEN);
    });
    expect(socketAt(1).socket.url).toBe(`${origin}/rooms/random`);
    const first = await socketAt(0).closed;
    expect(first.code).toBe(1000);
    expect(first.wasClean).toBe(true);
    chat.send('still here');
    await until(() => {
      expect(chat.value()).toBe('still here');
    });

    room.set(undefined);
    await until(() => {
      expect(chat.status()).toBe('idle');
    });
    expect(chat.readyState()).toBe(WebSocket.CLOSED);
    expect((await socketAt(1).closed).code).toBe(1000);
  });

  it('closes the socket with 1000 when it is destroyed', async () => {
    const chat = create(`${origin}/chat`);
    await until(() => {
      expect(chat.status()).toBe('resolved');
    });
    chat.destroy();
    const closed = await socketAt(0).closed;
    expect(closed.code).toBe(1000);
    expect(closed.wasClean).toBe(true);
  });

  it('keeps its value on clean 1000 close and enters error on clean non-1000 close', async () => {
    const chat = create(`${origin}/chat`);
    await until(() => {
      expect(chat.status()).toBe('resolved');
    });
    chat.send('last');
    await until(() => {
      expect(chat.value()).toBe('last');
    });
    chat.send('close 1000 bye');
    await until(() => {
      expect(chat.readyState()).toBe(WebSocket.CLOSED);
    });
    expect(chat.status()).toBe('resolved');
    expect(chat.value()).toBe('last');
    expect(chat.protocol()).toBe('');
    expect((await socketAt(0).closed).code).toBe(1000);
    expect(() => {
      chat.send('after-close');
    }).toThrow(expect.objectContaining({ name: 'InvalidStateError' }));

    const kicked = create(`${origin}/chat`);
    await until(() => {
      expect(kicked.status()).toBe('resolved');
    });
    kicked.send('close 4001 bye');
    await until(() => {
      expect(kicked.status()).toBe('error');
    });
    expect(kicked.error()).toEqual(new WebSocketResourceError(4001, 'bye'));
    expect((await socketAt(1).closed).code).toBe(4001);
  });

  it('is an error with code 1006 when the handshake is refused', async () => {
    const refused = create(`${origin}/refuse`);
    await until(() => {
      expect(refused.status()).toBe('error');
    });
    expect(refused.error()).toBeInstanceOf(WebSocketResourceError);
    expect(refused.error()).toMatchObject({ code: 1006 });
  });

  it('is an error with code 1006 when the connection drops', async () => {
    const chat = create(`${origin}/chat`);
    await until(() => {
      expect(chat.status()).toBe('resolved');
    });
    chat.send('drop');
    await until(() => {
      expect(chat.status()).toBe('error');
    });
    expect(chat.error()).toBeInstanceOf(WebSocketResourceError);
    expect(chat.error()).toMatchObject({ code: 1006 });
    expect(() => {
      chat.send('after-drop');
    }).toThrow(expect.objectContaining({ name: 'InvalidStateError' }));
  });

  it('reconnects after the server drops it, calls onOpen again, and works after', async () => {
    let opens = 0;
    const chat = create(`${origin}/chat`, {
      onOpen: () => {
        opens += 1;
      },
      reconnect: { backoff: () => 50 },
    });
    await until(() => {
      expect(chat.status()).toBe('resolved');
    });
    expect(opens).toBe(1);
    expect(chat.reconnecting()).toBe(false);
    chat.send('drop');
    await until(() => {
      expect(chat.reconnecting()).toBe(true);
    });
    expect(chat.attempt()).toBe(1);
    await until(() => {
      expect(opened).toHaveLength(2);
      expect(chat.status()).toBe('resolved');
    });
    expect(chat.reconnecting()).toBe(false);
    expect(chat.attempt()).toBe(0);
    expect((await socketAt(0).closed).code).toBe(1006);
    expect(opens).toBe(2);
    expect(chat.readyState()).toBe(WebSocket.OPEN);
    chat.send('back');
    await until(() => {
      expect(chat.value()).toBe('back');
    });
  });

  it('ends a handshake the server never answers after connectTimeout, and closes the socket', async () => {
    const stalled = create(`${origin}/stall`, { connectTimeout: 300 });
    await until(() => {
      expect(stalled.status()).toBe('error');
    });
    expect(stalled.error()).toEqual(new WebSocketResourceError(1006, 'connect timeout'));
    expect(stalled.readyState()).toBe(WebSocket.CLOSED);
    expect((await socketAt(0).closed).wasClean).toBe(false);
  });

  it('keeps the backoff growing while the server closes each socket at once with 4001', async () => {
    const attempts: number[] = [];
    const refused = create(`${origin}/unauthorized`, {
      reconnect: {
        backoff: (attempt) => {
          attempts.push(attempt);
          return attempt < 3 ? 20 : undefined;
        },
        when: (close) => close.code === 4001,
      },
    });
    await until(() => {
      expect(attempts).toEqual([1, 2, 3]);
      expect(refused.reconnecting()).toBe(false);
    });
    expect(opened).toHaveLength(3);
    expect(refused.error()).toEqual(new WebSocketResourceError(4001, 'unauthorized'));
  });

  it('retries a ticket the server refuses with a 401 with a fresh one from beforeConnect', async () => {
    const tickets = ['stale', `fresh-${crypto.randomUUID()}`];
    const live = create(`${origin}/tickets`, {
      beforeConnect: ({ url }) => {
        const next = new URL(url);
        next.searchParams.set('ticket', tickets.shift() ?? 'none left');
        return { url: next };
      },
      reconnect: { backoff: () => 20 },
    });
    await until(() => {
      expect(live.status()).toBe('resolved');
    });
    expect(opened).toHaveLength(2);
    expect((await socketAt(0).closed).code).toBe(1006);
    live.send('hello');
    await until(() => {
      expect(live.value()).toBe('hello');
    });
  });

  it('reconnects after a drop with a new ticket, as the server takes each one once', async () => {
    const issued: string[] = [];
    const live = create(`${origin}/tickets`, {
      beforeConnect: ({ url }) => {
        const ticket = `fresh-${crypto.randomUUID()}`;
        issued.push(ticket);
        const next = new URL(url);
        next.searchParams.set('ticket', ticket);
        return { url: next };
      },
      reconnect: { backoff: () => 20 },
    });
    await until(() => {
      expect(live.status()).toBe('resolved');
    });
    live.send('drop');
    await until(() => {
      expect(opened).toHaveLength(2);
      expect(live.status()).toBe('resolved');
    });
    expect(new Set(issued).size).toBe(2);
    expect(opened.map(({ socket }) => new URL(socket.url).searchParams.get('ticket'))).toEqual(
      issued,
    );
  });
});
