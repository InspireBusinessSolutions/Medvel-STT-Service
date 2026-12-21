// Long-running server for local development or a VM. On Netlify, netlify/functions/stt.mjs serves the same app.
import { app, config } from './app.js';

try {
  await app.listen({ port: config.port, host: '0.0.0.0' });
} catch (err) {
  console.error('Failed to start server');
  process.exit(1);
}
