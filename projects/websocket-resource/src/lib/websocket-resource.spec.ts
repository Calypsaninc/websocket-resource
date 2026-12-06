import {
  createEnvironmentInjector,
  effect,
  EnvironmentInjector,
  ErrorHandler,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  exponentialBackoff,
  StopConnectingError,
  webSocketResource,
  WebSocketResourceError,
  type WebSocketConnectContext,
  type WebSocketConnectTarget,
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
  protocol = '';
  binaryType: BinaryType = 'blob';
  readonly sent: unknown[] = [];
  closedWith: number | undefined;
  onopen: ((event: { type: string }) => void) | null = null;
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
   * Mirrors the WHATWG `WebSocket.send()` contract: throws only while
   * `CONNECTING` (`readyState === 0`), and silently drops frames when
   * `CLOSING` or `CLOSED` (`readyState >= 2`).
   *
   * @param data - The message.
   * @throws An `Error` while the socket is still connecting.
   */
  send(data: unknown): void {
    if (this.readyState === 0) throw new Error('InvalidStateError');
    if (this.readyState !== 1) return;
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

  /**
   * Opens the socket.
   *
   * @param negotiatedProtocol - The subprotocol chosen by the server.
   */
  open(negotiatedProtocol = ''): void {
    this.protocol = negotiatedProtocol;
    this.readyState = 1;
    this.onopen?.({ type: 'open' });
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

/** A fake socket whose `close()` throws while it connects, as some polyfills' may. */
class CloseThrowsWhileConnectingSocket extends FakeSocket {
  /**
   * Throws while connecting; otherwise closes as the fake does.
   *
   * @param code - The close code.
   * @throws An `Error` while the socket is still connecting.
   */
  override close(code?: number): void {
    if (this.readyState === 0) throw new Error('close() while connecting');
    super.close(code);
  }
}

/**
 * A fake socket that refuses a subprotocol that isn't an HTTP token, as a
 * browser's `new WebSocket()` does, with a `SyntaxError`.
 */
class TokenCheckingSocket extends FakeSocket {
  /**
   * Opens the socket, or throws for a subprotocol with a character an HTTP
   * token can't have, such as base64 padding's `=`.
   *
   * @param url - The URL.
   * @param protocols - The subprotocols.
   * @throws A `DOMException` named `SyntaxError` for such a subprotocol.
   */
  constructor(url: string, protocols?: string | string[]) {
    const refused = [protocols ?? []].flat().find((name) => !/^[!#$%&'*+\-.^_`|~\w]+$/.test(name));
    if (refused !== undefined) {
      throw new DOMException(`The subprotocol '${refused}' is invalid.`, 'SyntaxError');
    }
    super(url, protocols);
  }
}

/** A fake socket whose `binaryType` can't be set, from the second socket on. */
class BinaryTypeFailsAfterFirstSocket extends FakeSocket {
  /**
   * Makes `binaryType` throw on assignment, except on the first socket.
   *
   * @param url - The URL.
   * @param protocols - The subprotocols.
   */
  constructor(url: string, protocols?: string | string[]) {
    super(url, protocols);
    if (FakeSocket.sockets.length > 1) {
      Object.defineProperty(this, 'binaryType', {
        set: () => {
          throw new Error('binaryType refused');
        },
      });
    }
  }
}

/**
 * Runs the resource's effects and the promises its stream settles: a
 * resource still loading keeps the app from being stable, so this doesn't
 * wait for that. Under fake timers, it moves them on by nothing.
 */
const settle = async (): Promise<void> => {
  for (let round = 0; round < 5; round++) {
    TestBed.tick();
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

/**
 * Moves fake timers on by `ms`, then settles.
 *
 * @param ms - How far, in milliseconds.
 */
const wait = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
};

/**
 * Gives what Angular's `ErrorHandler` is handed to the returned list.
 *
 * @returns The list.
 */
const handleErrors = (): unknown[] => {
  const handled: unknown[] = [];
  TestBed.overrideProvider(ErrorHandler, {
    useValue: {
      handleError: (error: unknown) => {
        handled.push(error);
      },
    },
  });
  return handled;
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

/** The longest delay a timer takes: a longer one overflows, and fires at once. */
const MAX_TIMER_DELAY = 2_147_483_647;

/**
 * Records the delay of every timer set from now on, and still sets it.
 *
 * @returns The delays, in the order the timers were set.
 */
const recordTimerDelays = (): (number | undefined)[] => {
  const delays: (number | undefined)[] = [];
  const setTimer = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((handler: () => void, delay?: number) => {
    delays.push(delay);
    return setTimer(handler, delay);
  });
  return delays;
};

/**
 * Asserts that every delay is a whole number of milliseconds a timer can
 * take: Lynx fires a timer with a fractional delay at once, and every
 * platform fires one past the timer range at once.
 *
 * @param delays - The delays.
 */
const expectTimerSafe = (delays: readonly (number | undefined)[]): void => {
  expect(
    delays.filter(
      (delay) =>
        !Number.isInteger(delay ?? 0) || (delay ?? 0) < 0 || (delay ?? 0) > MAX_TIMER_DELAY,
    ),
  ).toEqual([]);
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
  // Spies first: restoring one set on a fake timer after useRealTimers()
  // would put the fake back.
  vi.restoreAllMocks();
  vi.useRealTimers();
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

    // One the server closes normally with code 1000 before it opens resolves with nothing.
    const normalBeforeOpen = create('wss://example.com/c');
    await settle();
    latest().end(1000, true);
    await settle();
    expect(normalBeforeOpen.status()).toBe('resolved');
    expect(normalBeforeOpen.value()).toBeUndefined();

    // One the server closes cleanly with any other code enters error with that code.
    const refused = create('wss://example.com/d');
    await settle();
    latest().end(4000, true, 'policy');
    await settle();
    expect(refused.status()).toBe('error');
    expect(refused.error()).toEqual(new WebSocketResourceError(4000, 'policy'));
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

  it('gives onMessage the raw data of every message in order, before value() and parse', async () => {
    const seen: { data: unknown; value: unknown; event: unknown }[] = [];
    const events = create<{ seq: number }>('wss://example.com/events', {
      parse: (data) => {
        if (data === 'bad') throw new Error('unreadable');
        return JSON.parse(data as string) as { seq: number };
      },
      onMessage: (data, event) => {
        seen.push({ data, value: events.error() ? 'error' : events.value(), event: event.data });
      },
    });
    await settle();
    latest().open();
    await settle();
    for (const data of ['{"seq":1}', '{"seq":2}', 'bad', '{"seq":3}']) latest().message(data);
    expect(seen).toEqual([
      { data: '{"seq":1}', value: undefined, event: '{"seq":1}' },
      { data: '{"seq":2}', value: { seq: 1 }, event: '{"seq":2}' },
      { data: 'bad', value: { seq: 2 }, event: 'bad' },
      { data: '{"seq":3}', value: 'error', event: '{"seq":3}' },
    ]);
    await settle();
    expect(events.value()).toEqual({ seq: 3 });

    // Still called for a message parse throws on, which only parse's
    // error reflects.
    latest().message('bad');
    expect(seen.at(-1)?.data).toBe('bad');
    await settle();
    expect(events.status()).toBe('error');
  });

  it('gives what onMessage throws to the ErrorHandler, and leaves the socket and status as they were', async () => {
    const handled = handleErrors();
    const feed = create<string>('wss://example.com/feed', {
      onMessage: (data) => {
        if (data === 'boom') throw new Error('the consumer failed');
      },
    });
    await settle();
    latest().open();
    await settle();
    latest().message('boom');
    expect(handled).toEqual([new Error('the consumer failed')]);
    await settle();
    expect(feed.status()).toBe('resolved');
    expect(feed.value()).toBe('boom');
    expect(feed.readyState()).toBe(1);
    expect(latest().closedWith).toBeUndefined();
    latest().message('after');
    await settle();
    expect(feed.value()).toBe('after');
  });

  it('calls onOpen on each open: the first, reload(), a new URL and a reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const handled = handleErrors();
    const room = signal('general');
    const states: { readyState: number; status: string }[] = [];
    const opens: string[] = [];
    const chat = create(() => `wss://example.com/rooms/${room()}`, {
      onOpen: (event) => {
        opens.push(`${event.type} ${latest().url}`);
        states.push({ readyState: chat.readyState(), status: chat.status() });
        if (opens.length === 1) throw new Error('the catch-up failed');
      },
      reconnect: { backoff: () => 10 },
    });
    await settle();
    latest().open();
    expect(states).toEqual([{ readyState: 1, status: 'loading' }]);
    expect(handled).toEqual([new Error('the catch-up failed')]);
    await settle();
    expect(chat.status()).toBe('resolved');

    chat.reload();
    await settle();
    latest().open();
    room.set('random');
    await settle();
    latest().open();
    expect(opens).toEqual([
      'open wss://example.com/rooms/general',
      'open wss://example.com/rooms/general',
      'open wss://example.com/rooms/random',
    ]);

    // An effect that reads readyState() misses a socket that opens and
    // drops between two change detections; onOpen doesn't.
    const seenStates: number[] = [];
    TestBed.runInInjectionContext(() =>
      effect(() => {
        seenStates.push(chat.readyState());
      }),
    );
    await settle();
    latest().end(1006, false);
    await wait(10);
    latest().open();
    latest().end(1006, false);
    expect(opens).toHaveLength(4);
    await wait(10);
    latest().open();
    expect(opens).toHaveLength(5);
    await settle();
    expect(seenStates.filter((state) => state === 1)).toHaveLength(2);
  });

  it("doesn't reconnect without reconnect", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const chat = create('wss://example.com/chat');
    await settle();
    latest().open();
    latest().end(1006, false);
    await wait(60_000);
    expect(FakeSocket.sockets).toHaveLength(1);
    expect(chat.status()).toBe('error');
  });

  it('reconnects after backoff(attempt), counting failures before an open, and from 1 again after one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const attempts: number[] = [];
    const chat = create<string>('wss://example.com/chat', {
      reconnect: {
        backoff: (attempt) => {
          attempts.push(attempt);
          return attempt * 100;
        },
      },
    });
    await settle();
    latest().open();
    latest().message('before');
    latest().end(1006, false, 'gone');
    await settle();
    expect(chat.status()).toBe('error');
    expect(chat.error()).toEqual(new WebSocketResourceError(1006, 'gone'));
    await wait(99);
    expect(FakeSocket.sockets).toHaveLength(1);
    await wait(1);
    expect(FakeSocket.sockets).toHaveLength(2);
    expect(chat.status()).toBe('reloading');
    expect(chat.isLoading()).toBe(true);

    // A connection that fails before it opens counts too.
    latest().end(1006, false);
    await settle();
    expect(chat.status()).toBe('error');
    await wait(199);
    expect(FakeSocket.sockets).toHaveLength(2);
    await wait(1);
    expect(FakeSocket.sockets).toHaveLength(3);
    latest().end(1006, false);
    await wait(300);
    expect(FakeSocket.sockets).toHaveLength(4);
    expect(attempts).toEqual([1, 2, 3]);

    latest().open();
    await settle();
    expect(chat.status()).toBe('resolved');
    latest().message('after');
    await settle();
    expect(chat.value()).toBe('after');
    // Once it has stayed open for stableAfter (5 s by default).
    await wait(5000);
    latest().end(1006, false);
    await wait(100);
    expect(attempts).toEqual([1, 2, 3, 1]);
    expect(FakeSocket.sockets).toHaveLength(5);
    // Never more than one socket open at a time.
    expect(FakeSocket.sockets.filter((socket) => socket.readyState < 2)).toHaveLength(1);
  });

  it('reconnects as when says, by default after any close but a clean 1000', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const byDefault = create<string>('wss://example.com/a', { reconnect: { backoff: () => 10 } });
    await settle();
    latest().open();
    latest().message('last');
    latest().end(1000, true);
    await wait(10);
    expect(FakeSocket.sockets).toHaveLength(1);
    expect(byDefault.status()).toBe('resolved');
    expect(byDefault.value()).toBe('last');

    const restarting = create<string>('wss://example.com/b', { reconnect: { backoff: () => 10 } });
    await settle();
    latest().open();
    latest().end(1012, true, 'restarting');
    await settle();
    // A clean close the resource reconnects after is an error meanwhile.
    expect(restarting.status()).toBe('error');
    expect(restarting.error()).toEqual(new WebSocketResourceError(1012, 'restarting'));
    await wait(10);
    expect(latest().url).toBe('wss://example.com/b');
    expect(FakeSocket.sockets).toHaveLength(3);

    const closes: number[] = [];
    const choosy = create('wss://example.com/c', {
      reconnect: {
        backoff: () => 10,
        when: (close) => {
          closes.push(close.code);
          return close.code !== 4001;
        },
      },
    });
    await settle();
    latest().open();
    latest().end(4001, true, 'sign in again');
    await wait(10);
    expect(closes).toEqual([4001]);
    expect(FakeSocket.sockets).toHaveLength(4);
    expect(choosy.status()).toBe('error');
    expect(choosy.error()).toEqual(new WebSocketResourceError(4001, 'sign in again'));
    expect(choosy.reconnecting()).toBe(false);
    expect(choosy.attempt()).toBe(0);
  });

  it('gives up when backoff returns undefined, and counts again from 1 after', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const attempts: number[] = [];
    const chat = create('wss://example.com/chat', {
      reconnect: {
        backoff: (attempt) => {
          attempts.push(attempt);
          return attempt < 3 ? 10 : undefined;
        },
      },
    });
    await settle();
    for (let socket = 0; socket < 3; socket++) {
      latest().end(1006, false);
      await wait(10);
    }
    expect(FakeSocket.sockets).toHaveLength(3);
    expect(attempts).toEqual([1, 2, 3]);
    await wait(60_000);
    expect(FakeSocket.sockets).toHaveLength(3);
    expect(chat.status()).toBe('error');
    expect(chat.error()).toEqual(new WebSocketResourceError(1006, ''));

    chat.reload();
    await settle();
    latest().end(1006, false);
    await wait(10);
    expect(attempts).toEqual([1, 2, 3, 1]);
    expect(FakeSocket.sockets).toHaveLength(5);
  });

  it('cancels a waiting reconnect for destroy(), its injector, reload() and a new URL', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reconnect = { backoff: () => 100 };

    const destroyed = create('wss://example.com/destroyed', { reconnect });
    await settle();
    latest().end(1006, false);
    await settle();
    destroyed.destroy();
    await wait(100);
    expect(FakeSocket.sockets).toHaveLength(1);

    const injector = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
    // Angular's EnvironmentInjector implements Injector rather than extending it.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- It's the injector Angular gives for this.
    webSocketResource('wss://example.com/injector', { injector, reconnect });
    await settle();
    latest().end(1006, false);
    await settle();
    injector.destroy();
    await wait(100);
    expect(FakeSocket.sockets).toHaveLength(2);

    const reloaded = create('wss://example.com/reloaded', { reconnect });
    await settle();
    latest().end(1006, false);
    await settle();
    reloaded.reload();
    await settle();
    expect(FakeSocket.sockets).toHaveLength(4);
    latest().open();
    await wait(100);
    expect(FakeSocket.sockets).toHaveLength(4);
    expect(reloaded.status()).toBe('resolved');

    const room = signal<string | undefined>('general');
    const moved = create(
      () => {
        const name = room();
        return name ? `wss://example.com/rooms/${name}` : undefined;
      },
      { reconnect },
    );
    await settle();
    latest().end(1006, false);
    await settle();
    room.set('random');
    await settle();
    expect(FakeSocket.sockets).toHaveLength(6);
    latest().end(1006, false);
    await settle();
    room.set(undefined);
    await wait(100);
    expect(FakeSocket.sockets).toHaveLength(6);
    expect(moved.status()).toBe('idle');
  });

  it('gives a when or backoff that throws to the ErrorHandler, and gives up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const handled = handleErrors();
    const chat = create('wss://example.com/chat', {
      reconnect: {
        backoff: () => {
          throw new Error('no backoff');
        },
      },
    });
    await settle();
    latest().end(1006, false);
    await wait(60_000);
    expect(handled).toEqual([new Error('no backoff')]);
    expect(FakeSocket.sockets).toHaveLength(1);
    expect(chat.status()).toBe('error');
  });

  it('is never reconnecting, at attempt 0, without reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const chat = create('wss://example.com/chat');
    expect(chat.reconnecting()).toBe(false);
    expect(chat.attempt()).toBe(0);
    await settle();
    latest().open();
    latest().end(1006, false);
    await wait(60_000);
    expect(chat.reconnecting()).toBe(false);
    expect(chat.attempt()).toBe(0);
  });

  it('is reconnecting from a retry being scheduled, through its attempt, until a socket opens', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const given: number[] = [];
    const chat = create('wss://example.com/chat', {
      reconnect: {
        backoff: (attempt) => {
          given.push(attempt);
          return 100;
        },
      },
    });
    await settle();
    latest().open();
    await settle();
    expect([chat.reconnecting(), chat.attempt()]).toEqual([false, 0]);

    latest().end(1006, false);
    expect([chat.reconnecting(), chat.attempt()]).toEqual([true, 1]);
    await wait(100);
    expect(chat.status()).toBe('reloading');
    expect([chat.reconnecting(), chat.attempt()]).toEqual([true, 1]);

    latest().end(1006, false);
    expect([chat.reconnecting(), chat.attempt()]).toEqual([true, 2]);
    await wait(100);
    expect([chat.reconnecting(), chat.attempt()]).toEqual([true, 2]);
    expect(given).toEqual([1, 2]);

    // Already settled by the time onOpen runs.
    const states: [boolean, number][] = [];
    latest().onopen = ((handler) => (event: { type: string }) => {
      handler?.(event);
      states.push([chat.reconnecting(), chat.attempt()]);
    })(latest().onopen);
    latest().open();
    expect(states).toEqual([[false, 0]]);
    expect([chat.reconnecting(), chat.attempt()]).toEqual([false, 0]);
  });

  it('stops reconnecting when backoff gives up, or when or backoff throws', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    handleErrors();
    const givingUp = create('wss://example.com/a', {
      reconnect: { backoff: (attempt) => (attempt < 2 ? 10 : undefined) },
    });
    await settle();
    latest().end(1006, false);
    expect([givingUp.reconnecting(), givingUp.attempt()]).toEqual([true, 1]);
    await wait(10);
    latest().end(1006, false);
    expect([givingUp.reconnecting(), givingUp.attempt()]).toEqual([false, 0]);

    // A retry whose own close when turns down.
    let again = true;
    const declining = create('wss://example.com/b', {
      reconnect: { backoff: () => 10, when: () => again },
    });
    await settle();
    latest().end(1006, false);
    await wait(10);
    expect([declining.reconnecting(), declining.attempt()]).toEqual([true, 1]);
    again = false;
    latest().end(1006, false);
    expect([declining.reconnecting(), declining.attempt()]).toEqual([false, 0]);

    let whenThrows = false;
    const throwing = create('wss://example.com/c', {
      reconnect: {
        backoff: (attempt) => {
          if (attempt > 1) throw new Error('no backoff');
          return 10;
        },
        when: () => {
          if (whenThrows) throw new Error('no answer');
          return true;
        },
      },
    });
    await settle();
    latest().end(1006, false);
    await wait(10);
    latest().end(1006, false);
    expect([throwing.reconnecting(), throwing.attempt()]).toEqual([false, 0]);
    await settle();
    expect(throwing.reload()).toBe(true);
    await settle();
    expect(FakeSocket.sockets.at(-1)?.url).toBe('wss://example.com/c');
    expect(FakeSocket.sockets.at(-1)?.readyState).toBe(0);
    whenThrows = true;
    latest().end(1006, false);
    expect([throwing.reconnecting(), throwing.attempt()]).toEqual([false, 0]);
  });

  it('stops reconnecting for reload(), a new URL, destroy() and its injector', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reconnect = { backoff: () => 100 };

    const reloaded = create('wss://example.com/reloaded', { reconnect });
    await settle();
    latest().end(1006, false);
    expect(reloaded.reconnecting()).toBe(true);
    await settle();
    expect(reloaded.reload()).toBe(true);
    await settle();
    expect([reloaded.reconnecting(), reloaded.attempt()]).toEqual([false, 0]);
    // A failure after it starts from 1 again.
    latest().end(1006, false);
    expect([reloaded.reconnecting(), reloaded.attempt()]).toEqual([true, 1]);

    const room = signal<string | undefined>('general');
    const moved = create(
      () => {
        const name = room();
        return name ? `wss://example.com/rooms/${name}` : undefined;
      },
      { reconnect },
    );
    await settle();
    latest().end(1006, false);
    await wait(100);
    // While the retry itself connects.
    expect([moved.reconnecting(), moved.attempt()]).toEqual([true, 1]);
    room.set('random');
    await settle();
    expect([moved.reconnecting(), moved.attempt()]).toEqual([false, 0]);
    latest().end(1006, false);
    expect(moved.reconnecting()).toBe(true);
    room.set(undefined);
    await settle();
    expect([moved.reconnecting(), moved.attempt()]).toEqual([false, 0]);

    const destroyed = create('wss://example.com/destroyed', { reconnect });
    await settle();
    latest().end(1006, false);
    expect(destroyed.reconnecting()).toBe(true);
    destroyed.destroy();
    expect([destroyed.reconnecting(), destroyed.attempt()]).toEqual([false, 0]);

    const injector = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
    // Angular's EnvironmentInjector implements Injector rather than extending it.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- It's the injector Angular gives for this.
    const owned = webSocketResource('wss://example.com/injector', { injector, reconnect });
    await settle();
    latest().end(1006, false);
    expect(owned.reconnecting()).toBe(true);
    injector.destroy();
    expect([owned.reconnecting(), owned.attempt()]).toEqual([false, 0]);
  });

  it('uses exponentialBackoff() by default', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    create('wss://example.com/chat', { reconnect: {} });
    await settle();
    latest().end(1006, false);
    await wait(499);
    expect(FakeSocket.sockets).toHaveLength(1);
    await wait(1);
    expect(FakeSocket.sockets).toHaveLength(2);
  });

  it('makes a close without a code or reason, as some polyfills send, a 1006 error', async () => {
    const feed = create('wss://example.com/feed');
    await settle();
    const socket = latest();
    socket.readyState = 3;
    socket.onclose?.({ wasClean: false } as unknown as FakeCloseEvent);
    await settle();
    expect(feed.status()).toBe('error');
    const error = feed.error();
    expect(error).toBeInstanceOf(WebSocketResourceError);
    expect(error).toMatchObject({ code: 1006, reason: '' });
  });

  it('throws outside an injection context without an injector', () => {
    expect(() => webSocketResource('wss://example.com/chat')).toThrow(/injection context/);
  });

  it('ignores late events on an aborted socket after a URL change or destroy()', async () => {
    const seen: unknown[] = [];
    let opens = 0;
    const room = signal('general');
    const chat = create(() => `wss://example.com/rooms/${room()}`, {
      onMessage: (data) => {
        seen.push(data);
      },
      onOpen: () => {
        opens += 1;
      },
      reconnect: { backoff: () => 100 },
    });
    await settle();
    const first = latest();
    room.set('random');
    await settle();
    const second = latest();

    // Events arriving on the superseded socket before its close completes must be ignored.
    first.open('chat');
    first.message('stale');
    expect(opens).toBe(0);
    expect(seen).toEqual([]);
    expect(chat.value()).toBeUndefined();
    expect(chat.protocol()).toBe('');

    second.open();
    await settle();
    expect(opens).toBe(1);
    second.message('fresh');
    expect(seen).toEqual(['fresh']);
    expect(chat.value()).toBe('fresh');

    // Also ignores events arriving after destroy().
    chat.destroy();
    second.message('after-destroy');
    expect(seen).toEqual(['fresh']);
  });

  it('throws InvalidStateError when send() is called while connecting, closed, or dropped', async () => {
    const chat = create('wss://example.com/chat');
    await settle();
    expect(() => {
      chat.send('early');
    }).toThrow(expect.objectContaining({ name: 'InvalidStateError' }));

    latest().open();
    chat.send('ok');
    expect(latest().sent).toEqual(['ok']);

    latest().end(1000, true);
    await settle();
    expect(() => {
      chat.send('after-clean-close');
    }).toThrow(expect.objectContaining({ name: 'InvalidStateError' }));

    chat.reload();
    await settle();
    latest().open();
    latest().end(1006, false);
    await settle();
    expect(() => {
      chat.send('after-drop');
    }).toThrow(expect.objectContaining({ name: 'InvalidStateError' }));
  });

  it('clears reconnecting() and attempt() if URL changes, becomes undefined, or destroys right as retry fires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reconnect = { backoff: () => 100 };

    const room = signal<string | undefined>('general');
    const moved = create(
      () => {
        const name = room();
        return name ? `wss://example.com/rooms/${name}` : undefined;
      },
      { reconnect },
    );
    await settle();
    latest().end(1006, false);
    expect([moved.reconnecting(), moved.attempt()]).toEqual([true, 1]);
    // Timer fires (calls reload()) right before URL changes and Angular flushes effects.
    await vi.advanceTimersByTimeAsync(100);
    room.set('random');
    await settle();
    expect([moved.reconnecting(), moved.attempt()]).toEqual([false, 0]);
    expect(latest().url).toBe('wss://example.com/rooms/random');

    latest().end(1006, false);
    expect([moved.reconnecting(), moved.attempt()]).toEqual([true, 1]);
    await vi.advanceTimersByTimeAsync(100);
    room.set(undefined);
    await settle();
    expect([moved.reconnecting(), moved.attempt()]).toEqual([false, 0]);
    expect(moved.status()).toBe('idle');

    const destroyed = create('wss://example.com/destroyed', { reconnect });
    await settle();
    latest().end(1006, false);
    expect([destroyed.reconnecting(), destroyed.attempt()]).toEqual([true, 1]);
    await vi.advanceTimersByTimeAsync(100);
    destroyed.destroy();
    await settle();
    expect([destroyed.reconnecting(), destroyed.attempt()]).toEqual([false, 0]);

    const injector = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
    // Angular's EnvironmentInjector implements Injector rather than extending it.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- It's the injector Angular gives for this.
    const owned = webSocketResource('wss://example.com/injector', { injector, reconnect });
    await settle();
    latest().end(1006, false);
    expect([owned.reconnecting(), owned.attempt()]).toEqual([true, 1]);
    await vi.advanceTimersByTimeAsync(100);
    injector.destroy();
    await settle();
    expect([owned.reconnecting(), owned.attempt()]).toEqual([false, 0]);
  });

  it('gives invalid backoff delays (NaN, negative, Infinity) to ErrorHandler and stops retrying', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const handled = handleErrors();
    for (const badDelay of [Number.NaN, -10, Number.POSITIVE_INFINITY]) {
      const countBefore = FakeSocket.sockets.length;
      const chat = create('wss://example.com/bad-backoff', {
        reconnect: { backoff: () => badDelay },
      });
      await settle();
      latest().end(1006, false);
      await wait(100);
      expect(chat.reconnecting()).toBe(false);
      expect(chat.attempt()).toBe(0);
      expect(chat.status()).toBe('error');
      expect(FakeSocket.sockets).toHaveLength(countBefore + 1);
    }
    expect(handled).toHaveLength(3);
    for (const error of handled) expect(error).toBeInstanceOf(RangeError);
  });

  it('exposes the negotiated subprotocol() and resets it on close, URL change, and destroy()', async () => {
    let seenInOnOpen = '';
    const room = signal('general');
    const chat = create(() => `wss://example.com/rooms/${room()}`, {
      protocols: ['v2', 'v1'],
      onOpen: () => {
        seenInOnOpen = chat.protocol();
      },
    });
    expect(chat.protocol()).toBe('');
    await settle();
    latest().open('v2');
    expect(seenInOnOpen).toBe('v2');
    expect(chat.protocol()).toBe('v2');

    room.set('random');
    await settle();
    expect(chat.protocol()).toBe('');
    latest().open('v1');
    expect(chat.protocol()).toBe('v1');

    latest().end(1000, true);
    await settle();
    expect(chat.protocol()).toBe('');

    chat.reload();
    await settle();
    latest().open('v2');
    expect(chat.protocol()).toBe('v2');
    chat.destroy();
    expect(chat.protocol()).toBe('');
  });

  it('closes the socket and enters error if setting binaryType throws', async () => {
    /** A fake socket whose `binaryType` setter refuses assignment. */
    class ThrowingSocket extends FakeSocket {
      /**
       * Makes `binaryType` throw on assignment.
       *
       * @param url - The URL.
       * @param protocols - The subprotocols.
       */
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols);
        Object.defineProperty(this, 'binaryType', {
          set: () => {
            throw new Error('unsupported binaryType');
          },
        });
      }
    }
    vi.stubGlobal('WebSocket', ThrowingSocket);
    const chat = create('wss://example.com/binary', { binaryType: 'arraybuffer' });
    await settle();
    expect(latest().closedWith).toBe(1000);
    expect(chat.readyState()).toBe(3);
    expect(chat.status()).toBe('error');
    expect(chat.error()?.message).toBe('unsupported binaryType');
  });
});

