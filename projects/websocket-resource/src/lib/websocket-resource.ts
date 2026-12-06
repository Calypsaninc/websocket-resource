import {
  DestroyRef,
  ErrorHandler,
  inject,
  Injector,
  resource,
  type ResourceRef,
  type ResourceStreamItem,
  type Signal,
  signal,
  type WritableSignal,
} from '@angular/core';

/** What a message's `data` is: text, or binary as `binaryType` says. */
export type WebSocketMessageData = string | ArrayBuffer | Blob;

/** What {@link WebSocketResourceRef.send} sends: what `WebSocket.send()` takes. */
export type WebSocketSendData = Parameters<WebSocket['send']>[0];

/**
 * The URL {@link webSocketResource} connects to: a fixed one, or a function
 * of signals that returns one, or `undefined` for no socket.
 */
export type WebSocketResourceUrl = string | URL | (() => string | URL | undefined);

/** What {@link WebSocketResourceOptions.beforeConnect} is given before each socket. */
export interface WebSocketConnectContext {
  /** The URL the resource's URL gave: which socket, not how it's authorised. */
  readonly url: string | URL;
  /**
   * The retry this connect is, as `attempt()` reads: 0 for a first
   * connect, `reload()` or a new URL, and `n` for the `n`th retry.
   */
  readonly attempt: number;
  /**
   * The close that ended the last socket before this retry, such as a
   * server's 4001 for a stale credential, or a 1006 for a refused
   * handshake. A retry after `beforeConnect` itself failed keeps the close
   * before that failure, so a 4001 followed by a failed refresh still says
   * 4001. It's `undefined` for a first connect, `reload()` or a new URL, and
   * while no socket of this run of retries has closed. It may be a plain
   * object with `type`, `code`, `reason` and `wasClean` rather than a real
   * `CloseEvent`: the resource makes one for a `connectTimeout`, as some
   * platforms have no `CloseEvent` constructor.
   */
  readonly lastClose: CloseEvent | undefined;
  /**
   * Aborted when this connect is no longer wanted: a new URL, `reload()`
   * (which starts a fresh connect, even while this hook runs) or
   * `destroy()`, and once the hook has failed or stopped. Pass it to a
   * fetch to cancel it. What the hook returns or throws after it's aborted
   * is ignored, so a hook that never settles can always be left behind
   * with `reload()`.
   */
  readonly signal: AbortSignal;
}

/**
 * Where {@link WebSocketResourceOptions.beforeConnect} says to connect, for
 * one socket only.
 */
export interface WebSocketConnectTarget {
  /** The URL to open, such as the resource's URL with a ticket added; the resource's URL by default. */
  readonly url?: string | URL;
  /** The subprotocols to ask for; the `protocols` option by default. */
  readonly protocols?: string | string[];
}

/**
 * Thrown by {@link WebSocketResourceOptions.beforeConnect} to stop
 * connecting, rather than fail one attempt: the resource enters its `error`
 * state with it, and doesn't reconnect, until its URL changes or `reload()`
 * is called. Anything else `beforeConnect` throws is a failed attempt, which
 * `reconnect` retries.
 *
 * @example
 * ```ts
 * beforeConnect: async ({ url, signal }) => {
 *   try {
 *     return { url: withTicket(url, await auth.ticket({ signal })) };
 *   } catch (error) {
 *     if (error instanceof SessionClosedError) throw new StopConnectingError(error);
 *     throw error; // offline, say: retried with the backoff
 *   }
 * },
 * ```
 */
export class StopConnectingError extends Error {
  /**
   * Makes the error that stops connecting.
   *
   * @param cause - Why, such as the error that said the session closed:
   *   it's kept as `cause`, and its message (or the text, for a string) is
   *   added to this one's.
   */
  constructor(cause?: unknown) {
    const reason =
      cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : undefined;
    // Without the reason's own full stop, as this message goes on after it.
    const why = reason ? `: ${reason.replace(/\.$/, '')}` : '';
    super(
      `beforeConnect stopped connecting${why}. The resource connects again when its URL changes or reload() is called.`,
      { cause },
    );
    this.name = 'StopConnectingError';
  }
}

