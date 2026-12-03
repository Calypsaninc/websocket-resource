# Changelog

All notable changes to this package are recorded here. It follows [Semantic Versioning](https://semver.org).

## 0.2.0

- `onMessage(data, event)`: an option called once for every message, with its raw data and its `MessageEvent`, in the order they arrive, synchronously as each arrives: before `parse`, and before `value()` changes. `value()` is a signal, so readers see only the latest of messages that arrive close together; `onMessage` is for a consumer that must see each one. It doesn't depend on `parse`, and is called even for a message `parse` then throws on, so a consumer that parses inside it never puts the resource in its `error` state. What it throws goes to Angular's `ErrorHandler`, and the socket and the resource carry on.
- `onOpen(event)`: an option called each time a socket opens, the first time and after `reload()`, a new URL or a reconnect, once `readyState()` is `OPEN` and before `status()` is `resolved`. It's never coalesced, unlike an `effect()` on `readyState()`, so it's the place to catch up on what a reconnect missed. What it throws goes to Angular's `ErrorHandler`.
- `reconnect: { backoff?, when? }`: an option that opens the socket again, through the resource's `reload()`, after `backoff(attempt)` ms when it closes without the app closing it and `when(close)` is true, including a connection that fails before it opens. `attempt` counts from 1 and starts again once a socket opens; a `backoff` that returns `undefined` gives up. By default `when` is any close but a clean 1000, and `backoff` is `exponentialBackoff()`. While it waits, the status is `error` with the close's `WebSocketResourceError`; a new URL, `reload()`, `destroy()` or the injector's destruction cancels it. Off without the option, which leaves the resource as it was.
- `exponentialBackoff({ initial?, max? })`: the default `backoff`, exported to tune: a ceiling from `initial` (1000 ms) doubling to `max` (30 000 ms), with a delay between half and all of it.

## 0.1.0

- `webSocketResource()`: a WebSocket as an Angular resource, on `resource({ stream })` and the standard `WebSocket`, with no other dependency. Its latest message is the value, through an optional `parse`; `readyState()` and `send()` are added to Angular's `ResourceRef`. A URL from signals reconnects when it changes, closing the old socket with 1000, and `undefined` leaves the resource `idle`. Destroying the resource or its injector closes the socket. A socket that fails or drops is an error, a `WebSocketResourceError` with the close `code` and `reason`.