describe('reconnecting, and the URL turning undefined', () => {
  it('stops a second retry when the URL turns undefined while it waits, after a first retry opened', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const room = signal<string | undefined>('a');
    const feed = create(
      () => {
        const name = room();
        return name ? `wss://example.com/${name}` : undefined;
      },
      { reconnect: { backoff: () => 100 } },
    );
    await settle();
    latest().open();
    latest().end(1006, false);
    await wait(100);
    latest().open();
    await settle();
    latest().end(1006, false);
    await settle();
    expect(feed.reconnecting()).toBe(true);
    room.set(undefined);
    await settle();
    expect(feed.status()).toBe('idle');
    expect(feed.reconnecting()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await wait(60_000);
    expect(FakeSocket.sockets).toHaveLength(2);
  });
});

describe('reconnecting after a socket that closes straight after it opens', () => {
  it('keeps counting attempts, so the backoff grows, when each socket closes at once, as for an auth close', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const attempts: number[] = [];
    const chat = create('wss://example.com/chat', {
      reconnect: {
        backoff: (attempt) => {
          attempts.push(attempt);
          return 100;
        },
      },
    });
    await settle();
    for (let socket = 0; socket < 4; socket++) {
      latest().open();
      await settle();
      expect(chat.reconnecting()).toBe(false);
      expect(chat.attempt()).toBe(0);
      latest().end(4001, true, 'unauthorized');
      await settle();
      expect(chat.attempt()).toBe(socket + 1);
      await wait(100);
    }
    expect(attempts).toEqual([1, 2, 3, 4]);
  });

  it('counts from 1 again once a socket has stayed open for 5 s, by default', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const attempts: number[] = [];
    create('wss://example.com/chat', {
      reconnect: {
        backoff: (attempt) => {
          attempts.push(attempt);
          return 100;
        },
      },
    });
    await settle();
    latest().end(1006, false);
    await wait(100);
    latest().open();
    await wait(4999);
    latest().end(1006, false);
    await wait(100);
    expect(attempts).toEqual([1, 2]);
    latest().open();
    await wait(5000);
    latest().end(1006, false);
    await wait(100);
    expect(attempts).toEqual([1, 2, 1]);
  });

  it("doesn't count a socket that closed as stable while the next try waits longer than stableAfter", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const attempts: number[] = [];
    create('wss://example.com/chat', {
      reconnect: {
        backoff: (attempt) => {
          attempts.push(attempt);
          return 6000;
        },
      },
    });
    await settle();
    latest().end(1006, false);
    await wait(6000);
    latest().open();
    latest().end(4001, true, 'unauthorized');
    // The wait outlasts the 5 s the socket would have had to stay open.
    await wait(6000);
    latest().end(1006, false);
    await settle();
    expect(attempts).toEqual([1, 2, 3]);
  });

  it('counts from 1 again after reconnect.stableAfter, when given', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const attempts: number[] = [];
    const delays = recordTimerDelays();
    create('wss://example.com/chat', {
      reconnect: {
        stableAfter: 999.5,
        backoff: (attempt) => {
          attempts.push(attempt);
          return 100;
        },
      },
    });
    await settle();
    latest().end(1006, false);
    await wait(100);
    latest().open();
    await wait(999);
    latest().end(1006, false);
    await wait(100);
    latest().open();
    await wait(1000);
    latest().end(1006, false);
    await wait(100);
    expect(attempts).toEqual([1, 2, 1]);
    expect(delays).toContain(1000);
    expectTimerSafe(delays);
  });

  it('refuses a stableAfter that is not a non-negative finite number', () => {
    for (const stableAfter of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => create('wss://example.com/chat', { reconnect: { stableAfter } })).toThrow(
        RangeError,
      );
    }
  });
});