/** What {@link webSocketResource} takes besides its URL. */
export interface WebSocketResourceOptions<T> {
  /** The subprotocols to ask the server for, as `new WebSocket()` takes them. */
  readonly protocols?: string | string[];
  /**
   * Called before every socket, and awaited: the first, and each after
   * `reload()`, a new URL or a reconnect. It returns the URL and
   * subprotocols for that socket only, which is how a short-lived
   * credential, such as a one-time ticket in the query, reaches each
   * connect without a reactive URL that would reconnect a healthy socket
   * whenever the credential changes. It runs untracked, so signals it reads
   * don't reconnect anything.
   *
   * While it runs, `status()` is `loading` (or `reloading`), there's no
   * socket, and `connectTimeout` hasn't started; `reload()` abandons it and
   * starts a fresh connect. What it throws, or rejects
   * with, is the resource's `error()`, and counts as a failed attempt, which
   * `reconnect` retries with its backoff (`reconnect.when` isn't asked: it
   * judges closes); a {@link StopConnectingError} stops connecting instead.
   * It's never called while the URL is `undefined`.
   */
  readonly beforeConnect?: (
    context: WebSocketConnectContext,
  ) => WebSocketConnectTarget | PromiseLike<WebSocketConnectTarget>;
  /**
   * What a binary message's data is: `'arraybuffer'`, or `'blob'`, the
   * default, as on a `WebSocket`.
   */
  readonly binaryType?: BinaryType;
  /**
   * Turns each message's data into the resource's value, such as
   * `JSON.parse`. Without it, the value is the data itself. One that throws
   * puts the resource in its `error` state until the next message.
   */
  readonly parse?: (data: WebSocketMessageData) => T;
  /**
   * Called with every message's raw data, once for each, in the order they
   * arrive, as each arrives: before `parse`, and before the resource's value
   * changes. `value()` is a signal, so readers see only the latest of
   * several messages that arrive close together; a consumer that must see
   * each one, such as a store that applies events in sequence, reads them
   * here. It's called whether or not `parse` then throws, so a message it
   * reads itself never puts the resource in its `error` state. What it
   * throws goes to Angular's `ErrorHandler`, and the socket and the resource
   * carry on.
   */
  readonly onMessage?: (
    data: WebSocketMessageData,
    event: MessageEvent<WebSocketMessageData>,
  ) => void;
  /**
   * Called each time a socket opens: the first, and each after `reload()`,
   * a new URL or a reconnect, once `readyState()` is `OPEN` and before the
   * status is `resolved`. It's the place to catch up on what a reconnect
   * missed. Unlike an `effect()` that reads `readyState()`, it's never
   * coalesced, so a socket that closes and opens again between two change
   * detections is seen. What it throws goes to Angular's `ErrorHandler`.
   */
  readonly onOpen?: (event: Event) => void;
  /**
   * Connects again, after a delay, when the socket closes without the app
   * closing it. Off without it; `{}` turns it on with the defaults.
   */
  readonly reconnect?: WebSocketReconnectOptions;
  /**
   * How long, in milliseconds, a socket may take to open: 10 000 by
   * default, or `false` to wait as long as the platform does. A socket that
   * hasn't opened by then is closed, and ends as one that failed to connect
   * does: a {@link WebSocketResourceError} with code 1006 and the reason
   * `'connect timeout'`, after which `reconnect`, if on, takes over. It's
   * wall-clock time, except that a timer that fires more than a second past
   * due, because the app's JS thread was frozen (as iOS freezes an app in
   * the background), gives the socket one more second after the thread
   * resumes, so a handshake that completed meanwhile opens.
   */
  readonly connectTimeout?: number | false;
  /** The value before the first message arrives. */
  readonly defaultValue?: NoInfer<T>;
  /**
   * The injector whose destruction closes the socket, for a call outside
   * an injection context.
   */
  readonly injector?: Injector;
}

/**
 * When {@link webSocketResource} connects again after a socket closes that
 * the app didn't close: not for a new URL, `reload()` or `destroy()`.
 */
export interface WebSocketReconnectOptions {
  /**
   * How long to wait, in milliseconds, before the `attempt`th try since the
   * last socket that stayed open for `stableAfter`, counting from 1;
   * `undefined` gives up, and leaves the resource as it would be without
   * `reconnect`. The timer gets it rounded up to a whole millisecond, and
   * no more than the longest a timer takes (2 147 483 647 ms, about 24.8
   * days). By default {@link exponentialBackoff}: from about a second,
   * doubling to about 30.
   */
  readonly backoff?: (attempt: number) => number | undefined;
  /**
   * Whether to connect again after `close`. By default, after any close but
   * a clean one with code 1000, which is a server saying it's done.
   */
  readonly when?: (close: CloseEvent) => boolean;
  /**
   * How long, in milliseconds, a socket must stay open before the attempts
   * count from 1 again: 5000 by default. A socket that closes sooner, as
   * when a server accepts the handshake and then closes at once for a stale
   * token, counts as one more failed attempt, so the backoff keeps growing.
   * `0` comes close to counting from 1 again as soon as a socket opens; a
   * close in the same tick as the open still counts.
   */
  readonly stableAfter?: number;
}

/**
 * A socket's latest message as a resource ({@link webSocketResource}).
 * `value()` is the latest message, `status()` is `loading` while it
 * connects, `resolved` once it's open or closed normally with code 1000, and
 * `error` once it failed or closed with any other code, and `error()` says
 * why.
 */
