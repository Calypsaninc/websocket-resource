# Changelog

All notable changes to this package are recorded here. It follows [Semantic Versioning](https://semver.org).

## 0.3.0

- **Breaking:** A clean close with any code other than `1000` (such as `1001` Going Away or `1008` Policy Violation) now puts the resource into its `error` state with a `WebSocketResourceError` (and resets `socket`/`protocol()`), rather than leaving it `resolved`. Normal `1000` closures keep the last value.
- `protocol()`: a readonly signal exposing the subprotocol negotiated by the server (`socket.protocol`), or `''` when none is negotiated or no socket is open.
- Socket & reconnect lifecycle hardening: detaches socket handlers on abort, guards `binaryType` assignment failures with clean teardown, checks `Number.isFinite(delay) && delay >= 0` on `backoff()` returns (forwarding invalid delays to `ErrorHandler`), cancels pending retry timers cleanly on URL changes, `reload()`, `destroy()`, and injector teardown, and ensures `send()` throws `InvalidStateError` unless `readyState === OPEN`.
- CI: pinned GitHub Actions (`actions/checkout`, `actions/setup-node`) to full commit SHAs in `.github/workflows/ci.yml` and `.github/workflows/publish.yml`.

## 0.2.1

- A close event without a `code` or `reason`, as some `WebSocket` polyfills send for a connection that failed (NativeScript's among them), is now a `WebSocketResourceError` with 1006 and `''`, as a browser gives, so `error().code` is always a number.
- Docs: the README presents every platform alike. A new Platforms section says, for the browser, Ionic and Capacitor, NativeScript, AngularLynx, server-side rendering and tests, what each needs and how it was checked. NativeScript needs a `WebSocket` polyfill, `@valor/nativescript-websockets`; with it, the package was run on the iOS Simulator and an Android phone, and the section lists where the polyfill differs from a browser's `WebSocket` (a failed connection's close has no code, which the resource now fills in, binary is always an `ArrayBuffer`, and Android can't send part of a buffer). Server-side rendering opens a socket on Node 22 and later, and the section shows how to leave the resource `idle` on the server instead. The package's description and keywords name the platforms too. Its behaviour is unchanged.

## 0.2.0

- `onMessage(data, event)`: an option called once for every message, with its raw data and its `MessageEvent`, in the order they arrive, synchronously as each arrives: before `parse`, and before `value()` changes. `value()` is a signal, so readers see only the latest of messages that arrive close together; `onMessage` is for a consumer that must see each one. It doesn't depend on `parse`, and is called even for a message `parse` then throws on, so a consumer that parses inside it never puts the resource in its `error` state. What it throws goes to Angular's `ErrorHandler`, and the socket and the resource carry on.
- `onOpen(event)`: an option called each time a socket opens, the first time and after `reload()`, a new URL or a reconnect, once `readyState()` is `OPEN` and before `status()` is `resolved`. It's never coalesced, unlike an `effect()` on `readyState()`, so it's the place to catch up on what a reconnect missed. What it throws goes to Angular's `ErrorHandler`.
- `reconnect: { backoff?, when? }`: an option that opens the socket again, through the resource's `reload()`, after `backoff(attempt)` ms when it closes without the app closing it and `when(close)` is true, including a connection that fails before it opens. `attempt` counts from 1 and starts again once a socket opens; a `backoff` that returns `undefined` gives up. By default `when` is any close but a clean 1000, and `backoff` is `exponentialBackoff()`. While it waits, the status is `error` with the close's `WebSocketResourceError`; a new URL, `reload()`, `destroy()` or the injector's destruction cancels it. Off without the option, which leaves the resource as it was.
- `reconnecting()` and `attempt()`: signals on the resource. `reconnecting()` is `true` from when a retry is scheduled, and while it connects, until a socket opens, `backoff` gives up (it returns `undefined`, or `when` or `backoff` throws), or the app ends it with a new URL, `reload()`, `destroy()` or the injector's destruction; always `false` without `reconnect`. `attempt()` is the retry it's on, the `attempt` given to `backoff`, and 0 while it isn't reconnecting.
- `exponentialBackoff({ initial?, max? })`: the default `backoff`, exported to tune: a ceiling from `initial` (1000 ms) doubling to `max` (30 000 ms), with a delay between half and all of it.

## 0.1.0

- `webSocketResource()`: a WebSocket as an Angular resource, on `resource({ stream })` and the standard `WebSocket`, with no other dependency. Its latest message is the value, through an optional `parse`; `readyState()` and `send()` are added to Angular's `ResourceRef`. A URL from signals reconnects when it changes, closing the old socket with 1000, and `undefined` leaves the resource `idle`. Destroying the resource or its injector closes the socket. A socket that fails or drops is an error, a `WebSocketResourceError` with the close `code` and `reason`.
