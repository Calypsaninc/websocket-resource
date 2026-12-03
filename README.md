# @calypsan/websocket-resource

A WebSocket as an Angular [resource](https://angular.dev/guide/signals/resource): the socket's latest message is a signal, and `send()` sends on it. It's to a socket what `httpResource()` is to a request.

- **Signals, no RxJS.** It's built on Angular's `resource({ stream })` and the standard `WebSocket`, and depends on nothing else.
- **A reactive URL.** Pass a function of signals and it reconnects when the URL changes, closing the old socket first.
- **Tied to its injector.** Destroying the component, the injector or the resource itself closes the socket.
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
    parse?: (data: string | ArrayBuffer | Blob) => T;
    onMessage?: (message: T, event: MessageEvent) => void;
    protocols?: string | string[];
    binaryType?: 'blob' | 'arraybuffer';
    defaultValue?: T;
    injector?: Injector;
  },
): WebSocketResourceRef<T | undefined>; // WebSocketResourceRef<T> with a defaultValue
```

`WebSocketResourceRef<T>` is Angular's `ResourceRef<T>` with two more members, `readyState()` and `send()`:

| Member         | What it is                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `value()`      | The latest message, through `parse` when there is one; `defaultValue`, or `undefined`, before the first.                                                                            |
| `status()`     | `idle` without a URL, `loading` while it connects, `resolved` once it's open (and once the server closes it cleanly, keeping the last value), `error` when it fails or drops.       |
| `error()`      | A `WebSocketResourceError` with the close `code` and `reason` (1006 for a socket that failed, or closed without the closing handshake), or what `parse` threw for the last message. |
| `readyState()` | The socket's `readyState`: `WebSocket.CONNECTING`, `OPEN`, `CLOSING` or `CLOSED`, and `CLOSED` while there's no socket.                                                             |
| `send(data)`   | Sends text, an `ArrayBuffer`, a view or a `Blob`. Throws a `DOMException` named `InvalidStateError` while there's no socket, or while it isn't open.                                |
| `reload()`     | Closes the socket with 1000 and connects again to the same URL.                                                                                                                     |
| `destroy()`    | Closes the socket with 1000, as the destruction of its injector does.                                                                                                               |

Outside an injection context, pass `injector`.

### Every message, or the latest

`value()` is a signal, so it holds the latest message: when several arrive before anything reads it, readers see only the last. That's right for a feed of state, such as who's online or a price. When every message matters, such as events a store must apply in sequence, take them in `onMessage`. It's called with each message, in the order they arrive, once `parse` has read it and before it becomes the value:

```ts
readonly room = webSocketResource<RoomEvent>(() => this.roomUrl(), {
  parse: (data) => JSON.parse(data as string) as RoomEvent,
  onMessage: (event) => {
    this.events.apply(event); // every event, in order
  },
});
```

`onMessage` isn't called for a message `parse` threw on. What `onMessage` throws goes to Angular's `ErrorHandler`, and the socket and the resource carry on.

A `parse` that throws puts the resource in its `error` state until the next message. The resource doesn't reconnect by itself: call `reload()`, or change the URL, when `status()` is `error`.

## Compared with the alternatives

|                  | `new WebSocket()`          | rxjs `webSocket()`                            | `webSocketResource()`                                     |
| ---------------- | -------------------------- | --------------------------------------------- | --------------------------------------------------------- |
| Shape            | Event handlers             | An Observable to subscribe to                 | Signals: `value()`, `status()`, `error()`, `readyState()` |
| Lifetime         | Yours to close             | Open while subscribed; yours to unsubscribe   | Closed with its injector, or by `destroy()`               |
| Changing the URL | Close it and open another  | Complete it and make another                  | Automatic, from the URL's signals                         |
| Messages         | Each `event.data`          | Each message, through `JSON.parse` by default | The latest message, through your `parse`                  |
| Errors           | `error` and `close` events | The Observable errors                         | `status()` is `error`, with the close code                |
| Dependencies     | None                       | RxJS                                          | `@angular/core`                                           |

Use the socket itself, or rxjs's `webSocket()`, when every message matters in order, such as a log or a queue of commands: the resource holds only the latest. Use `webSocketResource()` when a template or a `computed()` shows the latest state the server sent.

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