export type WebSocketResourceRef<T> = ResourceRef<T> & {
  /**
   * The socket's `readyState`: `WebSocket.CONNECTING`, `OPEN`, `CLOSING` or
   * `CLOSED`, and `CLOSED` while there's no URL.
   */
  readonly readyState: Signal<number>;
  /**
   * The subprotocol the server chose (`socket.protocol`), or `''` when none
   * was negotiated or no socket is open.
   */
  readonly protocol: Signal<string>;
  /**
   * Whether it's reconnecting: `true` from when a retry is scheduled, and
   * while that retry connects, until a socket opens, `backoff` gives up, or
   * the app ends it with a new URL, `reload()` or `destroy()`. Always
   * `false` without `reconnect`.
   */
  readonly reconnecting: Signal<boolean>;
  /**
   * The retry it's on, the `attempt` given to `backoff`: from 1, and 0 while
   * it isn't reconnecting.
   */
  readonly attempt: Signal<number>;
  /**
   * Sends a message on the open socket: text, or binary as an
   * `ArrayBuffer`, a view or a `Blob`.
   *
   * @param data - The message.
   * @throws A `DOMException` named `InvalidStateError` while there's no
   *   socket, or while the socket isn't open, as `WebSocket.send()` does
   *   before it opens.
   */
  send(data: WebSocketSendData): void;
};

/**
 * Why a socket's resource is in its `error` state: it failed, it closed
 * without the closing handshake (`code` 1006) as when the network drops or
 * the server goes away, or it closed with any code other than 1000.
 */
export class WebSocketResourceError extends Error {
  /**
   * Makes the error for a socket that closed with `code` and `reason`.
   *
   * @param code - The close code, 1006 for one that closed without the
   *   closing handshake.
   * @param reason - The close reason the server gave, or `''`.
   */
  constructor(
    readonly code: number,
    readonly reason: string,
  ) {
    super(`The WebSocket closed with code ${String(code)}${reason ? `: ${reason}` : ''}.`);
    this.name = 'WebSocketResourceError';
  }
}

/** The close code of a socket that closed without the closing handshake. */
const ABNORMAL_CLOSURE = 1006;

/** The close code for a socket closed on purpose, as for a new URL. */
const NORMAL_CLOSURE = 1000;

/** The longest delay before a first reconnect, by default, in milliseconds. */
const DEFAULT_INITIAL_DELAY = 1000;

/** The longest delay before any reconnect, by default, in milliseconds. */
const DEFAULT_MAX_DELAY = 30_000;

/**
 * How long a socket must stay open, by default, before reconnect attempts
 * count from 1 again, in milliseconds.
 *
 * @remarks
 * A server that refuses a stale token accepts the handshake and closes at
 * once, since a refused handshake reaches a client only as 1006: on devices
 * that close came within one round trip of the open, a few milliseconds on
 * a local network and well under a second on a slow mobile one. Five
 * seconds is far past that, and what `reconnecting-websocket` uses for the
 * same purpose (`minUptime`); a socket that keeps dropping sooner is
 * flapping, and its backoff should grow too.
 */
const DEFAULT_STABLE_AFTER = 5000;

/**
 * The longest delay a timer takes, in milliseconds: every platform fires a
 * timer with a longer one at once, as its delay overflows a signed 32-bit
 * integer.
 */
const MAX_TIMER_DELAY = 2_147_483_647;

/**
 * Turns a delay into one every platform's `setTimeout` waits for: rounded up
 * to a whole number of milliseconds, and no longer than a timer takes.
 *
 * @remarks
 * AngularLynx's timers fire at once for a fractional delay (750.5 ms fires
 * after 0–1 ms, where 750 waits 750), and every platform fires at once for a
 * delay past {@link MAX_TIMER_DELAY}. Rounding up never waits less than was
 * asked.
 *
 * @param milliseconds - The delay, a non-negative finite number.
 * @returns The delay to give the timer.
 */
const timerDelay = (milliseconds: number): number =>
  Math.min(Math.ceil(milliseconds), MAX_TIMER_DELAY);

/**
 * How long a socket may take to open, by default, in milliseconds.
 *
 * @remarks
 * A handshake is a TCP connect, a TLS handshake and the HTTP upgrade, about
 * three round trips: well under a second on a good network, and a few
 * seconds on a poor mobile one. Some platforms never give up on one the
 * server doesn't answer: on devices, iOS failed it after 61 s, and
 * Android's OkHttp never did, leaving the resource `loading` for good. Ten
 * seconds is OkHttp's own default connect timeout, and Phoenix's socket
 * client's: past any handshake that is going to complete, and soon enough
 * that a phone on a half-open network gets to reconnect.
 */
const DEFAULT_CONNECT_TIMEOUT = 10_000;

/** The close reason of a socket that didn't open within `connectTimeout`. */
const CONNECT_TIMEOUT_REASON = 'connect timeout';

/**
 * How far past due, in milliseconds, a connect timer may fire before the
 * resource takes it that the app's JS thread was frozen meanwhile.
 *
 * @remarks
 * iOS freezes a backgrounded app's JS thread within a second of it leaving
 * the screen. On resume, the timers that came due while it was frozen fire
 * first, before the socket events the platform queued meanwhile, so a
 * handshake that completed during the freeze would be timed out before its
 * `open` was seen (on the iOS Simulator: frozen 62 s, a handshake completed
 * 24 s into it, then closed as a timeout 1 ms after resume). A busy but
 * running thread delays a timer by milliseconds, or a few hundred at worst;
 * a second is past that, and far short of any freeze.
 */
