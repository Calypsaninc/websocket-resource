import {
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

/** What {@link webSocketResource} takes besides its URL. */
export interface WebSocketResourceOptions<T> {
  /** The subprotocols to ask the server for, as `new WebSocket()` takes them. */
  readonly protocols?: string | string[];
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
   * Called with every message, in the order they arrive, once `parse` has
   * read it, and before it becomes the resource's value. `value()` is a
   * signal, so readers see only the latest of several messages that arrive
   * close together; a consumer that must see each one, such as a store that
   * applies events in sequence, takes them here. It isn't called for a
   * message `parse` threw on. What it throws goes to Angular's
   * `ErrorHandler`, and the socket and the resource carry on.
   */
  readonly onMessage?: (message: NoInfer<T>, event: MessageEvent<WebSocketMessageData>) => void;
  /** The value before the first message arrives. */
  readonly defaultValue?: NoInfer<T>;
  /**
   * The injector whose destruction closes the socket, for a call outside
   * an injection context.
   */
  readonly injector?: Injector;
}

/**
 * A socket's latest message as a resource ({@link webSocketResource}).
 * `value()` is the latest message, `status()` is `loading` while it
 * connects, `resolved` once it's open and `error` once it failed or closed
 * without the closing handshake, and `error()` says why.
 */
export type WebSocketResourceRef<T> = ResourceRef<T> & {
  /**
   * The socket's `readyState`: `WebSocket.CONNECTING`, `OPEN`, `CLOSING` or
   * `CLOSED`, and `CLOSED` while there's no URL.
   */
  readonly readyState: Signal<number>;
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
 * Why a socket's resource is in its `error` state: it failed, or it closed
 * without the closing handshake (`code` 1006), as when the network drops or
 * the server goes away.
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

/** `WebSocket.CLOSED`, written out so the module needs no `WebSocket` to load. */
const CLOSED = 3;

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
 * constructor), closes the socket with 1000.
 *
 * It needs nothing but Angular and the global `WebSocket`, so it works
 * wherever that is: in a browser, in AngularLynx's apps, and in tests.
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
 * @param options - Its subprotocols, how to read a message, and the rest.
 * @returns The resource.
 * @throws The error `resource()` throws when it's called outside an
 *   injection context without an `injector`.
 */
export function webSocketResource<T>(
  url: WebSocketResourceUrl,
  options: WebSocketResourceOptions<T> = {},
): WebSocketResourceRef<T | undefined> {
  const { parse, onMessage, defaultValue, protocols, binaryType, injector } = options;
  const readyState = signal(CLOSED);
  let socket: WebSocket | undefined;
  // Set once the resource exists, so the injection-context check is
  // resource()'s own; no socket opens before then.
  let errorHandler: ErrorHandler | undefined;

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
   * Opens a socket to `url` for the resource's stream, which settles once
   * the socket opens or closes, and then holds each message.
   *
   * @param to - The URL.
   * @param abortSignal - The resource's signal, aborted for a new URL,
   *   `reload()` or `destroy()`, which closes the socket.
   * @returns The stream, once the socket opens or closes cleanly first.
   */
  const connect = (
    to: string | URL,
    abortSignal: AbortSignal,
  ): Promise<Signal<ResourceStreamItem<T | undefined>>> =>
    new Promise((resolve, reject) => {
      const value: WritableSignal<ResourceStreamItem<T | undefined>> = signal({
        value: defaultValue,
      });
      const opened = new WebSocket(to, protocols);
      socket = opened;
      if (binaryType) opened.binaryType = binaryType;
      let open = false;

      /** Copies the socket's state into `readyState`, while it's still the resource's. */
      const sync = (): void => {
        if (socket === opened) readyState.set(opened.readyState);
      };
      sync();

      opened.onopen = () => {
        open = true;
        sync();
        resolve(value);
      };
      opened.onmessage = (event: MessageEvent<WebSocketMessageData>) => {
        let message: T;
        try {
          message = read(event.data);
        } catch (thrown) {
          value.set({ error: asError(thrown) });
          return;
        }
        if (onMessage) {
          try {
            onMessage(message, event);
          } catch (thrown) {
            errorHandler?.handleError(thrown);
          }
        }
        value.set({ value: message });
      };
      opened.onclose = (event: CloseEvent) => {
        sync();
        if (event.wasClean && event.code !== ABNORMAL_CLOSURE) {
          // A socket the server closed keeps its last value.
          if (!open) resolve(value);
          return;
        }
        const error = new WebSocketResourceError(event.code, event.reason);
        if (open) value.set({ error });
        else reject(error);
      };
      // A new URL, reload() or destroy() closes this socket, before the
      // next one, if any, is opened.
      abortSignal.addEventListener('abort', () => {
        socket = undefined;
        readyState.set(CLOSED);
        opened.close(NORMAL_CLOSURE);
      });
    });

  const ref = resource<T | undefined, string | URL | undefined>({
    params: typeof url === 'function' ? url : () => url,
    defaultValue,
    ...(injector ? { injector } : {}),
    stream: ({ params, abortSignal }) => connect(params, abortSignal),
  });
  if (onMessage) errorHandler = (injector ?? inject(Injector)).get(ErrorHandler);

  return Object.assign(ref, {
    readyState: readyState.asReadonly(),
    /**
     * Sends `data` on the resource's socket.
     *
     * @param data - The message.
     * @throws A `DOMException` named `InvalidStateError` while there's no
     *   socket, and whatever `WebSocket.send()` throws.
     */
    send(data: WebSocketSendData): void {
      if (!socket) {
        throw new DOMException(
          "Failed to execute 'send' on 'WebSocket': There is no socket: the resource has no URL, or is closed.",
          'InvalidStateError',
        );
      }
      socket.send(data);
    },
  });
}
