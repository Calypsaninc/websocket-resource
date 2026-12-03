# Changelog

All notable changes to this package are recorded here. It follows [Semantic Versioning](https://semver.org).

## 0.2.0

- `onMessage`: an option called with every message, in the order they arrive, after `parse` and before it becomes the value. `value()` is a signal, so readers see only the latest of messages that arrive close together; `onMessage` is for a consumer that must see each one. What it throws goes to Angular's `ErrorHandler`, and the socket and the resource carry on.

## 0.1.0

- `webSocketResource()`: a WebSocket as an Angular resource, on `resource({ stream })` and the standard `WebSocket`, with no other dependency. Its latest message is the value, through an optional `parse`; `readyState()` and `send()` are added to Angular's `ResourceRef`. A URL from signals reconnects when it changes, closing the old socket with 1000, and `undefined` leaves the resource `idle`. Destroying the resource or its injector closes the socket. A socket that fails or drops is an error, a `WebSocketResourceError` with the close `code` and `reason`.