const FROZEN_THREAD_LATENESS = 1000;

/**
 * How long, in milliseconds, a socket whose connect timer fired late gets
 * for the events queued while the thread was frozen to arrive, before it
 * times out.
 *
 * @remarks
 * On the iOS Simulator the events queued during a freeze arrived 16–61 ms
 * after the thread thawed. A second is well past that, and costs a socket
 * that really didn't open only a second more after a resume.
 */
const THAWED_THREAD_GRACE = 1000;

/** What {@link exponentialBackoff} takes. */
export interface ExponentialBackoffOptions {
  /** The longest delay before the first attempt, in milliseconds: 1000 by default. */
  readonly initial?: number;
  /** The longest delay before any attempt, in milliseconds: 30 000 by default. */
  readonly max?: number;
}

/**
 * Makes a `backoff` for {@link WebSocketReconnectOptions} that doubles from
 * `initial` to `max`, with jitter so that clients a server dropped together
 * don't all come back together: the delay before the `attempt`th try is
 * between half and all of `min(initial * 2 ** (attempt - 1), max)`. It
 * never gives up.
 *
 * @example
 * ```ts
 * reconnect: { backoff: exponentialBackoff({ initial: 500, max: 10_000 }) }
 * ```
 *
 * @param options - The first delay and the longest, in milliseconds.
 * @returns The backoff.
 * @throws A `RangeError` when `initial` isn't a positive, finite number, or
 *   `max` is less than `initial` or isn't finite.
 */
export function exponentialBackoff(
  options: ExponentialBackoffOptions = {},
): (attempt: number) => number {
  const { initial = DEFAULT_INITIAL_DELAY, max = DEFAULT_MAX_DELAY } = options;
  if (!Number.isFinite(initial) || initial <= 0) {
    throw new RangeError(
      `initial must be a positive number of milliseconds, not ${String(initial)}.`,
    );
  }
  if (!Number.isFinite(max) || max < initial) {
    throw new RangeError(`max must be a finite number no less than initial, not ${String(max)}.`);
  }
  return (attempt) => {
    const ceiling = Math.min(max, initial * 2 ** (Math.max(attempt, 1) - 1));
    return ceiling / 2 + Math.random() * (ceiling / 2);
  };
}

/**
 * Whether to connect again after a close, by default: after any but a clean
 * one with code 1000.
 *
 * @param close - The close.
 * @returns Whether to.
 */
const reconnectUnlessDone = (close: CloseEvent): boolean =>
  !(close.wasClean && close.code === NORMAL_CLOSURE);

/** `WebSocket.OPEN`, written out so the module needs no `WebSocket` to load. */
const OPEN = 1;

/** `WebSocket.CLOSING`, written out so the module needs no `WebSocket` to load. */
const CLOSING = 2;

/** `WebSocket.CLOSED`, written out so the module needs no `WebSocket` to load. */
const CLOSED = 3;

/**
 * Makes the error for a close that ends the resource's socket.
 *
 * @remarks
 * Some `WebSocket` polyfills, such as NativeScript's, leave the code and
 * reason out of the close event of a connection that failed, where a
 * browser gives 1006 and `''`; the error has those then, so its `code` is
 * always a number.
 *
 * @param close - The close event.
 * @param close.code - Its close code, when it has one.
 * @param close.reason - Its close reason, when it has one.
 * @returns The error.
 */
const closeError = (close: {
  readonly code?: number;
  readonly reason?: string;
}): WebSocketResourceError =>
  new WebSocketResourceError(close.code ?? ABNORMAL_CLOSURE, close.reason ?? '');

/**
 * Waits for `work`, or for `signal` to abort, whichever comes first, so a
 * cancelled wait settles even when `work` never does.
 *
 * @param work - A value, or a promise of one.
 * @param signal - The signal that ends the wait.
 * @returns What `work` gave.
 * @throws What `work` rejected with, or the signal's reason once it aborts,
 *   as an `Error`.
 */
const settledOrAborted = <R>(work: R | PromiseLike<R>, signal: AbortSignal): Promise<R> =>
  new Promise<R>((resolve, reject) => {
    /** Ends the wait with the signal's reason. */
    const abandon = (): void => {
      reject(asError(signal.reason));
    };
    signal.addEventListener('abort', abandon, { once: true });
    Promise.resolve(work).then(
      (value) => {
        signal.removeEventListener('abort', abandon);
        resolve(value);
      },
      (thrown: unknown) => {
        signal.removeEventListener('abort', abandon);
        reject(asError(thrown));
      },
    );
  });

/**
 * Turns what a `parse` threw into the resource's error.
 *
 * @param thrown - What was thrown.
 * @returns It, when it's an `Error`, or an `Error` with its text.
 */
const asError = (thrown: unknown): Error =>
  thrown instanceof Error ? thrown : new Error(String(thrown));

