# @calypsan/websocket-resource

A WebSocket as an Angular [resource](https://angular.dev/guide/signals/resource): the socket's latest message is a signal, and `send()` sends on it. It's to a socket what `httpResource()` is to a request.

- **Signals, no RxJS.** It's built on Angular's `resource({ stream })` and the standard `WebSocket`, and depends on nothing else.
- **A reactive URL.** Pass a function of signals and it reconnects when the URL changes, closing the old socket first.
- **Tied to its injector.** Destroying the component, the injector or the resource itself closes the socket.
- **Every message, and reconnecting, when you want them.** `onMessage` sees each message as it arrives, `onOpen` each open, and `reconnect` opens the socket again after a backoff when it drops.
- **The same everywhere.** It runs wherever `WebSocket` does: in the browser, in [AngularLynx](https://github.com/Blotch-Smart-Frames/AngularLynx) apps on iOS and Android, and in tests.

## Install

```bash
npm install @calypsan/websocket-resource
```

It needs Angular 20 or later (`@angular/core` `^20.0.0 || ^21.0.0 || ^22.0.0`), whose `resource()` has the `params` and `stream` options it's built on.

## Use it on the web

```ts
import { Component, signal } from '@angular/core';
import { webSocketResource } from '@calypsan/websocket-resource';

interface ChatMessage {
  readonly author: string;
  readonly text: string;
}

@Component({
  selector: 'app-chat',
  template: `
    @switch (chat.status()) {
      @case ('loading') {
        <p>Connecting…</p>
      }
      @case ('error') {
        <p>Disconnected: {{ chat.error()?.message }}</p>
        <button (click)="chat.reload()">Reconnect</button>
      }
      @default {
        @if (chat.value(); as message) {
          <p>{{ message.author }}: {{ message.text }}</p>
        }
        <button (click)="post('Hello')">Say hello</button>
      }
    }
  `,
})
export class Chat {
  readonly room = signal('general');

  readonly chat = webSocketResource<ChatMessage>(
    () => `wss://chat.example.com/rooms/${this.room()}`,
    { parse: (data) => JSON.parse(data as string) as ChatMessage },
  );

  post(text: string): void {
    this.chat.send(JSON.stringify({ text }));
  }
}
```

Setting `room` closes the socket with code 1000 and opens one to the new room. Returning `undefined` from the URL function closes the socket and leaves the resource `idle`, which is how to connect only once something is known, such as the signed-in user.

## Use it in AngularLynx

The code is the same. AngularLynx gives Lynx's main thread a standard `WebSocket` in the apps `ng build --platform` makes, over a native module of its iOS and Android shells, and its build keeps that module in an app when one of the app's modules names `WebSocket`. This package's module does, so importing `webSocketResource` is enough:

```ts
import { Component } from '@angular/core';
import { LYNX_ELEMENTS } from '@blotch/angular-lynx';
import { webSocketResource } from '@calypsan/websocket-resource';

@Component({
  selector: 'app-prices',
  schemas: [LYNX_ELEMENTS],
  template: `<text>{{ prices.value() || '…' }}</text>`,
})
export class Prices {
  readonly prices = webSocketResource<string>('wss://prices.example.com/feed', {
    defaultValue: '',
  });
}
```

Where AngularLynx's `WebSocket` differs from a browser's is in AngularLynx's own documentation.

## API

```ts
function webSocketResource<T = WebSocketMessageData>(
  url: string | URL | (() => string | URL | undefined),
  options?: {
    parse?: (data: WebSocketMessageData) => T;
    onMessage?: (data: WebSocketMessageData, event: MessageEvent) => void;
    onOpen?: (event: Event) => void;
    reconnect?: {
      backoff?: (attempt: number) => number | undefined; // default: exponentialBackoff()
      when?: (close: CloseEvent) => boolean; // default: any close but a clean 1000
    };
    protocols?: string | string[];
    binaryType?: 'blob' | 'arraybuffer';
    defaultValue?: T;
    injector?: Injector;
  },
): WebSocketResourceRef<T | undefined>; // WebSocketResourceRef<T> with a defaultValue

function exponentialBackoff(options?: {
  initial?: number; // 1000 ms
  max?: number; // 30 000 ms
}): (attempt: number) => number;

