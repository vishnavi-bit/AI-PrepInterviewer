// Entry point for `npm run dev`: starts the API on PORT (default 3000) and reports startup errors.
import { captureException, flushSentry, initializeSentry } from './monitoring/sentry';

initializeSentry();

import('./http/server').then(({ start }) => start())
  .then((server) => {
    const { port } = server.address() as { port: number };
    console.log(`API listening on http://localhost:${port}`);
  })
  .catch(async (err: NodeJS.ErrnoException) => {
    captureException(err);
    await flushSentry();
    console.error(`API failed to start: ${err.code ?? 'error'}: ${err.message}`);
    process.exit(1);
  });