/**
 * Opens a `WebSocket` as a resource whose value is the socket's latest
 * message, read by `parse` when there is one, and `defaultValue` before the
 * first.
 *
 * @param url - The socket's URL, or a function of signals that returns it,
 *   or `undefined` for no socket.
 * @param options - Its subprotocols, how to read a message, and the rest,
 *   with a `defaultValue`.
 * @returns The resource.
 */
export function webSocketResource<T = WebSocketMessageData>(
  url: WebSocketResourceUrl,
  options: WebSocketResourceOptions<T> & { readonly defaultValue: NoInfer<T> },
): WebSocketResourceRef<T>;
/**
 * Opens a `WebSocket` as a resource whose value is the socket's latest
 * message, read by `parse` when there is one, and `undefined` before the
 * first.
 *
 * @param url - The socket's URL, or a function of signals that returns it,
 *   or `undefined` for no socket.
 * @param options - Its subprotocols, how to read a message, and the rest.
 * @returns The resource.
 */
export function webSocketResource<T = WebSocketMessageData>(
  url: WebSocketResourceUrl,
  options?: WebSocketResourceOptions<T>,
): WebSocketResourceRef<T | undefined>;
/**
 * Opens a `WebSocket` as a resource: its latest message is the value, and
 * `send()` sends on it. It's the signal-based way to use a socket in an
 * Angular app, as `httpResource()` is for a request, built on Angular's
 * `resource({ stream })`.
 *
 * The URL is reactive: a function that reads signals connects again when
 * what it returns changes, after closing the socket it had with 1000, and
 * returning `undefined` closes it and leaves the resource `idle`. `reload()`
 * connects again to the same URL. Destroying the resource, or the injector
 * it was made in (a component's, when it's made in a field or a
 * constructor), closes the socket with 1000. With `reconnect`, a socket
 * that closes by itself is opened again after a backoff.
 *
 * It needs nothing but Angular and the global `WebSocket`, so it works
 * wherever that is: in a browser or a WebView, in NativeScript with a
 * `WebSocket` polyfill, in AngularLynx's apps, on a server, and in tests.
 *
 * @example
 * ```ts
 * readonly room = signal('general');
 * readonly chat = webSocketResource<ChatMessage>(
 *   () => `wss://chat.example.com/rooms/${this.room()}`,
 *   { parse: (data) => JSON.parse(data as string) },
 * );
 *
 * post(text: string) {
 *   this.chat.send(JSON.stringify({ text }));
 * }
 * ```
 *
 * @param url - The socket's URL, or a function of signals that returns it,
 *   or `undefined` for no socket.
 * @param options - Its subprotocols, how to read a message, when to
 *   reconnect, and the rest.
 * @returns The resource.
 * @throws The error `resource()` throws when it's called outside an
 *   injection context without an `injector`.
 * @throws A `RangeError` when `connectTimeout` isn't `false` or a positive,
 *   finite number, or `reconnect.stableAfter` isn't a non-negative, finite
 *   number.
 */
