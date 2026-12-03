import {
  createEnvironmentInjector,
  EnvironmentInjector,
  ErrorHandler,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  webSocketResource,
  WebSocketResourceError,
  type WebSocketResourceOptions,
  type WebSocketResourceUrl,
} from './websocket-resource';

/** A `CloseEvent`'s fields, as the fake's `end()` fires them. */
interface FakeCloseEvent {
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
}

/** A `WebSocket` the test drives, as a browser's would. */
class FakeSocket {
  static readonly sockets: FakeSocket[] = [];
  readyState = 0;
  binaryType: BinaryType = 'blob';
  readonly sent: unknown[] = [];
  closedWith: number | undefined;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: FakeCloseEvent) => void) | null = null;

  /**
   * Records the socket, as `new WebSocket()` would open it.
   *
   * @param url - The URL.
   * @param protocols - The subprotocols.
   */
  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    FakeSocket.sockets.push(this);
  }

  /**
   * Records a message, and throws, as a socket does, while it isn't open.
   *
   * @param data - The message.
   * @throws An `Error` while the socket isn't open.
   */
  send(data: unknown): void {
    if (this.readyState !== 1) throw new Error('InvalidStateError');
    this.sent.push(data);
  }

  /**
   * Records the close code, and starts closing.
   *
   * @param code - The close code.
   */
  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 2;
  }

  /** Opens the socket. */
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  /**
   * Delivers a message.
   *
   * @param data - The message's data.
   */
  message(data: unknown): void {
    this.onmessage?.({ data });
  }

  /**
   * Closes the socket from the other end.
   *
   * @param code - The close code.
   * @param wasClean - Whether the closing handshake completed.
   * @param reason - The close reason.
   */
  end(code: number, wasClean: boolean, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason, wasClean });
  }
}

/**
 * Runs the resource's effects and the promises its stream settles: a
 * resource still loading keeps the app from being stable, so this doesn't
 * wait for that.
 */
