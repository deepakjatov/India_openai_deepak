import { createHash } from 'node:crypto';
import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { adminToken, adminTokenHash } from './config.mjs';

export class ApiError extends Error {
  constructor(status, code, message, retryAfter) {
    super(message);
    Object.assign(this, { status, code, retryAfter });
  }
}

export const invalid = message => new ApiError(400, 'invalid_request', message);
export const missing = message => new ApiError(404, 'not_found', message);
export const bearer = req => req.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1] || '';

export function matchesSecret(actual, expected) {
  if (typeof actual !== 'string' || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function matchesAdmin(token) {
  return matchesSecret(token, adminToken) || Boolean(adminTokenHash && token &&
    matchesSecret(createHash('sha256').update(token).digest('hex'), adminTokenHash));
}

export async function readJson(req, limit = 256 * 1024) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) {
      req.resume();
      throw new ApiError(413, 'body_too_large', 'Request body is too large.');
    }
    chunks.push(chunk);
  }
  try {
    const body = bytes ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw invalid('Expected a JSON object.');
  }
}

export function sendJson(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function errorBody(error) {
  const known = error instanceof ApiError;
  return { error: {
    message: known ? error.message : 'The platform could not complete this request.',
    type: known && error.status < 500 ? 'invalid_request_error' : 'server_error',
    code: known ? error.code : 'internal_error'
  } };
}

export function sendError(res, error) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.end(`data: ${JSON.stringify(errorBody(error))}\n\ndata: [DONE]\n\n`);
    return;
  }
  if (error.retryAfter) res.setHeader('retry-after', error.retryAfter);
  if (!(error instanceof ApiError)) console.error('Request failed:', error.name);
  sendJson(res, error.status || 500, errorBody(error));
}

export const listen = (server, port, host) => {
  server.requestTimeout = 35000;
  server.headersTimeout = 10000;
  server.listen(port, host, () => console.log(`Listening on http://${host}:${port}`));
};

export function startSse(res, traceId) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    'x-accel-buffering': 'no',
    'x-tomato-trace-id': traceId
  });
  res.flushHeaders();
}

export async function event(res, value) {
  if (res.destroyed || res.writableEnded) return;
  const data = typeof value === 'string' ? value : JSON.stringify(value);
  if (!res.write(`data: ${data}\n\n`)) {
    const controller = new AbortController();
    const close = () => controller.abort();
    res.once('close', close);
    try {
      await once(res, 'drain', { signal: controller.signal });
    } catch (error) {
      if (!res.destroyed) throw error;
    } finally {
      res.off('close', close);
    }
  }
}

export async function* sse(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    let match;
    while ((match = /\r?\n\r?\n/.exec(buffer))) {
      const data = buffer.slice(0, match.index).split(/\r?\n/)
        .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      buffer = buffer.slice(match.index + match[0].length);
      if (data) yield data;
    }
    if (buffer.length > 1_000_000) throw new Error('Oversize stream frame');
  }
}
