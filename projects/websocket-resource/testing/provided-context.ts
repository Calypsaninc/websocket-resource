// What the echo server gives the browser tests (vitest's provide() and
// inject()). Each side imports this file for its types.

declare module 'vitest' {
  /** What vitest's inject() returns in the tests. */
  interface ProvidedContext {
    /** The echo server's origin, such as `ws://127.0.0.1:50123`. */
    readonly echoOrigin: string;
  }
}

export {};
