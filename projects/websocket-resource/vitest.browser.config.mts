import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The browser tests talk to a real WebSocket server, which runs in Node
// beside the browser for the whole run.
export default defineConfig({
  test: {
    globalSetup: [fileURLToPath(new URL('testing/echo-server.ts', import.meta.url))],
  },
});
