import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { readFile } from 'node:fs/promises';
import { createHash, timingSafeEqual } from 'node:crypto';

const config = {
  port: Number(process.env.PORT) || 3000,
  elevenLabsApiKey: process.env.ELEVENLABS_API_KEY,
  maxAudioMb: Number(process.env.MAX_AUDIO_MB) || 25,
  timeoutMs: Number(process.env.TIMEOUT_MS) || 60000,
  rateLimitPerMin: Number(process.env.RATE_LIMIT_PER_MIN) || 0, // 0 = off
};

const sha = (v) => createHash('sha256').update(v).digest();

// Messages here must never include the value of PROJECT_KEYS (JSON.parse errors quote it).
function failStartup(reason) {
  console.error(`Failed to start: ${reason}`);
  process.exit(1);
}

function loadProjects(raw) {
  if (!raw?.trim()) failStartup('PROJECT_KEYS is missing');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    failStartup('PROJECT_KEYS is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
    failStartup('PROJECT_KEYS must be a JSON object such as {"project-name":"key"}');
  }
  const ownerByKey = new Map();
  return Object.entries(parsed).map(([name, key]) => {
    if (typeof key !== 'string' || key === '') failStartup(`PROJECT_KEYS: project "${name}" needs a non-empty string key`);
    if (ownerByKey.has(key)) failStartup(`PROJECT_KEYS: projects "${ownerByKey.get(key)}" and "${name}" share the same key`);
    ownerByKey.set(key, name);
    return { name, hash: sha(key) };
  });
}

const projects = loadProjects(process.env.PROJECT_KEYS);

const ELEVENLABS_URL = 'https://api.elevenlabs.io/v1/speech-to-text';
const MODEL_ID = 'scribe_v2_medical';

// Default logger off: we emit only { project, durationMs, status } per request.
const app = Fastify({ logger: false });

await app.register(multipart, {
  limits: { fileSize: config.maxAudioMb * 1024 * 1024, files: 1, fields: 5 },
});

app.addHook('onRequest', async (req) => {
  req.startedAt = process.hrtime.bigint();
});

// ---- Access control for /transcribe: origin allowlist + per-project API key ----
const allowedOrigins = new Set(
  (process.env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean),
);
// Compares against every project, with no early exit, so timing reveals nothing.
function findProject(key) {
  if (typeof key !== 'string' || key === '') return null;
  const hash = sha(key);
  return projects.reduce((found, p) => (timingSafeEqual(p.hash, hash) ? p.name : found), null);
}
const testPageOn = process.env.ENABLE_TEST_PAGE === 'true';

function callerOrigin(req) {
  if (req.headers.origin) return req.headers.origin;
  if (req.headers.referer) {
    try { return new URL(req.headers.referer).origin; } catch { return 'invalid'; }
  }
  return null; // server-to-server call: no origin
}
const originAllowed = (req, origin) =>
  allowedOrigins.has(origin) || (testPageOn && origin === `http://${req.headers.host}`);

app.addHook('onRequest', async (req, reply) => {
  if (req.url.split('?')[0] !== '/transcribe') return;
  const origin = callerOrigin(req);
  if (origin !== null) {
    if (!originAllowed(req, origin)) return reply.code(403).send({ error: 'Origin not allowed' });
    reply.header('Access-Control-Allow-Origin', origin);
    reply.header('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    reply.header('Access-Control-Allow-Methods', 'POST');
    reply.header('Access-Control-Allow-Headers', 'x-api-key, content-type');
    return reply.code(204).send();
  }
  req.project = findProject(req.headers['x-api-key']);
  if (req.project === null) {
    return reply.code(401).send({ error: 'Unauthorized' });
  }
});

if (config.rateLimitPerMin > 0) await app.register(rateLimit, { global: false });
app.addHook('onResponse', async (req, reply) => {
  const durationMs = Math.round(Number(process.hrtime.bigint() - req.startedAt) / 1e6);
  console.log(JSON.stringify({ project: req.project ?? null, durationMs, status: reply.statusCode }));
});

app.get('/health', async () => ({ status: 'ok' }));

// Development-only test page, served only when ENABLE_TEST_PAGE=true.
if (process.env.ENABLE_TEST_PAGE === 'true') {
  const testPage = await readFile(new URL('./test.html', import.meta.url), 'utf8');
  app.get('/test', async (req, reply) => reply.type('text/html; charset=utf-8').send(testPage));
}

app.post('/transcribe', {
  config: config.rateLimitPerMin > 0
    ? { rateLimit: { max: config.rateLimitPerMin, timeWindow: '1 minute', keyGenerator: (req) => req.project } }
    : {},
}, async (req, reply) => {
  const fail = (code, message) => reply.code(code).send({ error: message });

  if (!req.isMultipart()) return fail(400, 'Multipart form data required');

  let part;
  let audio;
  try {
    part = await req.file();
    if (!part || part.fieldname !== 'audio') return fail(400, 'Missing audio file');
    // "language" must be sent before "audio" so it is available here.
    const language = part.fields.language?.value || 'auto';
    if (typeof language !== 'string' || !/^(auto|[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?)$/.test(language)) {
      part.file.resume();
      return fail(400, 'Invalid language');
    }
    audio = await part.toBuffer(); // in memory only; throws if over limit
    if (audio.length === 0) return fail(400, 'Missing audio file');

    const form = new FormData();
    form.append('model_id', MODEL_ID);
    // "auto" (the default) lets ElevenLabs detect it; "en-US" is sent as "en".
    if (language !== 'auto') form.append('language_code', language.split('-')[0].toLowerCase());
    form.append('file', new Blob([audio], { type: part.mimetype }), 'audio');

    let res;
    try {
      res = await fetch(ELEVENLABS_URL, {
        method: 'POST',
        headers: { 'xi-api-key': config.elevenLabsApiKey ?? '' },
        body: form,
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return fail(504, 'Transcription timed out');
      }
      return fail(502, 'Transcription failed');
    }
    if (!res.ok) {
      // ElevenLabs reports an empty balance in the error body; the body is only inspected, never logged.
      const detail = await res.text().catch(() => '');
      if (res.status === 402 || /quota_exceeded|insufficient_credits|payment_required/i.test(detail)) {
        return fail(402, 'Speech-to-text credits exhausted');
      }
      return fail(502, 'Transcription failed');
    }

    let data;
    try {
      data = await res.json();
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return fail(504, 'Transcription timed out');
      }
      return fail(502, 'Transcription failed');
    }
    if (typeof data?.text !== 'string') return fail(502, 'Transcription failed');
    return { text: data.text };
  } catch (err) {
    if (err?.code === 'FST_REQ_FILE_TOO_LARGE' || err?.code === 'FST_FILES_LIMIT') {
      return fail(413, 'Audio file too large');
    }
    return fail(400, 'Bad request');
  }
});

try {
  await app.listen({ port: config.port, host: '0.0.0.0' });
} catch (err) {
  console.error('Failed to start server');
  process.exit(1);
}