describe('connectTimeout', () => {
  it('ends a socket that has not opened within connectTimeout as a 1006 failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const feed = create('wss://example.com/feed', { connectTimeout: 2000 });
    await settle();
    await wait(1999);
    expect(feed.status()).toBe('loading');
    expect(feed.readyState()).toBe(0);
    await wait(1);
    expect(feed.status()).toBe('error');
    expect(feed.error()).toEqual(new WebSocketResourceError(1006, 'connect timeout'));
    expect(feed.error()?.message).toBe('The WebSocket closed with code 1006: connect timeout.');
    expect(feed.readyState()).toBe(3);
    expect(latest().closedWith).toBe(1000);
  });

  it('gives reconnect.when the timeout as an unclean 1006 close, and reconnects after it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closes: unknown[] = [];
    const feed = create('wss://example.com/feed', {
      connectTimeout: 2000,
      reconnect: {
        backoff: () => 100,
        when: (close) => {
          closes.push({ code: close.code, reason: close.reason, wasClean: close.wasClean });
          return true;
        },
      },
    });
    await settle();
    await wait(2000);
    expect(closes).toEqual([{ code: 1006, reason: 'connect timeout', wasClean: false }]);
    expect(feed.reconnecting()).toBe(true);
    expect(feed.attempt()).toBe(1);
    await wait(100);
    expect(FakeSocket.sockets).toHaveLength(2);
    latest().open();
    await settle();
    expect(feed.status()).toBe('resolved');
  });

  it('gives up on a handshake after 10 s by default', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const feed = create('wss://example.com/feed');
    await settle();
    await wait(9999);
    expect(feed.status()).toBe('loading');
    await wait(1);
    expect(feed.error()).toEqual(new WebSocketResourceError(1006, 'connect timeout'));
  });

  it('waits as long as the platform does with connectTimeout: false', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const feed = create('wss://example.com/feed', { connectTimeout: false });
    await settle();
    await wait(600_000);
    expect(feed.status()).toBe('loading');
    expect(feed.readyState()).toBe(0);
  });

  it('stops the timeout once the socket opens, fails, or the app closes it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const opens = create('wss://example.com/opens', { connectTimeout: 2000 });
    await settle();
    await wait(1999);
    latest().open();
    await wait(60_000);
    expect(opens.status()).toBe('resolved');
    expect(latest().closedWith).toBeUndefined();

    const fails = create('wss://example.com/fails', { connectTimeout: 2000 });
    await settle();
    latest().end(1006, false, 'refused');
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    await wait(60_000);
    expect(fails.error()).toEqual(new WebSocketResourceError(1006, 'refused'));

    const room = signal('a');
    const moved = create(() => `wss://example.com/${room()}`, {
      connectTimeout: 2000,
      reconnect: { backoff: () => 100 },
    });
    await settle();
    await wait(1000);
    room.set('b');
    await settle();
    // Just past the old socket's timeout, before any retry it might have
    // scheduled could fire: only the new socket's timer is left.
    await wait(1050);
    expect(vi.getTimerCount()).toBe(1);
    expect(moved.status()).toBe('loading');
    expect(moved.reconnecting()).toBe(false);
    expect(latest().url).toBe('wss://example.com/b');
  });

  it('ends a timed-out socket and reconnects even when its close() throws while connecting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('WebSocket', CloseThrowsWhileConnectingSocket);
    const handled = handleErrors();
    const feed = create('wss://example.com/feed', {
      connectTimeout: 2000,
      reconnect: { backoff: () => 100 },
    });
    await settle();
    await wait(2000);
    expect(feed.status()).toBe('error');
    expect(feed.error()).toEqual(new WebSocketResourceError(1006, 'connect timeout'));
    expect(feed.readyState()).toBe(3);
    expect(feed.reconnecting()).toBe(true);
    expect(handled).toEqual([new Error('close() while connecting')]);
    await wait(100);
    expect(FakeSocket.sockets).toHaveLength(2);
    latest().open();
    await settle();
    expect(feed.status()).toBe('resolved');
  });

  it('gives what close() throws, as the app closes a connecting socket, to the ErrorHandler', async () => {
    vi.stubGlobal('WebSocket', CloseThrowsWhileConnectingSocket);
    const handled = handleErrors();
    const room = signal('a');
    const moved = create(() => `wss://example.com/${room()}`);
    await settle();
    room.set('b');
    await settle();
    expect(latest().url).toBe('wss://example.com/b');
    expect(moved.status()).toBe('loading');
    moved.destroy();
    await settle();
    expect(handled).toEqual([
      new Error('close() while connecting'),
      new Error('close() while connecting'),
    ]);
    expect(moved.readyState()).toBe(3);
  });

  it('ignores what a socket it timed out does after', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let opens = 0;
    const feed = create('wss://example.com/feed', {
      connectTimeout: 2000,
      onOpen: () => {
        opens += 1;
      },
    });
    await settle();
    await wait(2000);
    const timedOut = latest();
    timedOut.open();
    timedOut.end(1011, true, 'late');
    await settle();
    expect(opens).toBe(0);
    expect(feed.error()).toEqual(new WebSocketResourceError(1006, 'connect timeout'));
    expect(feed.readyState()).toBe(3);
  });

  it('rounds a fractional connectTimeout up to whole milliseconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const delays = recordTimerDelays();
    create('wss://example.com/feed', { connectTimeout: 2500.5 });
    await settle();
    expect(delays).toContain(2501);
    expectTimerSafe(delays);
  });

  it('refuses a connectTimeout that is not a positive finite number', () => {
    for (const connectTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => create('wss://example.com/feed', { connectTimeout })).toThrow(RangeError);
    }
  });

  it('leaves no timer behind once destroyed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const connecting = create('wss://example.com/connecting', { reconnect: {} });
    await settle();
    connecting.destroy();
    await settle();
    expect(vi.getTimerCount()).toBe(0);

    const unstable = create('wss://example.com/unstable', { reconnect: { backoff: () => 100 } });
    await settle();
    latest().end(1006, false);
    await wait(100);
    latest().open();
    await settle();
    unstable.destroy();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
  });
});