type WebSocketMessageData = string | ArrayBuffer | Blob;
```

| Option         | What it does                                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parse`        | Turns a message's data into the value, such as `JSON.parse`. One that throws puts the resource in its `error` state until the next message.                             |
| `onMessage`    | Called with every message's raw data, in order, as each arrives: before `parse` and before `value()` changes, and whether or not `parse` then throws.                   |
| `onOpen`       | Called each time a socket opens: the first time, and after `reload()`, a new URL or a reconnect. Called once `readyState()` is `OPEN`, before `status()` is `resolved`. |
| `reconnect`    | Opens the socket again, after `backoff(attempt)` ms, when it closes without the app closing it. Off by default.                                                         |
| `protocols`    | The subprotocols to ask for, as `new WebSocket()` takes them.                                                                                                           |
| `binaryType`   | `'blob'`, the default, or `'arraybuffer'`.                                                                                                                              |
| `defaultValue` | The value before the first message.                                                                                                                                     |
| `injector`     | The injector whose destruction closes the socket, outside an injection context.                                                                                         |

What `onMessage`, `onOpen`, `when` and `backoff` throw goes to Angular's `ErrorHandler`; the socket and the resource carry on (a `when` or `backoff` that throws gives up reconnecting).

`WebSocketResourceRef<T>` is Angular's `ResourceRef<T>` with four more members, `readyState()`, `reconnecting()`, `attempt()` and `send()`:

| Member           | What it is                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `value()`        | The latest message, through `parse` when there is one; `defaultValue`, or `undefined`, before the first.                                                                                                                             |
| `status()`       | `idle` without a URL, `loading` while it connects (`reloading` after `reload()` or a reconnect), `resolved` once it's open (and once the server closes it cleanly, keeping the last value), `error` when it fails or drops.          |
| `error()`        | A `WebSocketResourceError` with the close `code` and `reason` (1006 for a socket that failed, or closed without the closing handshake), or what `parse` threw for the last message.                                                  |
| `readyState()`   | The socket's `readyState`: `WebSocket.CONNECTING`, `OPEN`, `CLOSING` or `CLOSED`, and `CLOSED` while there's no socket.                                                                                                              |
| `reconnecting()` | Whether it's reconnecting: `true` from when a retry is scheduled, and while it connects, until a socket opens, `backoff` gives up, or the app ends it with a new URL, `reload()` or `destroy()`. Always `false` without `reconnect`. |
| `attempt()`      | The retry it's on, the `attempt` given to `backoff`: from 1, and 0 while it isn't reconnecting.                                                                                                                                      |
| `send(data)`     | Sends text, an `ArrayBuffer`, a view or a `Blob`. Throws a `DOMException` named `InvalidStateError` while there's no socket, or while it isn't open.                                                                                 |
| `reload()`       | Closes the socket with 1000 and connects again to the same URL.                                                                                                                                                                      |
| `destroy()`      | Closes the socket with 1000, as the destruction of its injector does.                                                                                                                                                                |

Outside an injection context, pass `injector`.

### Every message, or the latest

`value()` is a signal, so it holds the latest message: when several arrive before anything reads it, readers see only the last. That's right for a feed of state, such as who's online or a price. When every message matters, such as events a store must apply in sequence, read them in `onMessage`. It's called once for each message, with its raw data, in the order they arrive, synchronously as each arrives, before `parse` and before `value()` changes.

`onMessage` doesn't depend on `parse`: it's called even for a message `parse` then throws on, and `parse` only feeds `value()`. So a consumer that must see every message parses inside `onMessage`, where it decides what a bad message means, and a bad message never puts the resource into its `error` state. Pair it with `onOpen`, called on every open, to catch up on what the socket missed while it was closed:

```ts
interface RoomEvent {
  readonly seq: number;
  readonly kind: string;
  readonly payload: unknown;
}

@Injectable({ providedIn: 'root' })
export class RoomEvents {
  private readonly store = inject(RoomStore);

  readonly socket = webSocketResource(() => this.store.url(), {
    onMessage: (data) => {
      let event: RoomEvent;
      try {
        event = JSON.parse(data as string) as RoomEvent;
      } catch {
        return; // or log it: the resource stays as it is
      }
      if (event.seq !== this.store.lastSeq() + 1) {
        void this.store.resync(); // a gap: fetch what was missed
        return;
      }
      this.store.apply(event); // every event, in order
    },
    onOpen: () => {
      void this.store.resync(); // catch up on what a reconnect missed
    },
    reconnect: {},
  });
}
```

`onOpen` is never coalesced. An `effect()` that reads `readyState()` runs only at change detection, so it misses a socket that drops and opens again in between; `onOpen` doesn't. It's called once `readyState()` is `OPEN`, and before `status()` is `resolved`.

What `onMessage` or `onOpen` throws goes to Angular's `ErrorHandler`, and the socket and the resource carry on.

### Reconnecting

Without `reconnect`, the resource doesn't reconnect by itself: call `reload()`, or change the URL, when `status()` is `error`. With it, a socket that closes without the app closing it (that is, not for a new URL, `reload()` or `destroy()`) is opened again after a delay, through the resource's own `reload()`, so `onOpen` is called and the status moves as it would for one:

```ts
readonly prices = webSocketResource<Price>('wss://prices.example.com/feed', {
  parse: (data) => JSON.parse(data as string) as Price,
  reconnect: {
    backoff: exponentialBackoff({ initial: 500, max: 10_000 }),
    when: (close) => close.code !== 4401, // the server's "sign in again"
  },
});
```

- **When.** `when(close)` decides, given the `CloseEvent`. By default it's any close but a clean one with code 1000, which is a server saying it's done. A connection that fails before it ever opens counts too.
- **How long.** `backoff(attempt)` gives the delay in milliseconds before the `attempt`th try since a socket last opened, counting from 1; returning `undefined` gives up, leaving the resource as it would be without `reconnect`. The default, `exponentialBackoff()`, waits between half and all of a ceiling that starts at 1 s and doubles to 30 s; the jitter keeps clients a server dropped together from coming back together. `exponentialBackoff({ initial, max })` tunes it.
- **The status.** While it waits, `status()` is `error`, and `error()` is the `WebSocketResourceError` of the close; while it connects again, `status()` is `reloading`. Once a socket opens, it's `resolved` and the count starts again.
- **Reconnecting, or disconnected.** `reconnecting()` is `true` from when a retry is scheduled until a socket opens, `backoff` gives up, or the app ends it, and `attempt()` is the retry it's on. Both are `false` and 0 once a socket opens and after giving up, so `reconnecting()` tells an `error` that's being retried from one that isn't.
- **Cancelling.** A new URL, `reload()`, `destroy()` or the destruction of the injector cancels a reconnect that's waiting, and `reconnecting()` is `false` again. There's never more than one socket, or one reconnect waiting, at a time.

A template can show the difference, and offer to try now:

```ts
@Component({
  selector: 'app-connection',
  template: `
    @if (feed.reconnecting()) {
      <p>Reconnecting… (attempt {{ feed.attempt() }})</p>
      <button (click)="feed.reload()">Retry now</button>
    } @else if (feed.status() === 'error') {
      <p>Disconnected: {{ feed.error()?.message }}</p>
      <button (click)="feed.reload()">Retry</button>
    }
  `,
})
export class Connection {
  readonly feed = webSocketResource('wss://example.com/feed', { reconnect: {} });
}
```

`reload()` connects at once, and ends the reconnecting: if that socket drops too, the count starts again from 1. While a retry is connecting, `status()` is `reloading`, and `reload()` does nothing.

## Compared with the alternatives

|                  | `new WebSocket()`          | rxjs `webSocket()`                            | `webSocketResource()`                                     |
| ---------------- | -------------------------- | --------------------------------------------- | --------------------------------------------------------- |
| Shape            | Event handlers             | An Observable to subscribe to                 | Signals: `value()`, `status()`, `error()`, `readyState()` |
| Lifetime         | Yours to close             | Open while subscribed; yours to unsubscribe   | Closed with its injector, or by `destroy()`               |
| Changing the URL | Close it and open another  | Complete it and make another                  | Automatic, from the URL's signals                         |
| Messages         | Each `event.data`          | Each message, through `JSON.parse` by default | The latest as `value()`, and each one in `onMessage`      |
| Errors           | `error` and `close` events | The Observable errors                         | `status()` is `error`, with the close code                |
| Reconnecting     | Yours to write             | `retry()` and `repeat()` operators            | `reconnect`, with a backoff                               |
| Dependencies     | None                       | RxJS                                          | `@angular/core`                                           |

Use `webSocketResource()` when a template or a `computed()` shows the latest state the server sent, and add `onMessage` when something must also see every message in order. Use rxjs's `webSocket()` when the messages are a stream you compose with operators.

## Contributing

```bash
npm ci
npm run build          # ng build: the Angular Package Format, in dist/websocket-resource
npm run test:node      # the unit tests, against a fake WebSocket
npm run test:browser   # in Chromium, against a real WebSocket server
npm run lint
npm run typecheck
npm run format:check
```

The browser tests need Playwright's Chromium (`npx playwright install --only-shell chromium`). The CI workflow runs all of these on each push and pull request.

Releases go out from a GitHub release. The Publish workflow stages the version on npm through npm's trusted publishing, with provenance and no token (the trusted publisher for `Calypsaninc/websocket-resource`, `publish.yml`, environment `npm`, may only stage). A maintainer then approves it on npmjs.com, or with `npm stage approve`, before it can be installed. The workflow runs while the repository variable `NPM_TRUSTED_PUBLISHING` is `true`.

## Licence

[MIT](LICENSE) © Simon Hull
