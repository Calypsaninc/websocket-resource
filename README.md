# @calypsan/websocket-resource

A WebSocket as an Angular [resource](https://angular.dev/guide/signals/resource): the socket's latest message is a signal, and `send()` sends on it. It's to a socket what `httpResource()` is to a request.

- **Signals, no RxJS.** It's built on Angular's `resource({ stream })` and the standard `WebSocket`, and depends on nothing else.
- **A reactive URL.** Pass a function of signals and it reconnects when the URL changes, closing the old socket first.
- **Tied to its injector.** Destroying the component, the injector or the resource itself closes the socket.
- **Every message, and reconnecting, when you want them.** `onMessage` sees each message as it arrives, `onOpen` each open, and `reconnect` opens the socket again after a backoff when it drops.
- **Wherever Angular has a `WebSocket`.** It needs the standard `WebSocket` and nothing else, so the same code runs in the browser, in Ionic and Capacitor apps, in NativeScript apps (with a `WebSocket` polyfill), in AngularLynx apps, under server-side rendering and in tests. [Platforms](#platforms) says what each needs and how it was checked.

## Install

```bash
npm install @calypsan/websocket-resource
```

It needs Angular 20 or later (`@angular/core` `^20.0.0 || ^21.0.0 || ^22.0.0`), whose `resource()` has the `params` and `stream` options it's built on.

## Use it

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

## Platforms

The package touches nothing but Angular and the global `WebSocket`, so a platform needs only a `WebSocket` that behaves as the standard one does.

| Platform              | What it needs                                                          | How it was checked                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Browsers              | Nothing                                                                | The browser tests, against a real WebSocket server: in Chromium on every push, and in WebKit locally                                       |
| Ionic and Capacitor   | Nothing: the app runs in a WebView, whose `WebSocket` is the browser's | Not run in a Capacitor app; the browser tests pass in Chromium and WebKit, the engines behind Android's and iOS's WebViews                 |
| NativeScript          | A `WebSocket` polyfill: `@valor/nativescript-websockets`               | A probe app on the iOS Simulator and an Android phone, against a real WebSocket server; see [NativeScript](#nativescript) for what differs |
| AngularLynx           | Nothing: its apps have a `WebSocket`                                   | Not run from this repository; AngularLynx's documentation says where its `WebSocket` differs                                               |
| Server-side rendering | Nothing, though a socket is usually unwanted there                     | Rendered with `@angular/platform-server` on Node 24; see [Server-side rendering](#server-side-rendering)                                   |
| Tests                 | A fake `WebSocket`, or a real server                                   | This package's own tests do both                                                                                                           |

### Browsers

Any browser Angular supports has the `WebSocket` this package is built on. Nothing to set up.

### Ionic and Capacitor

An Ionic or Capacitor app is a web app in the platform's WebView (WKWebView on iOS, the Android System WebView on Android), and its `WebSocket` is the browser engine's own, so the package works as it does in a browser, with nothing to install.

The browser tests pass in Chromium and in WebKit (Playwright's builds), the engines behind those WebViews. They haven't been run inside a Capacitor app on a device.

### NativeScript

NativeScript (checked with `@nativescript/core` 9.1 and `@nativescript/angular` 22) has no global `WebSocket` of its own. [`@valor/nativescript-websockets`](https://github.com/valor-software/nativescript-plugins/tree/main/packages/nativescript-websockets) adds one, over SocketRocket on iOS and OkHttp on Android. Install it beside this package:

```bash
npm install @calypsan/websocket-resource @valor/nativescript-websockets
```

and import it in `src/polyfills.ts`, after NativeScript's own polyfills and before anything that opens a socket (and before `zone.js`, in an app that still uses it):

```ts
import '@nativescript/core/globals';
import '@nativescript/angular/polyfills';
import '@valor/nativescript-websockets';
```

Then the code is the same as on the web. A probe app made with `ns create --ng` (NativeScript 9.1, Angular 22, the polyfill's 2.0.4) ran against a real WebSocket server on the iOS 27 Simulator and on an Android 17 phone. On both, it opened; echoed text through `parse` and binary with `binaryType: 'arraybuffer'`; gave `onMessage` a burst of 50 messages in order; after the server dropped the connection, went to `reconnecting()`, called `onOpen` again, came back to `reconnecting()` `false` and sent on the new socket; passed the server's close codes and reasons (4001, 1000 and 1011) to `reconnect.when`; and threw an `InvalidStateError` from `send()` without a socket.

Where the polyfill differs from a browser's `WebSocket`:

- **A failed connection has no close code.** When a socket can't connect, as when the server refuses the handshake, the polyfill's `close` event has no `code` or `reason`. The resource fills them in as a browser would, so `error()` is a `WebSocketResourceError` with 1006 and `''`. A dropped connection is the same on Android, and on iOS closes with 1001 and the reason `Stream end encountered`. `reconnect.when` gets the polyfill's own event, so a `when` of your own should not count on its `code`.
- **Binary is always an `ArrayBuffer`.** The polyfill's source has no `Blob`: binary messages arrive as an `ArrayBuffer` whether `binaryType` is `'blob'` or `'arraybuffer'`, and its `send()` throws for a `Blob`. Use `binaryType: 'arraybuffer'`, which is also the polyfill's default.
- **On Android, send a whole buffer.** `send()` with a view onto part of a buffer, such as `bytes.subarray(2, 4)`, throws on Android. Send an `ArrayBuffer`, or a view of a whole one (`bytes.slice(2, 4)` copies). iOS sends the view's bytes.

### AngularLynx

[AngularLynx](https://github.com/Blotch-Smart-Frames/AngularLynx) gives the main thread of the apps `ng build --platform` makes a standard `WebSocket`, over a native module of its iOS and Android shells. Its build keeps that module in an app when one of the app's modules names `WebSocket`, which this package's does, so importing `webSocketResource` is enough, and the code is the same as on the web. Where its `WebSocket` differs from a browser's is in AngularLynx's own documentation.

### Server-side rendering

On the server, the resource opens a socket if the URL gives one and Node has a global `WebSocket` (Node 22 and later; Angular 22 needs Node 22 or later anyway). The render then waits for the socket to open, or to fail, and closes it, with 1000, when the render ends: the HTML shows the resource `resolved`, with `defaultValue`. On Node 20, which Angular 20 and 21 also run on, there's no global `WebSocket`, and the resource is in its `error` state with a `ReferenceError`.

A socket on the server is rarely what a page wants. Return `undefined` from the URL on the server, and the resource stays `idle` there and connects in the browser:

```ts
import { isPlatformBrowser } from '@angular/common';
import { inject, Injectable, PLATFORM_ID } from '@angular/core';
import { webSocketResource } from '@calypsan/websocket-resource';

@Injectable({ providedIn: 'root' })
export class Feed {
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly feed = webSocketResource(() => (this.browser ? 'wss://example.com/feed' : undefined));
}
```

All three cases (a socket on the server, no `WebSocket`, and `idle` on the server) were rendered with `@angular/platform-server` 22 on Node 24, with the global `WebSocket` deleted for the second.

### Tests

In a unit test, stub the global with a fake (`vi.stubGlobal('WebSocket', FakeSocket)` in Vitest) and drive its events, as this package's own unit tests do; or run the test in a browser against a real server, as its browser tests do ([`testing/echo-server.ts`](https://github.com/Calypsaninc/websocket-resource/blob/main/projects/websocket-resource/testing/echo-server.ts) is one, in a few lines of `ws`).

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

`WebSocketResourceRef<T>` is Angular's `ResourceRef<T>` with five more members, `readyState()`, `protocol()`, `reconnecting()`, `attempt()` and `send()`:

| Member           | What it is                                                                                                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `value()`        | The latest message, through `parse` when there is one; `defaultValue`, or `undefined`, before the first.                                                                                                                                                                        |
| `status()`       | `idle` without a URL, `loading` while it connects (`reloading` after `reload()` or a reconnect), `resolved` once it's open (and once the server closes normally with code 1000, keeping the last value), `error` when it fails, drops, or closes with any code other than 1000. |
| `error()`        | A `WebSocketResourceError` with the close `code` and `reason` (1006 for a socket that failed, or closed without the closing handshake), or what `parse` threw for the last message.                                                                                             |
| `readyState()`   | The socket's `readyState`: `WebSocket.CONNECTING`, `OPEN`, `CLOSING` or `CLOSED`, and `CLOSED` while there's no socket.                                                                                                                                                         |
| `protocol()`     | The subprotocol the server chose (`socket.protocol`), or `''` when none was negotiated or no socket is open.                                                                                                                                                                    |
| `reconnecting()` | Whether it's reconnecting: `true` from when a retry is scheduled, and while it connects, until a socket opens, `backoff` gives up, or the app ends it with a new URL, `reload()` or `destroy()`. Always `false` without `reconnect`.                                            |
| `attempt()`      | The retry it's on, the `attempt` given to `backoff`: from 1, and 0 while it isn't reconnecting.                                                                                                                                                                                 |
| `send(data)`     | Sends text, an `ArrayBuffer`, a view or a `Blob`. Throws a `DOMException` named `InvalidStateError` while there's no socket, or while it isn't open.                                                                                                                            |
| `reload()`       | Closes the socket with 1000 and connects again to the same URL.                                                                                                                                                                                                                 |
| `destroy()`      | Closes the socket with 1000, as the destruction of its injector does.                                                                                                                                                                                                           |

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
- **The status.** While a reconnect waits, `status()` is `error`, and `error()` is the `WebSocketResourceError` of the close; while it connects again, `status()` is `reloading`. Once a socket opens, it's `resolved` and the count starts again. If `when(close)` returns `false` or `backoff` gives up, a clean close with code `1000` stays `resolved` with the last value, while any other close enters `error` with `WebSocketResourceError`.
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