const settle = async (): Promise<void> => {
  for (let round = 0; round < 5; round++) {
    TestBed.tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

/**
 * The socket opened last.
 *
 * @returns It.
 * @throws An `Error` when none was opened.
 */
const latest = (): FakeSocket => {
  const socket = FakeSocket.sockets.at(-1);
  if (!socket) throw new Error('No socket was opened.');
  return socket;
};

/**
 * Makes a resource in the test's injection context.
 *
 * @param url - Its URL.
 * @param options - Its options.
 * @returns The resource.
 */
const create = <T>(url: WebSocketResourceUrl, options?: WebSocketResourceOptions<T>) =>
  TestBed.runInInjectionContext(() => webSocketResource<T>(url, options));

beforeEach(() => {
  FakeSocket.sockets.length = 0;
  vi.stubGlobal('WebSocket', FakeSocket);
  TestBed.configureTestingModule({
    providers: [provideZonelessChangeDetection()],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('webSocketResource', () => {
  it('is loading while it connects, resolved once open, and has each message as its value', async () => {
    const chat = create<{ text: string }>('wss://example.com/chat', {
      protocols: ['chat'],
      parse: (data) => JSON.parse(data as string) as { text: string },
    });
    await settle();
    expect(latest().url).toBe('wss://example.com/chat');
    expect(latest().protocols).toEqual(['chat']);
    expect(chat.status()).toBe('loading');
    expect(chat.readyState()).toBe(0);
    latest().open();
    await settle();
    expect(chat.status()).toBe('resolved');
    expect(chat.readyState()).toBe(1);
    expect(chat.value()).toBeUndefined();
    latest().message('{"text":"hi"}');
    expect(chat.value()).toEqual({ text: 'hi' });
    latest().message('{"text":"again"}');
    expect(chat.value()).toEqual({ text: 'again' });
  });

  it('has the data itself without parse, and the default value before the first message', async () => {
    const feed = TestBed.runInInjectionContext(() =>
      webSocketResource<string>('wss://example.com/feed', {
        defaultValue: 'none yet',
        binaryType: 'arraybuffer',
      }),
    );
    await settle();
    expect(latest().binaryType).toBe('arraybuffer');
    expect(feed.value()).toBe('none yet');
    latest().open();
    latest().message('raw');
    await settle();
    expect(feed.value()).toBe('raw');
  });

  it('sends on the open socket, and throws an InvalidStateError without one', async () => {
    const urlSignal = signal<string | undefined>(undefined);
    const chat = create(() => urlSignal());
    await settle();
    expect(chat.status()).toBe('idle');
    expect(chat.readyState()).toBe(3);
    expect(() => {
      chat.send('nobody');
    }).toThrow(expect.objectContaining({ name: 'InvalidStateError' }));
    urlSignal.set('wss://example.com/chat');
    await settle();
    latest().open();
    chat.send('hello');
    expect(latest().sent).toEqual(['hello']);
  });

  it('closes the socket and connects again when the URL changes, and closes it for no URL', async () => {
    const room = signal<string | undefined>('general');
    const chat = create(() => {
      const name = room();
      return name ? `wss://example.com/rooms/${name}` : undefined;
    });
    await settle();
    const first = latest();
    first.open();
    first.message('one');
    room.set('random');
    await settle();
    expect(first.closedWith).toBe(1000);
    const second = latest();
    expect(second.url).toBe('wss://example.com/rooms/random');
    // The closed socket's close doesn't change the new one's state.
    first.end(1000, true);
    second.open();
    await settle();
    expect(chat.readyState()).toBe(1);
    room.set(undefined);
    await settle();
    expect(second.closedWith).toBe(1000);
    expect(chat.status()).toBe('idle');
    expect(chat.readyState()).toBe(3);
  });

  it('connects again on reload()', async () => {
    const chat = create('wss://example.com/chat');
    await settle();
    const first = latest();
    first.open();
    await settle();
    expect(chat.reload()).toBe(true);
    await settle();
    expect(FakeSocket.sockets).toHaveLength(2);
    expect(first.closedWith).toBe(1000);
  });

  it('closes the socket when it, or its injector, is destroyed', async () => {
    const chat = create('wss://example.com/chat');
    await settle();
    latest().open();
    chat.destroy();
    expect(latest().closedWith).toBe(1000);

    const injector = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
    // Angular's EnvironmentInjector implements Injector rather than extending it.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- It's the injector Angular gives for this.
    webSocketResource('wss://example.com/other', { injector });
    await settle();
    injector.destroy();
    expect(latest().url).toBe('wss://example.com/other');
    expect(latest().closedWith).toBe(1000);
  });

  it('is an error when it fails to open', async () => {
    const chat = create('wss://example.com/chat');
    await settle();
    latest().end(1006, false);
    await settle();
    expect(chat.status()).toBe('error');
    expect(chat.error()).toBeInstanceOf(WebSocketResourceError);
    expect(chat.error()).toMatchObject({ code: 1006, reason: '' });
    expect(chat.error()?.message).toBe('The WebSocket closed with code 1006.');
  });

  it('is an error when an open socket drops, and keeps its value when the server closes it', async () => {
    const dropped = create('wss://example.com/a');
    await settle();
    latest().open();
    latest().end(1006, false, 'gone');
    await settle();
    expect(dropped.status()).toBe('error');
    expect(dropped.error()?.message).toBe('The WebSocket closed with code 1006: gone.');

    const closed = create('wss://example.com/b');
    await settle();
    latest().open();
    latest().message('last');
    latest().end(1000, true);
    await settle();
    expect(closed.status()).toBe('resolved');
    expect(closed.value()).toBe('last');
    expect(closed.readyState()).toBe(3);

    // One the server closes before it opens resolves with nothing.
    const refused = create('wss://example.com/c');
    await settle();
    latest().end(4000, true);
    await settle();
    expect(refused.status()).toBe('resolved');
    expect(refused.value()).toBeUndefined();
  });

  it('is an error for a message parse throws on, until the next', async () => {
    const chat = create<number>('wss://example.com/chat', {
      parse: (data) => {
        if (data === 'bad') throw new Error('not a number');
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- A parse can throw anything; this one throws a string.
        if (data === 'worse') throw 'not even an error';
        return Number(data);
      },
    });
    await settle();
    latest().open();
    latest().message('bad');
    await settle();
    expect(chat.status()).toBe('error');
    expect(chat.error()?.message).toBe('not a number');
    latest().message('worse');
    await settle();
    expect(chat.error()?.message).toBe('not even an error');
    latest().message('7');
    await settle();
    expect(chat.status()).toBe('resolved');
    expect(chat.value()).toBe(7);
  });

  it('gives onMessage every message in order, though value() has only the latest', async () => {
    const seen: number[] = [];
    const events = create<{ seq: number }>('wss://example.com/events', {
      parse: (data) => JSON.parse(data as string) as { seq: number },
      onMessage: (message, event) => {
        seen.push(message.seq);
        expect(event.data).toBe(JSON.stringify(message));
      },
    });
    await settle();
    latest().open();
    await settle();
    for (const seq of [1, 2, 3]) latest().message(JSON.stringify({ seq }));
    expect(seen).toEqual([1, 2, 3]);
    await settle();
    expect(events.value()).toEqual({ seq: 3 });
  });

  it('skips onMessage for a message parse threw on, and keeps the socket when onMessage throws', async () => {
    const handled: unknown[] = [];
    TestBed.overrideProvider(ErrorHandler, {
      useValue: {
        handleError: (error: unknown) => {
          handled.push(error);
        },
      },
    });
    const seen: string[] = [];
    const feed = create<string>('wss://example.com/feed', {
      parse: (data) => {
        if (data === 'bad') throw new Error('unreadable');
        return data as string;
      },
      onMessage: (message) => {
        seen.push(message);
        if (message === 'boom') throw new Error('the consumer failed');
      },
    });
    await settle();
    latest().open();
    await settle();
    latest().message('bad');
    expect(seen).toEqual([]);
    expect(feed.status()).toBe('error');
    latest().message('boom');
    expect(seen).toEqual(['boom']);
    expect(handled).toEqual([new Error('the consumer failed')]);
    await settle();
    expect(feed.status()).toBe('resolved');
    expect(feed.value()).toBe('boom');
    expect(latest().closedWith).toBeUndefined();
  });

  it('throws outside an injection context without an injector', () => {
    expect(() => webSocketResource('wss://example.com/chat')).toThrow(/injection context/);
  });
});
