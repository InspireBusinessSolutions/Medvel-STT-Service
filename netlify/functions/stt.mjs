// Netlify Function (v2, ES module) serving the same Fastify app as server.js.
// config.path routes every request here, so /transcribe and /health work at the site root.
import { app } from '../../app.js';

await app.ready();

export default async (request, context) => {
  const url = new URL(request.url);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const res = await app.inject({
    method: request.method,
    url: url.pathname + url.search,
    headers: Object.fromEntries(request.headers),
    payload: hasBody ? Buffer.from(await request.arrayBuffer()) : undefined,
    remoteAddress: context?.ip,
  });

  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (name === 'content-length' || name === 'transfer-encoding' || value === undefined) continue;
    for (const v of [].concat(value)) headers.append(name, String(v));
  }
  return new Response(res.statusCode === 204 ? null : res.rawPayload, { status: res.statusCode, headers });
};

export const config = { path: '/*', preferStatic: true };