/**
 * Freezes the app's JS thread, as iOS does to an app in the background: the
 * wall clock moves on by `ms`, and no timer runs. Timers that came due
 * meanwhile fire on the next turn, ahead of the socket events the platform
 * queued. Needs fake timers that fake `Date`.
 *
 * @param ms - How long the thread stays frozen, in milliseconds.
 */
const freeze = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

/**
 * Queues `deliver` behind every timer due at `ms` from now: as the socket
 * event a platform queued while the thread was frozen, which runs after the
 * timers that came due meanwhile.
 *
 * @param ms - When, in milliseconds, matching the timer it must follow.
 * @param deliver - The event.
 */
const queueBehindTimers = (ms: number, deliver: () => void): void => {
  setTimeout(deliver, ms);
};

describe('connectTimeout across a frozen JS thread (iOS suspending the app)', () => {
  it('lets a handshake that completed while the thread was frozen open, rather than timing it out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const closes: unknown[] = [];
    let opens = 0;
    const feed = create('wss://example.com/feed', {
      connectTimeout: 10_000,
      onOpen: () => {
        opens += 1;
      },
      reconnect: {
        backoff: () => 1000,
        when: (close) => {
          closes.push({ code: close.code, reason: close.reason });
          return true;
        },
      },
    });
    await settle();
    const socket = latest();
    // The handshake completes while frozen; the platform queues the open
    // behind the connect timer, which comes due during the freeze.
    queueBehindTimers(10_000, () => {
      socket.open();
    });
    freeze(60_000);
    await wait(10_000);
    expect(socket.closedWith).toBeUndefined();
    expect(closes).toEqual([]);
    expect(opens).toBe(1);
    expect(feed.status()).toBe('resolved');
    expect(feed.readyState()).toBe(1);
    expect(FakeSocket.sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times a handshake still not open a second after the thread thaws out, as a 1006 failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const feed = create('wss://example.com/feed', {
      connectTimeout: 10_000,
      reconnect: { backoff: () => 100 },
    });
    await settle();
    const socket = latest();
    freeze(60_000);
    await wait(10_000);
    expect(feed.status()).toBe('loading');
    expect(socket.closedWith).toBeUndefined();
    await wait(999);
    expect(feed.status()).toBe('loading');
    await wait(1);
    expect(feed.error()).toEqual(new WebSocketResourceError(1006, 'connect timeout'));
    expect(socket.closedWith).toBe(1000);
    expect(feed.reconnecting()).toBe(true);
  });

  it('waits again for a thread frozen a second time before the open it queued is seen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const feed = create('wss://example.com/feed', { connectTimeout: 10_000 });
    await settle();
    const socket = latest();
    freeze(60_000);
    await wait(10_000);
    queueBehindTimers(1000, () => {
      socket.open();
    });
    freeze(30_000);
    await wait(1000);
    expect(socket.closedWith).toBeUndefined();
    expect(feed.status()).toBe('resolved');
  });

  it('times out at once a timer up to a second late, as a busy thread delays one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const feed = create('wss://example.com/feed', { connectTimeout: 10_000 });
    await settle();
    freeze(1000);
    await wait(10_000);
    expect(feed.error()).toEqual(new WebSocketResourceError(1006, 'connect timeout'));
    expect(latest().closedWith).toBe(1000);
  });
});

