import { createServer } from 'node:http';
import { assertEnvironment, internalToken, serviceHost, workerPort } from './config.mjs';
import { bearer, invalid, listen, matchesSecret, missing, readJson, sendError, sendJson } from './http.mjs';
import { consumeTraces, enqueueTraces } from './telemetry.mjs';
import { runNextEval } from './evals.mjs';
import { run } from './store.mjs';

assertEnvironment();
let evaluateBusy = false;
setInterval(async () => {
  if (evaluateBusy) return;
  evaluateBusy = true;
  try { await runNextEval(); } catch { console.warn('Eval queue temporarily unavailable'); }
  finally { evaluateBusy = false; }
}, 300);

setInterval(() => {
  try { consumeTraces(); } catch { console.warn('Trace store temporarily unavailable'); }
}, 150);

setInterval(() => {
  try {
    const now = Date.now();
    run('DELETE FROM reservations WHERE expires_at<=?', now);
    run('DELETE FROM cache WHERE expires_at<=?', now);
    run('DELETE FROM traces WHERE ts<?', now - 30 * 86400000);
  } catch { console.warn('Maintenance temporarily unavailable'); }
}, 60000);

const server = createServer(async (req, res) => {
  try {
    if (req.url === '/healthz' && req.method === 'GET') return sendJson(res, 200, { service: 'worker' });
    if (req.url !== '/internal/traces' || req.method !== 'POST' || !matchesSecret(bearer(req), internalToken)) throw missing('Not found.');
    const { traces } = await readJson(req);
    if (!Array.isArray(traces) || traces.length > 48) throw invalid('Invalid trace batch.');
    enqueueTraces(traces);
    sendJson(res, 202, { queued: traces.length });
  } catch (error) { sendError(res, error); }
});
listen(server, workerPort, serviceHost);