export function webSocketResource<T>(
  url: WebSocketResourceUrl,
  options: WebSocketResourceOptions<T> = {},
): WebSocketResourceRef<T | undefined> {
  const {
    parse,
    onMessage,
    onOpen,
    beforeConnect,
    reconnect,
    connectTimeout = DEFAULT_CONNECT_TIMEOUT,
    defaultValue,
    protocols,
    binaryType,
    injector,
  } = options;
  if (connectTimeout !== false && (!Number.isFinite(connectTimeout) || connectTimeout <= 0)) {
    throw new RangeError(
      `connectTimeout must be a positive number of milliseconds or false, not ${String(connectTimeout)}.`,
    );
  }
  const backoff = reconnect?.backoff ?? exponentialBackoff();
  const when = reconnect?.when ?? reconnectUnlessDone;
  const stableAfter = reconnect?.stableAfter ?? DEFAULT_STABLE_AFTER;
  if (!Number.isFinite(stableAfter) || stableAfter < 0) {
    throw new RangeError(
      `reconnect.stableAfter must be a non-negative number of milliseconds, not ${String(stableAfter)}.`,
    );
  }
  const readyState = signal(CLOSED);
  const protocol = signal('');
  let socket: WebSocket | undefined;
  // The retry the resource is on, counting from 1, and whether one is
  // waiting or connecting; the timer of the one waiting, if any; and
  // the URL/destroyed tracking that keeps a pending retry reload from
  // hiding an explicit URL change, reload() or destroy().
  const attempt = signal(0);
  const reconnecting = signal(false);
  // The last attempt given to backoff since a socket stayed open for
  // stableAfter: unlike attempt(), which is 0 once a socket opens, it's
  // kept through a socket that closes sooner, so the backoff keeps growing.
  let attemptsSinceStableSocket = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryingReload = false;
  let latestParams: string | URL | undefined;
  let retryingTarget: string | URL | undefined;
  let destroyed = false;
  // The close that led to the retry waiting or connecting, for beforeConnect.
  let lastCloseBeforeRetry: CloseEvent | undefined;
  // While beforeConnect runs: abandons it and asks again, for reload().
  let restartBeforeConnect: (() => void) | undefined;

  /**
   * Calls one of the caller's callbacks, giving what it throws to Angular's
   * `ErrorHandler`.
   *
   * @param callback - The callback.
   * @returns What it returned, or `undefined` when it threw.
   */
  const guarded = <R>(callback: () => R): R | undefined => {
    try {
      return callback();
    } catch (thrown) {
      errorHandler.handleError(thrown);
      return undefined;
    }
  };

  /** Stops reconnecting: cancels the retry that's waiting, if one is, and counts from 0 again. */
  const stopRetrying = (): void => {
    clearTimeout(retry);
    retry = undefined;
    retryingReload = false;
    retryingTarget = undefined;
    reconnecting.set(false);
    attempt.set(0);
    attemptsSinceStableSocket = 0;
    lastCloseBeforeRetry = undefined;
  };

  /**
   * Waits to connect again after a failed attempt, when `reconnect` says to:
   * after `close`, when `when` says so, or after `beforeConnect` failed.
   *
   * @param target - The resource's URL the attempt was for, which the retry
   *   reconnects to unless the app changes it meanwhile.
   * @param close - The close the app didn't cause, or `undefined` when
   *   `beforeConnect` failed, which is retried without asking `when`.
   * @returns Whether a reconnect is waiting.
   */
  const retryAfter = (target: string | URL, close?: CloseEvent): boolean => {
    if (!reconnect) return false;
    const next = attemptsSinceStableSocket + 1;
    const wanted = close === undefined || guarded(() => when(close));
    const delay = wanted ? guarded(() => backoff(next)) : undefined;
    if (delay === undefined) {
      stopRetrying();
      return false;
    }
    if (!Number.isFinite(delay) || delay < 0) {
      errorHandler.handleError(
        new RangeError(
          `backoff must return a non-negative finite number of milliseconds, not ${String(delay)}.`,
        ),
      );
      stopRetrying();
      return false;
    }
    clearTimeout(retry);
    attemptsSinceStableSocket = next;
    attempt.set(next);
    reconnecting.set(true);
    // A failed beforeConnect keeps the close before it, such as a 4001.
    if (close) lastCloseBeforeRetry = close;
    retry = setTimeout(() => {
      retry = undefined;
      if (destroyed) {
        stopRetrying();
        return;
      }
      retryingTarget = target;
      if (originalReload()) {
        retryingReload = true;
      } else {
        stopRetrying();
      }
    }, timerDelay(delay));
    return true;
  };

  /**
   * Ends an attempt the app cancelled with a new URL, `reload()` or
   * `destroy()`: stops reconnecting, unless the abort is the resource's own
   * reload() for a retry on the same URL.
   */
  const cancelAttempt = (): void => {
    if (retryingReload && !destroyed && Object.is(latestParams, retryingTarget)) {
      retryingReload = false;
      retryingTarget = undefined;
    } else {
      stopRetrying();
    }
  };

  /**
   * Reads a message's data as the resource's value: `parse`'s result, or,
   * without one, the data itself, which the caller types as `T` (by
   * default {@link WebSocketMessageData}); nothing here can check it.
   *
   * @param data - The message's data.
   * @returns The value.
   */
  const read = (data: WebSocketMessageData): T => (parse ? parse(data) : (data as T));

  /**
   * Opens a socket for the resource's stream, which settles once the socket
   * opens or closes, and then holds each message.
   *
   * @param target - The resource's URL, which a retry reconnects to.
   * @param to - The URL to open: `target`, or what `beforeConnect` gave.
   * @param socketProtocols - The subprotocols to ask for.
   * @param abortSignal - The resource's signal, aborted for a new URL,
   *   `reload()` or `destroy()`, which closes the socket.
   * @returns The stream, once the socket opens or closes cleanly first.
   */
  const connect = (
    target: string | URL,
    to: string | URL,
    socketProtocols: string | string[] | undefined,
    abortSignal: AbortSignal,
  ): Promise<Signal<ResourceStreamItem<T | undefined>>> =>
    new Promise((resolve, reject) => {
      const value: WritableSignal<ResourceStreamItem<T | undefined>> = signal({
        value: defaultValue,
      });
      let opened: WebSocket;
      try {
        opened = new WebSocket(to, socketProtocols);
      } catch (thrown) {
        // As for a bad URL or subprotocol beforeConnect gave, such as a
        // token with base64 padding: it's a failed attempt, retried with the
        // backoff, since the next answer may be good. The resource's own URL
        // throws only on a first connect, where there's no retry to end.
        if (beforeConnect) retryAfter(target);
        reject(asError(thrown));
        return;
      }
      socket = opened;
      let open = false;
      // Ends this socket if it hasn't opened within connectTimeout.
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      // Counts the attempts from 1 again once this socket has stayed open.
      let stableTimer: ReturnType<typeof setTimeout> | undefined;

      /** Stops this socket's timers: the connect timeout, and the wait to count it as stable. */
      const clearTimers = (): void => {
        clearTimeout(connectTimer);
        connectTimer = undefined;
        clearTimeout(stableTimer);
        stableTimer = undefined;
      };

      /**
       * Closes this socket with 1000 unless it's already closing, giving
       * what `close()` throws to Angular's `ErrorHandler`: some polyfills'
       * may throw for a socket that's still connecting, and the resource
       * is done with the socket either way.
       */
      const closeAbandoned = (): void => {
        if (opened.readyState >= CLOSING) return;
        try {
          opened.close(NORMAL_CLOSURE);
        } catch (thrown) {
          errorHandler.handleError(thrown);
        }
      };

      /** Detaches all socket event handlers so an aborted socket delivers no further events. */
      const detach = (): void => {
        opened.onopen = null;
        opened.onmessage = null;
        opened.onclose = null;
      };

      // A new URL, reload() or destroy() closes this socket, before the
      // next one, if any, is opened (cancelAttempt() has seen to retrying).
      abortSignal.addEventListener('abort', () => {
        clearTimers();
        detach();
        if (socket === opened) {
          socket = undefined;
          readyState.set(CLOSED);
          protocol.set('');
        }
        closeAbandoned();
      });

      if (binaryType) {
        try {
          opened.binaryType = binaryType;
        } catch (thrown) {
          detach();
          closeAbandoned();
          if (socket === opened) {
            socket = undefined;
            readyState.set(CLOSED);
            protocol.set('');
          }
          // The next socket would take binaryType no better.
          stopRetrying();
          reject(asError(thrown));
          return;
        }
      }

      /** Copies the socket's state into `readyState`, while it's still the resource's. */
      const sync = (): void => {
        if (socket === opened) readyState.set(opened.readyState);
      };
      sync();

      opened.onopen = (event: Event) => {
        if (abortSignal.aborted) return;
        open = true;
        clearTimeout(connectTimer);
        connectTimer = undefined;
        sync();
        if (socket === opened) {
          protocol.set(opened.protocol);
        }
        reconnecting.set(false);
        attempt.set(0);
        retryingTarget = undefined;
        if (attemptsSinceStableSocket > 0) {
          stableTimer = setTimeout(() => {
            stableTimer = undefined;
            attemptsSinceStableSocket = 0;
          }, timerDelay(stableAfter));
        }
        if (onOpen) {
          guarded(() => {
            onOpen(event);
          });
        }
        resolve(value);
      };
      opened.onmessage = (event: MessageEvent<WebSocketMessageData>) => {
        if (abortSignal.aborted) return;
        if (onMessage) {
          guarded(() => {
            onMessage(event.data, event);
          });
        }
        try {
          value.set({ value: read(event.data) });
        } catch (thrown) {
          value.set({ error: asError(thrown) });
        }
      };
      /**
       * Ends the resource's use of this socket after a close the app didn't
       * cause: waits to reconnect, if `reconnect` says to, and settles the
       * stream.
       *
       * @param event - The close.
       */
      const ended = (event: CloseEvent): void => {
        if (socket === opened) {
          socket = undefined;
          protocol.set('');
        }
        // While a reconnect waits, the resource is in its error state.
        const retrying = retryAfter(target, event);
        if (!retrying && event.wasClean && event.code === NORMAL_CLOSURE) {
          // A socket the server closed normally (code 1000) keeps its last value.
          if (!open) resolve(value);
          return;
        }
        const error = closeError(event);
        if (open) value.set({ error });
        else reject(error);
      };

      opened.onclose = (event: CloseEvent) => {
        clearTimers();
        sync();
        // A socket the resource closed itself is no longer its concern.
        if (abortSignal.aborted) return;
        ended(event);
      };

      /**
       * Ends this socket in `delay` ms unless it has opened by then. A timer
       * that fires more than {@link FROZEN_THREAD_LATENESS} past due means
       * the thread was frozen: the socket may have opened meanwhile, with
       * its `open` queued behind this timer, so it waits
       * {@link THAWED_THREAD_GRACE} more, and checks again, before ending it.
       *
       * @param delay - How long, in milliseconds.
       */
      const endUnlessOpenWithin = (delay: number): void => {
        const timerMilliseconds = timerDelay(delay);
        const due = Date.now() + timerMilliseconds;
        connectTimer = setTimeout(() => {
          connectTimer = undefined;
          if (Date.now() - due > FROZEN_THREAD_LATENESS) {
            endUnlessOpenWithin(THAWED_THREAD_GRACE);
            return;
          }
          // The socket is abandoned: nothing it does after is the resource's.
          // The resource settles first, so the outcome never rests on close().
          detach();
          if (socket === opened) readyState.set(CLOSED);
          // CloseEvent has no constructor on some platforms, such as Lynx's
          // main thread, so the close is an object with its fields.
          ended({
            type: 'close',
            code: ABNORMAL_CLOSURE,
            reason: CONNECT_TIMEOUT_REASON,
            wasClean: false,
          } as CloseEvent);
          closeAbandoned();
        }, timerMilliseconds);
      };
      if (connectTimeout !== false) endUnlessOpenWithin(connectTimeout);
    });

  /**
   * Asks `beforeConnect` where to connect, then opens that socket. What it
   * throws fails the attempt, which `reconnect` retries, unless it's a
   * {@link StopConnectingError}; what it returns or throws once the app has
   * cancelled the attempt opens nothing and retries nothing. `reload()`
   * while it runs abandons it, and asks again from attempt 0.
   *
   * @param hook - The `beforeConnect` option.
   * @param target - The resource's URL.
   * @param abortSignal - The resource's signal for this attempt.
   * @returns The stream, once the socket opens or closes cleanly first.
   */
  const connectAfter = async (
    hook: NonNullable<WebSocketResourceOptions<T>['beforeConnect']>,
    target: string | URL,
    abortSignal: AbortSignal,
  ): Promise<Signal<ResourceStreamItem<T | undefined>>> => {
    for (;;) {
      // The hook's own signal: aborted with the resource's, by reload(),
      // and once the hook has failed.
      const hookAbort = new AbortController();
      /** Aborts the hook's signal with the resource's. */
      const forwardAbort = (): void => {
        hookAbort.abort(abortSignal.reason);
      };
      abortSignal.addEventListener('abort', forwardAbort);
      /** Abandons this hook, for reload(). */
      const restart = (): void => {
        hookAbort.abort(
          new DOMException(
            'reload() started a fresh connect; this one is abandoned.',
            'AbortError',
          ),
        );
      };
      restartBeforeConnect = restart;
      let answer: WebSocketConnectTarget;
      try {
        answer = await settledOrAborted(
          hook({
            url: target,
            attempt: attempt(),
            lastClose: lastCloseBeforeRetry,
            signal: hookAbort.signal,
          }),
          hookAbort.signal,
        );
      } catch (thrown) {
        // Angular drops what a cancelled attempt's stream settles with.
        if (abortSignal.aborted) throw thrown;
        // reload() abandoned it, and has already stopped any retry.
        if (hookAbort.signal.aborted) continue;
        hookAbort.abort(
          new DOMException('beforeConnect failed, so its connect is over.', 'AbortError'),
        );
        if (thrown instanceof StopConnectingError) stopRetrying();
        else retryAfter(target);
        throw asError(thrown);
      } finally {
        abortSignal.removeEventListener('abort', forwardAbort);
        if (restartBeforeConnect === restart) restartBeforeConnect = undefined;
      }
      return connect(target, answer.url ?? target, answer.protocols ?? protocols, abortSignal);
    }
  };

  const ref = resource<T | undefined, string | URL | undefined>({
    params: () => {
      const next = typeof url === 'function' ? url() : url;
      latestParams = next;
      return next;
    },
    defaultValue,
    ...(injector ? { injector } : {}),
    stream: ({ params, abortSignal }) => {
      abortSignal.addEventListener('abort', cancelAttempt);
      return beforeConnect
        ? connectAfter(beforeConnect, params, abortSignal)
        : connect(params, params, protocols, abortSignal);
    },
  });
  // Read once the resource exists, so the injection-context check is
  // resource()'s own; no socket opens, and no callback runs, before then.
  const ownerInjector = injector ?? inject(Injector);
  const errorHandler = ownerInjector.get(ErrorHandler);
  ownerInjector.get(DestroyRef).onDestroy(() => {
    destroyed = true;
    stopRetrying();
  });
  const originalReload = ref.reload.bind(ref);
  const originalDestroy = ref.destroy.bind(ref);

  return Object.assign(ref, {
    readyState: readyState.asReadonly(),
    protocol: protocol.asReadonly(),
    reconnecting: reconnecting.asReadonly(),
    attempt: attempt.asReadonly(),
    /**
     * Closes any current socket with 1000, stops any pending reconnect, and
     * connects again to the same URL; while `beforeConnect` runs, abandons
     * it and asks it again.
     *
     * @returns Whether a reload was started.
     */
    reload(): boolean {
      if (restartBeforeConnect) {
        stopRetrying();
        restartBeforeConnect();
        return true;
      }
      const started = originalReload();
      if (started) stopRetrying();
      return started;
    },
    /** Closes the socket with 1000, stops reconnecting, and destroys the resource. */
    destroy(): void {
      destroyed = true;
      stopRetrying();
      originalDestroy();
    },
    /**
     * Sends `data` on the resource's socket.
     *
     * @param data - The message.
     * @throws A `DOMException` named `InvalidStateError` while there's no
     *   socket or while the socket isn't open, and whatever `WebSocket.send()` throws.
     */
    send(data: WebSocketSendData): void {
      if (socket?.readyState !== OPEN) {
        const message = socket
          ? "Failed to execute 'send' on 'WebSocket': The socket is not open."
          : restartBeforeConnect
            ? "Failed to execute 'send' on 'WebSocket': There is no socket yet: beforeConnect hasn't answered."
            : "Failed to execute 'send' on 'WebSocket': There is no socket: the resource has no URL, or is closed.";
        throw new DOMException(message, 'InvalidStateError');
      }
      socket.send(data);
    },
  });
}