/** A promise and the functions that settle it, for a hook the test answers. */
interface Deferred<T> {
  readonly promise: Promise<T>;
  /**
   * Fulfils the promise.
   *
   * @param value - With what.
   */
  resolve(value: T): void;
  /**
   * Rejects the promise.
   *
   * @param reason - With what.
   */
  reject(reason: unknown): void;
}

/**
 * Makes a promise the test settles.
 *
 * @returns It, with its resolve and reject.
 */
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((settleWith, failWith) => {
    resolve = settleWith;
    reject = failWith;
  });
  return { promise, resolve, reject };
};

/** What a test keeps of each context `beforeConnect` was given. */
interface SeenContext {
  readonly url: string;
  readonly attempt: number;
  readonly lastClose: { code: number; reason: string } | undefined;
}

/**
 * Keeps the parts of a context a test compares.
 *
 * @param context - The context.
 * @returns Its URL, attempt and last close.
 */
const seen = (context: WebSocketConnectContext): SeenContext => ({
  url: String(context.url),
  attempt: context.attempt,
  lastClose: context.lastClose
    ? { code: context.lastClose.code, reason: context.lastClose.reason }
    : undefined,
});

/**
 * Adds a one-time ticket to a URL's query, as better-auth-native's sockets
 * take it.
 *
 * @param url - The URL.
 * @param ticket - The ticket.
 * @returns The URL with `?ticket=`.
 */
