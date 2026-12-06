# @calypsan/websocket-resource

A WebSocket as an Angular [resource](https://angular.dev/guide/signals/resource): the socket's latest message is a signal, and `send()` sends on it. It's to a socket what `httpResource()` is to a request.

- **Signals, no RxJS.** It's built on Angular's `resource({ stream })` and the standard `WebSocket`, and depends on nothing else.
- **A reactive URL.** Pass a function of signals and it reconnects when the URL changes, closing the old socket first.
- **Tied to its injector.** Destroying the component, the injector or the resource itself closes the socket.
- **Every message, and reconnecting, when you want them.** `onMessage` sees each message as it arrives, `onOpen` each open, and `reconnect` opens the socket again after a backoff when it drops.
- **A fresh credential for every connect.** `beforeConnect` runs before each socket, so a one-time ticket or a short-lived token reaches every connect and reconnect without a reactive URL that would drop a healthy socket each time the credential changes.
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
| AngularLynx           | Nothing: its apps have a `WebSocket`                                   | A probe app on the Android 17 emulator and the iOS 27 Simulator, against a real WebSocket server; see [AngularLynx](#angularlynx)          |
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

A probe app (`@blotch/angular-lynx` 22.3.5, Lynx 4.1.0, Angular 22.3, this package's 0.3.0, release builds) ran against a real WebSocket server on the Android 17 emulator (API 37, x86_64) and the iOS 27 Simulator, in `Calypsaninc/mobile-proving`. A control build of the same app without this package dropped the socket module; with it, the module was kept, though no code of the app's own named `WebSocket`. On both, the resource opened, and `protocol()` was the subprotocol the server chose; it echoed text through `onMessage`, and binary as an `ArrayBuffer` with `binaryType: 'arraybuffer'` (and as a real `Blob` with the default `'blob'`); it sent a view onto part of a buffer as just those bytes; it gave `onMessage` a burst of 50 messages in order; it passed the server's close codes and reasons (4001, 1000 and 1011) to `reconnect.when`; a refused or failed handshake gave a 1006 close with `''`, as a browser does; and `send()` without a socket threw an `InvalidStateError`. With the app in the background for 30 s and 90 s, the socket stayed open on both, and answered at once on return.

Where it differed, and what the package does about it:

- **A fractional timer delay fires at once.** On AngularLynx 22.3.5, `setTimeout(fn, 750.5)` fires after 0–1 ms, where `setTimeout(fn, 750)` waits 750 ms. `exponentialBackoff()`'s jittered delays are almost always fractions, so with 0.3.0 a server that went away for 20 s got 460 reconnects on Android and 1,180 on iOS. The resource now gives every timer a whole number of milliseconds (rounded up, so it never waits less than `backoff` asked), whatever a `backoff` of your own returns.
- **A handshake the server never answers.** iOS gave up on one after about 61 s; Android never did, and 0.3.0 stayed `loading` for good. `connectTimeout` (10 s by default) now ends it as a 1006 close, and `reconnect`, if on, takes over.
- **Auth goes in the URL or a subprotocol.** The native handshake takes no headers. iOS sends the system's cookies with it, and Android sends none, so a cookie can't authorise a socket on Android. Put a one-time ticket in the URL's query, or a token in a subprotocol, from `beforeConnect` (see [Authorising each connect](#authorising-each-connect)).
- **iOS freezes a backgrounded app's JS thread.** On resume, timers that came due while frozen fire before the socket events queued meanwhile, so with 0.4.0 a handshake that completed while the app was in the background was closed as a `connectTimeout` the moment it came back, and reconnected after a backoff (1.7 s later on the iOS Simulator). A connect timer that fires more than a second late now waits one more second for those events before it times out.
- **No `CloseEvent` or `MessageEvent` constructors.** The main thread has the events, but not their constructors. The resource builds none: the close it gives `reconnect.when` for a `connectTimeout` is a plain object with `type`, `code`, `reason` and `wasClean`.

The probe app ran 0.3.0. The fixes for fractional timers, a socket that closes at once (`stableAfter`) and a stalled handshake were run on both devices again with 0.4.0: 6 reconnects in a 20 s outage rather than 460, and a stalled handshake closed at 10.0 s. The fix for a frozen thread is covered by this package's tests, and hasn't yet been run on a device.

### Server-side rendering

On the server, the resource opens a socket if the URL gives one and Node has a global `WebSocket` (Node 22 and later; Angular 22 needs Node 22 or later anyway). The render then waits for the socket to open, or to fail (at most `connectTimeout`, 10 s by default), and closes it, with 1000, when the render ends: the HTML shows the resource `resolved`, with `defaultValue`. On Node 20, which Angular 20 and 21 also run on, there's no global `WebSocket`, and the resource is in its `error` state with a `ReferenceError`.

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
    beforeConnect?: (context: {
      url: string | URL; // what the URL gave
      attempt: number; // 0, or the retry this is
      lastClose: CloseEvent | undefined; // the close that led to this retry
      signal: AbortSignal; // aborted by a new URL or destroy()
    }) => WebSocketConnectTarget | PromiseLike<WebSocketConnectTarget>;
    reconnect?: {
      backoff?: (attempt: number) => number | undefined; // default: exponentialBackoff()
      when?: (close: CloseEvent) => boolean; // default: any close but a clean 1000
      stableAfter?: number; // default: 5000 ms
    };
    connectTimeout?: number | false; // default: 10 000 ms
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

interface WebSocketConnectTarget {
  url?: string | URL; // default: the URL the resource's URL gave
  protocols?: string | string[]; // default: the protocols option
}

class StopConnectingError extends Error {
  constructor(cause?: unknown); // thrown by beforeConnect to stop connecting
}

type WebSocketMessageData = string | ArrayBuffer | Blob;
```

| Option           | What it does                                                                                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parse`          | Turns a message's data into the value, such as `JSON.parse`. One that throws puts the resource in its `error` state until the next message.                                                               |
| `onMessage`      | Called with every message's raw data, in order, as each arrives: before `parse` and before `value()` changes, and whether or not `parse` then throws.                                                     |
| `onOpen`         | Called each time a socket opens: the first time, and after `reload()`, a new URL or a reconnect. Called once `readyState()` is `OPEN`, before `status()` is `resolved`.                                   |
| `beforeConnect`  | Called, and awaited, before every socket; returns the URL and subprotocols for that socket only. What it throws is a failed attempt, which `reconnect` retries; a `StopConnectingError` stops connecting. |
| `reconnect`      | Opens the socket again, after `backoff(attempt)` ms, when it closes without the app closing it. Off by default.                                                                                           |
| `connectTimeout` | How long a socket may take to open, in ms: 10 000 by default, or `false` to wait as long as the platform does. Past it, the socket ends as a 1006 close with the reason `'connect timeout'`.              |
| `protocols`      | The subprotocols to ask for, as `new WebSocket()` takes them.                                                                                                                                             |
| `binaryType`     | `'blob'`, the default, or `'arraybuffer'`.                                                                                                                                                                |
| `defaultValue`   | The value before the first message.                                                                                                                                                                       |
| `injector`       | The injector whose destruction closes the socket, outside an injection context.                                                                                                                           |

What `onMessage`, `onOpen`, `when` and `backoff` throw goes to Angular's `ErrorHandler`; the socket and the resource carry on (a `when` or `backoff` that throws gives up reconnecting). What `beforeConnect` throws is the resource's `error()` instead, and a failed attempt (see [Authorising each connect](#authorising-each-connect)).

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
- **How long.** `backoff(attempt)` gives the delay in milliseconds before the `attempt`th try since a socket last stayed open (see below), counting from 1; returning `undefined` gives up, leaving the resource as it would be without `reconnect`. The timer gets it rounded up to a whole millisecond, since some platforms (AngularLynx's) fire a timer with a fractional delay at once, and capped at the longest delay a timer takes. The default, `exponentialBackoff()`, waits between half and all of a ceiling that starts at 1 s and doubles to 30 s; the jitter keeps clients a server dropped together from coming back together. `exponentialBackoff({ initial, max })` tunes it.
- **A socket that closes at once.** The count starts again from 1 only once a socket has stayed open for `stableAfter` ms, 5000 by default. A socket that closes sooner counts as one more failed attempt, so the backoff keeps growing. That's the usual way a server refuses a stale token: it accepts the handshake and closes at once with a code of its own, since a refused handshake reaches the client only as a 1006 close. Such a close comes within a round trip of the open, and 5 s is far past that. Retrying with the same URL won't fix a stale token, though: put the credential in `beforeConnect`, which every retry asks again (see [Authorising each connect](#authorising-each-connect)), or, without it, return `false` from `when` for the server's auth codes. `stableAfter: 0` comes close to 0.3.0's behaviour of counting from 1 again as soon as a socket opens; the one difference is that a close in the same tick as the open still counts as a failed attempt.
- **The status.** While a reconnect waits, `status()` is `error`, and `error()` is the `WebSocketResourceError` of the close; while it connects again, `status()` is `reloading`. Once a socket opens, it's `resolved`, `reconnecting()` is `false` and `attempt()` is 0, though the count behind `backoff` carries on until the socket has stayed open for `stableAfter`. If `when(close)` returns `false` or `backoff` gives up, a clean close with code `1000` stays `resolved` with the last value, while any other close enters `error` with `WebSocketResourceError`.
- **Reconnecting, or disconnected.** `reconnecting()` is `true` from when a retry is scheduled until a socket opens, `backoff` gives up, or the app ends it, and `attempt()` is the retry it's on. Both are `false` and 0 once a socket opens and after giving up, so `reconnecting()` tells an `error` that's being retried from one that isn't.
- **A handshake that never answers.** A socket that hasn't opened within `connectTimeout` (10 s by default) is closed, and ends as one that failed to connect: `error()` is a `WebSocketResourceError` with 1006 and the reason `'connect timeout'`, and `when` gets a close with that code and reason and `wasClean` `false`, so the default `when` reconnects. Without it, a socket waits as long as the platform does: iOS gives up after about a minute, and Android, and a browser on a half-open network, may wait far longer. `connectTimeout: false` turns it off. The timeout is wall-clock time, with one exception for a frozen app. When the timer fires more than a second past due, because the app's JS thread was frozen (as iOS freezes an app in the background), the socket gets one more second after the thread resumes before it times out, so a handshake that completed while the app was frozen opens rather than being closed. A freeze that holds the timer up by a second or less gets no extra time: the socket times out as soon as the timer fires.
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

`reload()` connects at once, and ends the reconnecting: if that socket drops too, the count starts again from 1. While a retry is connecting, `status()` is `reloading`, and `reload()` does nothing, except while `beforeConnect` runs, where it abandons the hook and asks again (see [Authorising each connect](#authorising-each-connect)).

### Authorising each connect

A socket's credential usually can't go in a header: a browser's `WebSocket` takes none, and neither do the native sockets of AngularLynx and NativeScript. It goes in the URL's query or in a subprotocol, and it expires. Putting it in the reactive URL works badly: a refreshed token changes the URL, which closes a healthy socket to open another, and a retry after the server refuses a stale one reuses it.

`beforeConnect` is the place for it. It's called before every socket, and awaited, and what it returns is used for that socket only. The reactive URL stays the identity, which room to join, or `undefined` while signed out, and changing it still reconnects. Here it fetches a one-time ticket for each connect:

```ts
import { Injectable, inject, signal } from '@angular/core';
import { StopConnectingError, webSocketResource } from '@calypsan/websocket-resource';

@Injectable({ providedIn: 'root' })
export class LiveRoom {
  private readonly session = inject(Session);
  readonly room = signal('general');

  readonly socket = webSocketResource(
    () => (this.session.signedIn() ? `wss://api.example.com/live/${this.room()}` : undefined),
    {
      beforeConnect: async ({ url, signal }) => {
        const response = await fetch('/api/socket-ticket', {
          method: 'POST',
          // Cancelled by a new URL, reload() or destroy(), and given up after 5 s.
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        const refusal = new Error(`No socket ticket: HTTP ${String(response.status)}.`);
        // Signed out or not allowed: retrying won't help.
        if (response.status === 401 || response.status === 403) {
          throw new StopConnectingError(refusal);
        }
        if (!response.ok) throw refusal; // a 5xx, say: retried with the backoff
        const { ticket } = (await response.json()) as { ticket: string };
        // A copy, so the URL the resource was given is never changed.
        const withTicket = new URL(url);
        withTicket.searchParams.set('ticket', ticket);
        return { url: withTicket };
      },
      reconnect: {},
    },
  );
}
```

- **When it runs.** Before every socket: the first, and each after `reload()`, a new URL or a reconnect. Each retry asks again, so a ticket is never used twice. A server that refuses one fails the handshake (an HTTP 401 reaches the client as a 1006 close), and the retry fetches a fresh one. It's never called while the URL is `undefined`, so returning `undefined` on the server still means no socket there.
- **What it's given.** `url`, what the reactive URL gave; `attempt`, 0 for a first connect, `reload()` or a new URL and `n` for the `n`th retry; `lastClose`, the close that led to this retry, such as a server's 4001 for a stale token, to force a refresh rather than use a cached one; a retry after the hook itself failed keeps the close before it, so a 4001 then a failed refresh still says 4001, and it may be a plain object with `type`, `code`, `reason` and `wasClean` rather than a real `CloseEvent`; and `signal`, which a new URL, `reload()` or `destroy()` aborts, as does the hook's own failure. Pass `signal` to a fetch: what the hook returns or throws once it's aborted opens no socket and retries nothing.
- **What it returns.** `{ url?, protocols? }`, either or both, synchronously or as a promise. What it leaves out is the resource's own URL and the `protocols` option.
- **While it runs.** `status()` is `loading` (`reloading` for a retry), `readyState()` is `CLOSED`, and `send()` throws: there's no socket yet. `connectTimeout` hasn't started; it times only the handshake, from when the socket is made, so the hook should give up in good time on its own, as `AbortSignal.timeout()` does in the examples (`AbortSignal.any()` and `AbortSignal.timeout()` are in current browsers and Node 20; check that a native platform has them before relying on them there). `reload()` abandons a hook that's still running, even one that never settles, and asks it again from attempt 0, so a "Retry now" button always works.
- **Untracked.** Signals it reads don't reconnect anything, so refreshing a token never touches an open socket: the next connect, whenever it comes, asks again.
- **When it fails.** What it throws, or rejects with, is `error()`, and counts as a failed attempt: `reconnect` retries it after `backoff(attempt)`, as for a socket that failed to connect, since a ticket fetch on a flaky network fails as often as the socket does. `reconnect.when` isn't asked: it judges closes, and there was none. Without `reconnect`, the resource stays in its `error` state until `reload()` or a new URL.
- **Stopping.** Some failures won't get better by retrying, such as a session that has closed. Throw a `StopConnectingError` for those, with the error that said so as its cause: the resource enters its `error` state with it, `reconnecting()` is `false`, and nothing connects until the URL changes or `reload()` is called. Its message says that, and why: `beforeConnect stopped connecting: This session has been closed. The resource connects again when its URL changes or reload() is called.`

#### With better-auth-native

better-auth-native (0.3.0 and later) issues one-time socket tickets: `ticket({ signal })` answers `{ ticket, expiresAt }` from `POST /native/ticket`, good for 30 seconds and one handshake, sent as `?ticket=`. It rejects with `SessionClosedError` only when the session is over (signed out, or closed), and with a `TicketError` (offline, rate limited, refused) or another error for everything else. The first should stop the socket, and the rest be retried. Here `NATIVE_CREDENTIALS` stands for however your app provides its `NativeCredentials` (or a signed-in `Session`, which has the same `ticket()`):

```ts
import { Injectable, InjectionToken, inject, signal } from '@angular/core';
import { NativeCredentials, SessionClosedError } from '@calypsaninc/better-auth-native-client';
import { StopConnectingError, webSocketResource } from '@calypsan/websocket-resource';

export const NATIVE_CREDENTIALS = new InjectionToken<NativeCredentials>('NativeCredentials');

@Injectable({ providedIn: 'root' })
export class LiveRoom {
  private readonly credentials = inject(NATIVE_CREDENTIALS);
  readonly room = signal('general');

  readonly socket = webSocketResource(() => `wss://api.example.com/live/${this.room()}`, {
    beforeConnect: async ({ url, signal }) => {
      try {
        const { ticket } = await this.credentials.ticket({
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        const withTicket = new URL(url);
        withTicket.searchParams.set('ticket', ticket);
        return { url: withTicket };
      } catch (error) {
        // Signed out, or the session closed: stop until the app reloads or changes the URL.
        if (error instanceof SessionClosedError) throw new StopConnectingError(error);
        throw error; // offline, say: retried with the backoff
      }
    },
    reconnect: {},
  });
}
```

A URL that turns `undefined` when the user signs out stops the socket too; the `StopConnectingError` covers a session that closes while a connect is under way, before the URL has changed. A ticket ends up in server and proxy access logs, which is harmless once it's used up. In a browser, Better Auth's client asks for one with `native.ticket()` through `nativeClient()`. With better-auth-angular on AngularLynx, `injectLynxAuthorization().ticket()` is planned to do the same once its `/lynx` entry point ships.

#### A token in a subprotocol

For a server that takes a token in a subprotocol instead, return the protocols. A subprotocol `new WebSocket()` refuses, such as one with base64 padding, throws a `SyntaxError`, which is a failed attempt like any other:

```ts
beforeConnect: async () => ({ protocols: ['app.v1', `bearer.${await auth.accessToken()}`] }),
```

A subprotocol must be an HTTP token: letters, digits and ``!#$%&'*+-.^_`|~``, with no `/`, `=` or spaces. A JWT (base64url) fits; a standard base64 token must be re-encoded first.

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