const withTicket = (url: string | URL, ticket: string): string => {
  const next = new URL(url);
  next.searchParams.set('ticket', ticket);
  return next.href;
};

/** The error better-auth-native's `ticket()` rejects with once signed out. */
class SessionClosedError extends Error {
  override readonly name = 'SessionClosedError';

  /** Makes it, with better-auth-native's message. */
  constructor() {
    super('This session has been closed.');
  }
}

describe('beforeConnect', () => {
  it('connects to the URL and protocols it returns, and makes no socket until it settles', async () => {
    const answer = deferred<WebSocketConnectTarget>();
    const feed = create('wss://example.com/live', {
      protocols: ['app.v1'],
      beforeConnect: () => answer.promise,
    });
    await settle();
    expect(FakeSocket.sockets).toHaveLength(0);
    expect(feed.status()).toBe('loading');
    expect(feed.readyState()).toBe(3);
    expect(() => {
      feed.send('early');
    }).toThrow(expect.objectContaining({ name: 'InvalidStateError' }));
    answer.resolve({ url: 'wss://example.com/live?ticket=t1', protocols: ['app.v2'] });
    await settle();
    expect(FakeSocket.sockets).toHaveLength(1);
    expect(latest().url).toBe('wss://example.com/live?ticket=t1');
    expect(latest().protocols).toEqual(['app.v2']);
    latest().open();
    await settle();
    expect(feed.status()).toBe('resolved');
  });

  it("uses the resource's own URL and protocols for what it leaves out, and may answer synchronously", async () => {
    create('wss://example.com/a', { protocols: ['app.v1'], beforeConnect: () => ({}) });
    await settle();
    expect(latest().url).toBe('wss://example.com/a');
    expect(latest().protocols).toEqual(['app.v1']);

    create('wss://example.com/b', {
      protocols: ['app.v1'],
      beforeConnect: ({ url }) => ({ url: withTicket(url, 't') }),
    });
    await settle();
    expect(latest().url).toBe('wss://example.com/b?ticket=t');
    expect(latest().protocols).toEqual(['app.v1']);
  });

  it('is given the reactive URL, the attempt, and the close that led to a retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const contexts: SeenContext[] = [];
    const room = signal('general');
    const feed = create(() => `wss://example.com/rooms/${room()}`, {
      beforeConnect: (context) => {
        contexts.push(seen(context));
        return { url: withTicket(context.url, String(contexts.length)) };
      },
      reconnect: { backoff: () => 100 },
    });
    await settle();
    latest().open();
    latest().end(4001, true, 'unauthorized');
    await wait(100);
    latest().end(1006, false);
    await wait(100);
    latest().open();
    await settle();
    feed.reload();
    await settle();
    room.set('random');
    await settle();
    expect(contexts).toEqual([
      { url: 'wss://example.com/rooms/general', attempt: 0, lastClose: undefined },
      {
        url: 'wss://example.com/rooms/general',
        attempt: 1,
        lastClose: { code: 4001, reason: 'unauthorized' },
      },
      { url: 'wss://example.com/rooms/general', attempt: 2, lastClose: { code: 1006, reason: '' } },
      { url: 'wss://example.com/rooms/general', attempt: 0, lastClose: undefined },
      { url: 'wss://example.com/rooms/random', attempt: 0, lastClose: undefined },
    ]);
  });

  it('is asked again before every connect, so a refused ticket is never used twice', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let issued = 0;
    create('wss://example.com/live', {
      beforeConnect: ({ url }) => {
        issued += 1;
        return { url: withTicket(url, `ticket-${String(issued)}`) };
      },
      reconnect: { backoff: () => 100 },
    });
    await settle();
    // A refused ticket fails the handshake: an HTTP 401 reaches the client as a 1006 close.
    latest().end(1006, false);
    await wait(100);
    latest().end(1006, false);
    await wait(100);
    latest().open();
    await settle();
    expect(FakeSocket.sockets.map((socket) => socket.url)).toEqual([
      'wss://example.com/live?ticket=ticket-1',
      'wss://example.com/live?ticket=ticket-2',
      'wss://example.com/live?ticket=ticket-3',
    ]);
  });

  it('keeps the backoff growing when it rewrites the URL and each socket is refused', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const attempts: number[] = [];
    const feed = create('wss://example.com/live', {
      beforeConnect: ({ url, attempt }) => ({ url: withTicket(url, String(attempt)) }),
      reconnect: {
        backoff: (attempt) => {
          attempts.push(attempt);
          return 100;
        },
      },
    });
    await settle();
    for (let retry = 0; retry < 3; retry++) {
      latest().open();
      latest().end(4001, true, 'unauthorized');
      await wait(100);
    }
    expect(attempts).toEqual([1, 2, 3]);
    expect(feed.attempt()).toBe(3);
  });

  it('retries a hook that rejects with the backoff, as a failed attempt, with what it threw as error()', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const offline = new TypeError('Network request failed');
    const contexts: SeenContext[] = [];
    const attempts: number[] = [];
    const whens: unknown[] = [];
    const feed = create('wss://example.com/live', {
      beforeConnect: (context) => {
        contexts.push(seen(context));
        return contexts.length === 1 ? Promise.reject(offline) : {};
      },
      reconnect: {
        backoff: (attempt) => {
          attempts.push(attempt);
          return 100;
        },
        when: (close) => {
          whens.push(close);
          return true;
        },
      },
    });
    await settle();
    expect(feed.status()).toBe('error');
    expect(feed.error()).toBe(offline);
    expect(feed.reconnecting()).toBe(true);
    expect(feed.attempt()).toBe(1);
    expect(FakeSocket.sockets).toHaveLength(0);
    await wait(100);
    expect(FakeSocket.sockets).toHaveLength(1);
    latest().open();
    await settle();
    expect(feed.status()).toBe('resolved');
    expect(attempts).toEqual([1]);
    expect(whens).toEqual([]);
    expect(contexts).toEqual([
      { url: 'wss://example.com/live', attempt: 0, lastClose: undefined },
      { url: 'wss://example.com/live', attempt: 1, lastClose: undefined },
    ]);
  });

  it('retries a hook that throws synchronously as one that rejects', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let calls = 0;
    const feed = create('wss://example.com/live', {
      beforeConnect: () => {
        calls += 1;
        if (calls === 1) throw new Error('no ticket yet');
        return {};
      },
      reconnect: { backoff: () => 100 },
    });
    await settle();
    expect(feed.error()).toEqual(new Error('no ticket yet'));
    expect(feed.reconnecting()).toBe(true);
    await wait(100);
    expect(FakeSocket.sockets).toHaveLength(1);
  });

  it('makes what a hook throws that is not an Error into one', async () => {
    const feed = create('wss://example.com/live', {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a hook that rejects with a string, as some fetch wrappers do
      beforeConnect: () => Promise.reject('no ticket'),
    });
    await settle();
    expect(feed.error()).toEqual(new Error('no ticket'));
  });

  it('leaves a hook that rejects without reconnect in its error state, and asks no backoff', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let calls = 0;
    const feed = create('wss://example.com/live', {
      beforeConnect: () => {
        calls += 1;
        return Promise.reject(new Error('offline'));
      },
    });
    await settle();
    await wait(60_000);
    expect(feed.status()).toBe('error');
    expect(feed.reconnecting()).toBe(false);
    expect(calls).toBe(1);
  });

  it('stops for a StopConnectingError: no retry, until reload() or a new URL asks again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const contexts: SeenContext[] = [];
    let signedIn = false;
    const room = signal('general');
    const feed = create(() => `wss://example.com/rooms/${room()}`, {
      beforeConnect: (context) => {
        contexts.push(seen(context));
        if (!signedIn) throw new StopConnectingError(new SessionClosedError());
        return {};
      },
      reconnect: { backoff: () => 100 },
    });
    await settle();
    expect(feed.status()).toBe('error');
    expect(feed.error()).toBeInstanceOf(StopConnectingError);
    expect(feed.error()?.cause).toEqual(new SessionClosedError());
    expect(feed.reconnecting()).toBe(false);
    expect(feed.attempt()).toBe(0);
    await wait(60_000);
    expect(contexts).toHaveLength(1);
    expect(FakeSocket.sockets).toHaveLength(0);

    signedIn = true;
    feed.reload();
    await settle();
    expect(FakeSocket.sockets).toHaveLength(1);
    signedIn = false;
    room.set('random');
    await settle();
    expect(contexts.map((context) => context.attempt)).toEqual([0, 0, 0]);
    expect(feed.error()).toBeInstanceOf(StopConnectingError);
  });

  it('ends a retry under way when the hook stops it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let signedIn = true;
    let calls = 0;
    const feed = create('wss://example.com/live', {
      beforeConnect: () => {
        calls += 1;
        if (!signedIn) return Promise.reject(new StopConnectingError(new SessionClosedError()));
        return {};
      },
      reconnect: { backoff: () => 100 },
    });
    await settle();
    latest().open();
    signedIn = false;
    latest().end(1006, false);
    await settle();
    expect(feed.reconnecting()).toBe(true);
    await wait(100);
    expect(calls).toBe(2);
    expect(feed.reconnecting()).toBe(false);
    expect(feed.attempt()).toBe(0);
    expect(feed.error()).toBeInstanceOf(StopConnectingError);
    await wait(60_000);
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts its signal for a new URL, reload() and destroy(), and opens no socket for an answer that comes after', async () => {
    const answers: Deferred<WebSocketConnectTarget>[] = [];
    const signals: AbortSignal[] = [];
    const room = signal('a');
    const feed = create(() => `wss://example.com/${room()}`, {
      beforeConnect: ({ signal: abortSignal }) => {
        signals.push(abortSignal);
        const answer = deferred<WebSocketConnectTarget>();
        answers.push(answer);
        return answer.promise;
      },
    });
    await settle();
    room.set('b');
    await settle();
    expect(signals[0]?.aborted).toBe(true);
    expect(feed.reload()).toBe(true);
    await settle();
    expect(signals[1]?.aborted).toBe(true);
    feed.destroy();
    await settle();
    expect(signals).toHaveLength(3);
    expect(signals[2]?.aborted).toBe(true);
    for (const answer of answers) answer.resolve({});
    await settle();
    expect(FakeSocket.sockets).toHaveLength(0);
    expect(feed.readyState()).toBe(3);
  });

  it('abandons a hook that never settles on reload(), and asks again from attempt 0', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const contexts: SeenContext[] = [];
    const signals: AbortSignal[] = [];
    const feed = create('wss://example.com/live', {
      beforeConnect: (context) => {
        contexts.push(seen(context));
        signals.push(context.signal);
        return contexts.length === 2 ? new Promise<WebSocketConnectTarget>(() => undefined) : {};
      },
      reconnect: { backoff: () => 100 },
    });
    await settle();
    latest().end(1006, false);
    await wait(100);
    expect(feed.reconnecting()).toBe(true);
    expect(feed.status()).toBe('reloading');
    expect(feed.reload()).toBe(true);
    await settle();
    const reason = signals[1]?.reason as DOMException;
    expect(reason.message).toBe('reload() started a fresh connect; this one is abandoned.');
    expect(reason.name).toBe('AbortError');
    expect(feed.reconnecting()).toBe(false);
    expect(feed.attempt()).toBe(0);
    expect(contexts.map(({ attempt }) => attempt)).toEqual([0, 1, 0]);
    expect(FakeSocket.sockets).toHaveLength(2);
    latest().open();
    await settle();
    expect(feed.status()).toBe('resolved');
  });

  it('aborts the signal of a hook that failed or stopped', async () => {
    const signals: AbortSignal[] = [];
    create('wss://example.com/failed', {
      beforeConnect: ({ signal: hookSignal }) => {
        signals.push(hookSignal);
        return Promise.reject(new Error('offline'));
      },
    });
    create('wss://example.com/stopped', {
      beforeConnect: ({ signal: hookSignal }) => {
        signals.push(hookSignal);
        throw new StopConnectingError();
      },
    });
    await settle();
    expect(signals.map((hookSignal) => hookSignal.aborted)).toEqual([true, true]);
    const reason = signals[0]?.reason as DOMException;
    expect(reason.message).toBe('beforeConnect failed, so its connect is over.');
    expect(reason.name).toBe('AbortError');
  });

  it('says why send() fails: no URL, or a socket not open yet', async () => {
    const room = signal<string | undefined>(undefined);
    const feed = create(() => room());
    await settle();
    expect(() => {
      feed.send('nobody');
    }).toThrow(
      "Failed to execute 'send' on 'WebSocket': There is no socket: the resource has no URL, or is closed.",
    );
    room.set('wss://example.com/live');
    await settle();
    expect(() => {
      feed.send('early');
    }).toThrow("Failed to execute 'send' on 'WebSocket': The socket is not open.");
  });

  it("says send() has no socket yet while the hook hasn't answered", async () => {
    const feed = create('wss://example.com/live', {
      beforeConnect: () => new Promise<WebSocketConnectTarget>(() => undefined),
    });
    await settle();
    expect(() => {
      feed.send('early');
    }).toThrow(
      "Failed to execute 'send' on 'WebSocket': There is no socket yet: beforeConnect hasn't answered.",
    );
  });

  it('keeps the close before a failed hook for the next one, as a 4001 then a failed refresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const contexts: SeenContext[] = [];
    create('wss://example.com/live', {
      beforeConnect: (context) => {
        contexts.push(seen(context));
        return contexts.length === 2 ? Promise.reject(new Error('refresh failed')) : {};
      },
      reconnect: { backoff: () => 100 },
    });
    await settle();
    latest().open();
    latest().end(4001, true, 'unauthorized');
    await wait(100);
    await wait(100);
    expect(contexts.map(({ attempt, lastClose }) => ({ attempt, code: lastClose?.code }))).toEqual([
      { attempt: 0, code: undefined },
      { attempt: 1, code: 4001 },
      { attempt: 2, code: 4001 },
    ]);
  });

  it('gives up on a hook that keeps failing once backoff does', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let calls = 0;
    const feed = create('wss://example.com/live', {
      beforeConnect: () => {
        calls += 1;
        return Promise.reject(new Error(`offline ${String(calls)}`));
      },
      reconnect: { backoff: (attempt) => (attempt < 2 ? 100 : undefined) },
    });
    await settle();
    await wait(100);
    expect(calls).toBe(2);
    expect(feed.reconnecting()).toBe(false);
    expect(feed.attempt()).toBe(0);
    expect(feed.error()).toEqual(new Error('offline 2'));
    await wait(60_000);
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries a subprotocol the hook gives that WebSocket refuses, as a token with base64 padding', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('WebSocket', TokenCheckingSocket);
    const tokens = ['bearer.good', 'bearer.ab==', 'bearer.again'];
    const feed = create('wss://example.com/live', {
      beforeConnect: () => ({ protocols: [tokens.shift() ?? 'bearer.none'] }),
      reconnect: { backoff: () => 100 },
    });
    await settle();
    latest().open();
    latest().end(1006, false);
    await wait(100);
    expect(feed.status()).toBe('error');
    expect(feed.error()?.message).toContain("The subprotocol 'bearer.ab==' is invalid.");
    expect(feed.reconnecting()).toBe(true);
    expect(feed.attempt()).toBe(2);
    await wait(100);
    expect(latest().protocols).toEqual(['bearer.again']);
    latest().open();
    await settle();
    expect(feed.status()).toBe('resolved');
  });

  it('stops retrying when a retry socket refuses binaryType, rather than reconnecting forever', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('WebSocket', BinaryTypeFailsAfterFirstSocket);
    const feed = create('wss://example.com/live', {
      binaryType: 'arraybuffer',
      reconnect: { backoff: () => 100 },
    });
    await settle();
    latest().open();
    latest().end(1006, false);
    await wait(100);
    expect(feed.error()?.message).toBe('binaryType refused');
    expect(feed.reconnecting()).toBe(false);
    expect(feed.attempt()).toBe(0);
  });

  it("doesn't retry the resource's own subprotocols when WebSocket refuses them", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('WebSocket', TokenCheckingSocket);
    const feed = create('wss://example.com/live', {
      protocols: ['bearer.ab=='],
      reconnect: { backoff: () => 100 },
    });
    await settle();
    expect(feed.error()?.message).toContain("The subprotocol 'bearer.ab==' is invalid.");
    expect(feed.reconnecting()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops retrying a refused subprotocol once backoff gives up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('WebSocket', TokenCheckingSocket);
    let calls = 0;
    const feed = create('wss://example.com/live', {
      beforeConnect: () => {
        calls += 1;
        return { protocols: [calls === 1 ? 'bearer.good' : 'bearer.ab=='] };
      },
      reconnect: { backoff: (attempt) => (attempt < 2 ? 100 : undefined) },
    });
    await settle();
    latest().open();
    latest().end(1006, false);
    await wait(100);
    expect(feed.error()?.message).toContain("The subprotocol 'bearer.ab==' is invalid.");
    expect(feed.reconnecting()).toBe(false);
    expect(feed.attempt()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops reconnecting for a new URL while a retry's hook runs, and asks again from attempt 0", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const contexts: SeenContext[] = [];
    const room = signal('a');
    const feed = create(() => `wss://example.com/${room()}`, {
      beforeConnect: (context) => {
        contexts.push(seen(context));
        return contexts.length === 2 ? new Promise<WebSocketConnectTarget>(() => undefined) : {};
      },
      reconnect: { backoff: () => 100 },
    });
    await settle();
    latest().end(1006, false);
    await wait(100);
    expect(feed.reconnecting()).toBe(true);
    room.set('b');
    await settle();
    expect(feed.reconnecting()).toBe(false);
    expect(feed.attempt()).toBe(0);
    expect(contexts.map(({ url, attempt }) => ({ url, attempt }))).toEqual([
      { url: 'wss://example.com/a', attempt: 0 },
      { url: 'wss://example.com/a', attempt: 1 },
      { url: 'wss://example.com/b', attempt: 0 },
    ]);
  });

  it("doesn't retry, or show, a hook that rejects once its connect was cancelled", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const answers: Deferred<WebSocketConnectTarget>[] = [];
    let backoffs = 0;
    const room = signal('a');
    const feed = create(() => `wss://example.com/${room()}`, {
      beforeConnect: () => {
        const answer = deferred<WebSocketConnectTarget>();
        answers.push(answer);
        return answer.promise;
      },
      reconnect: {
        backoff: () => {
          backoffs += 1;
          return 100;
        },
      },
    });
    await settle();
    room.set('b');
    await settle();
    answers[0]?.reject(new DOMException('The operation was aborted.', 'AbortError'));
    await wait(60_000);
    expect(backoffs).toBe(0);
    expect(feed.reconnecting()).toBe(false);
    expect(feed.status()).toBe('loading');
    expect(feed.error()).toBeUndefined();
    expect(answers).toHaveLength(2);
  });

  it("keeps counting while each retry's hook rejects, until a socket opens", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const attempts: number[] = [];
    let calls = 0;
    const feed = create('wss://example.com/live', {
      beforeConnect: () => {
        calls += 1;
        return calls <= 2 ? Promise.reject(new Error('offline')) : {};
      },
      reconnect: {
        backoff: (attempt) => {
          attempts.push(attempt);
          return 100;
        },
      },
    });
    await settle();
    await wait(100);
    expect(feed.attempt()).toBe(2);
    await wait(100);
    expect(attempts).toEqual([1, 2]);
    expect(feed.reconnecting()).toBe(true);
    expect(feed.attempt()).toBe(2);
    latest().open();
    await settle();
    expect(feed.reconnecting()).toBe(false);
  });

  it('times only the handshake: connectTimeout starts with the socket, not while the hook runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const feed = create('wss://example.com/live', {
      connectTimeout: 2000,
      beforeConnect: () =>
        new Promise<WebSocketConnectTarget>((resolve) => {
          setTimeout(() => {
            resolve({});
          }, 5000);
        }),
    });
    await settle();
    await wait(4999);
    expect(feed.status()).toBe('loading');
    expect(FakeSocket.sockets).toHaveLength(0);
    await wait(1);
    expect(FakeSocket.sockets).toHaveLength(1);
    await wait(1999);
    expect(feed.status()).toBe('loading');
    await wait(1);
    expect(feed.error()).toEqual(new WebSocketResourceError(1006, 'connect timeout'));
  });

  it('is never called while the URL is undefined, as on the server', async () => {
    let calls = 0;
    const feed = create(() => undefined, {
      beforeConnect: () => {
        calls += 1;
        return {};
      },
    });
    await settle();
    expect(feed.status()).toBe('idle');
    expect(calls).toBe(0);
  });

  it("runs untracked: a signal it reads doesn't reconnect a healthy socket when it changes", async () => {
    const token = signal('one');
    create('wss://example.com/live', {
      beforeConnect: ({ url }) => ({ url: withTicket(url, token()) }),
    });
    await settle();
    latest().open();
    token.set('two');
    await settle();
    expect(FakeSocket.sockets).toHaveLength(1);
    expect(latest().closedWith).toBeUndefined();
  });
});

describe('StopConnectingError', () => {
  it('says that beforeConnect stopped it, why, and what connects again', () => {
    const stop = new StopConnectingError(new SessionClosedError());
    expect(stop.name).toBe('StopConnectingError');
    expect(stop.message).toBe(
      'beforeConnect stopped connecting: This session has been closed. The resource connects again when its URL changes or reload() is called.',
    );
    expect(stop.cause).toEqual(new SessionClosedError());
  });

  it('says so without a cause, and with one that is not an Error', () => {
    expect(new StopConnectingError({ code: 'signed-out' }).message).toBe(
      'beforeConnect stopped connecting. The resource connects again when its URL changes or reload() is called.',
    );
    expect(new StopConnectingError().message).toBe(
      'beforeConnect stopped connecting. The resource connects again when its URL changes or reload() is called.',
    );
    expect(new StopConnectingError('signed out of v2.1.').message).toBe(
      'beforeConnect stopped connecting: signed out of v2.1. The resource connects again when its URL changes or reload() is called.',
    );
  });
});

describe('timer delays', () => {
  it('rounds a fractional backoff up to whole milliseconds, which Lynx would fire at once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const delays = recordTimerDelays();
    create('wss://example.com/chat', { reconnect: { backoff: () => 750.25 } });
    await settle();
    latest().end(1006, false);
    await settle();
    expect(delays).toContain(751);
    expectTimerSafe(delays);
    await wait(750);
    expect(FakeSocket.sockets).toHaveLength(1);
    await wait(1);
    expect(FakeSocket.sockets).toHaveLength(2);
  });

  it("rounds exponentialBackoff()'s jittered delays up to whole milliseconds", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(Math, 'random').mockReturnValue(0.123);
    const delays = recordTimerDelays();
    create('wss://example.com/chat', { reconnect: {} });
    await settle();
    latest().end(1006, false);
    await settle();
    // 500 + 0.123 * 500 = 561.5
    expect(delays).toContain(562);
    expectTimerSafe(delays);
  });

  it('caps a backoff past the timer range at its longest delay, rather than firing at once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const delays = recordTimerDelays();
    const chat = create('wss://example.com/chat', { reconnect: { backoff: () => 2 ** 40 } });
    await settle();
    latest().end(1006, false);
    await settle();
    expect(delays).toContain(MAX_TIMER_DELAY);
    expectTimerSafe(delays);
    await wait(60_000);
    expect(FakeSocket.sockets).toHaveLength(1);
    expect(chat.reconnecting()).toBe(true);
  });
});

describe('exponentialBackoff', () => {
  it('doubles from initial to max, with between half and all of each as the delay', () => {
    const random = vi.spyOn(Math, 'random');
    const backoff = exponentialBackoff();
    random.mockReturnValue(0);
    expect([1, 2, 3, 4, 5, 6, 7, 100, 10_000].map(backoff)).toEqual([
      500, 1000, 2000, 4000, 8000, 15_000, 15_000, 15_000, 15_000,
    ]);
    random.mockReturnValue(1 - Number.EPSILON);
    for (const [attempt, ceiling] of [
      [1, 1000],
      [5, 16_000],
      [6, 30_000],
      [10_000, 30_000],
    ] as const) {
      expect(backoff(attempt)).toBeLessThan(ceiling);
      expect(backoff(attempt)).toBeGreaterThan(ceiling * 0.99);
    }

    const tuned = exponentialBackoff({ initial: 200, max: 1000 });
    random.mockReturnValue(0.5);
    expect([0, 1, 2, 3, 4].map(tuned)).toEqual([150, 150, 300, 600, 750]);
  });

  it('refuses an initial that is not positive, and a max below it', () => {
    expect(() => exponentialBackoff({ initial: 0 })).toThrow(RangeError);
    expect(() => exponentialBackoff({ initial: Number.NaN })).toThrow(RangeError);
    expect(() => exponentialBackoff({ initial: 2000, max: 1000 })).toThrow(RangeError);
    expect(() => exponentialBackoff({ max: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });
});
