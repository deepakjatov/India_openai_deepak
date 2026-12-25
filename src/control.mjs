import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { adminToken, controlPort, demo, evalHooks, gatewayUrl, internalToken, serviceHost, assertEnvironment } from './config.mjs';
import { ApiError, bearer, invalid, listen, matchesSecret, missing, readJson, sendError, sendJson } from './http.mjs';
import { all, createTeam, get, issueKey, readTeams, run, updateTeam } from './store.mjs';
import { addPrompt, listPrompts, promotePrompt, seedPrompts } from './prompts.mjs';
import { createDataset, enqueueEval, listDatasets, listEvals } from './evals.mjs';
import { dashboard, getTrace } from './telemetry.mjs';
import { resolveRefund } from './agent.mjs';
import { providers } from './providers.mjs';
import { scrub } from './guardrails.mjs';
import { gatewayChat } from './client.mjs';
import { handleMcp } from './mcp.mjs';

assertEnvironment();
seedPrompts();
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/tomato.svg', ['tomato.svg', 'image/svg+xml']]
]);

const systemTeam = (name, policy) => get('SELECT id FROM teams WHERE name=? ORDER BY created_at LIMIT 1', name)?.id ??
  createTeam({ name, policy, rpm: 300, budget_tokens: 1000000, budget_inr: 500 }).team.id;
const agentTeam = systemTeam('Customer Support', 'fastest');
const evalTeam = systemTeam('Evaluation Lab', 'best_quality');

let demoRunning = false;
async function demoTraffic() {
  if (!demo) throw missing('Not found.');
  if (demoRunning) throw new ApiError(409, 'demo_running', 'Demo traffic is already running.');
  demoRunning = true;
  try {
    const work = Promise.allSettled([
      ...Array.from({ length: 4 }, () => gatewayChat(agentTeam, 'support', {
        model: 'auto', messages: [{ role: 'user', content: 'What is your refund policy?' }]
      })),
      gatewayChat(evalTeam, 'structured', {
        model: 'auto', messages: [{ role: 'user', content: 'Demo schema repair' }],
        response_format: { type: 'json_schema', json_schema: { name: 'decision',
          schema: { type: 'object', properties: { approved: { type: 'boolean' } }, required: ['approved'] } } }
      }),
      resolveRefund(agentTeam, 'I had an issue with order TM-1042. Is it eligible for a refund?')
    ]);
    const demoTeam = get('SELECT id FROM teams WHERE name=? ORDER BY created_at LIMIT 1', 'Demo Playground');
    const key = demoTeam ? issueKey(demoTeam.id) : createTeam({ name: 'Demo Playground', budget_inr: 20, rpm: 40 });
    const { api_key } = key;
    for (const content of ['What is your refund policy?', 'Tell me about the return rules', 'My address is demo@example.com.']) {
      const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: 'POST', signal: AbortSignal.timeout(6000),
        headers: { authorization: `Bearer ${api_key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content }] })
      });
      await response.text();
    }
    const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: 'POST', signal: AbortSignal.timeout(6000),
      headers: { authorization: `Bearer ${api_key}`, 'content-type': 'application/json', 'x-tomato-chaos': 'fail-provider=openai' },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'Reply pong' }] })
    });
    await response.text();
    run('UPDATE keys SET revoked_at=? WHERE id=?', Date.now(), key.id);
    const results = await work;
    return { successful: results.filter(result => result.status === 'fulfilled').length + 4 };
  } finally { demoRunning = false; }
}

function checkOrigin(req) {
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) throw new ApiError(403, 'forbidden_origin', 'Origin is forbidden.');
}

function authorizeAdmin(req) {
  checkOrigin(req);
  if (!demo && !matchesSecret(bearer(req), adminToken)) throw new ApiError(401, 'admin_required', 'Enter your admin token.');
}

async function providerState() {
  const response = await fetch(`${gatewayUrl}/internal/providers`, {
    headers: { authorization: `Bearer ${internalToken}` }, signal: AbortSignal.timeout(1200)
  });
  if (!response.ok) throw new ApiError(503, 'gateway_unavailable', 'Gateway inventory is unavailable.');
  return response.json();
}

function ensureCandidates(body) {
  for (const field of ['shadow_model', 'ab_model']) {
    if (body[field] && !providers.some(provider => provider.model === body[field])) throw invalid('Select a configured model.');
  }
}

let hookWindow = 0;
let hookCreations = 0;
function evaluateTeam(body) {
  const minute = Math.floor(Date.now() / 60000);
  if (minute !== hookWindow) {
    hookWindow = minute;
    hookCreations = 0;
  }
  if (++hookCreations > 100) throw new ApiError(429, 'eval_rate_limit', 'Too many evaluation teams.', 60);
  const options = Object.fromEntries(Object.entries(body).filter(([key]) => ['rpm', 'budget_inr', 'blocked_topics'].includes(key)));
  const { api_key } = createTeam({ budget_tokens: 100000, budget_inr: 40, ...options });
  return { api_key };
}

const jsonRoutes = new Map([
  ['POST /api/admin/demo/traffic', demoTraffic],
  ['GET /api/admin/state', async () => ({ mode: demo ? 'demo' : 'live', providers: await providerState() })],
  ['GET /api/admin/teams', () => ({ teams: readTeams() })],
  ['POST /api/admin/teams', async req => {
    const body = scrub(await readJson(req));
    ensureCandidates(body);
    return createTeam(body);
  }],
  ['GET /api/admin/prompts', () => ({ prompts: listPrompts() })],
  ['POST /api/admin/prompts', async req => addPrompt(await readJson(req))],
  ['POST /api/admin/prompts/promote', async req => {
    const { slug, version } = await readJson(req);
    return promotePrompt(slug, version);
  }],
  ['GET /api/admin/datasets', () => ({ datasets: listDatasets() })],
  ['POST /api/admin/datasets', async req => createDataset(await readJson(req))],
  ['GET /api/admin/evals', () => ({ runs: listEvals() })],
  ['POST /api/admin/evals', async req => enqueueEval(await readJson(req), evalTeam)],
  ['GET /api/admin/dashboard', (req, url) => {
    const hours = Number(url.searchParams.get('hours') || 24);
    const team = url.searchParams.get('team');
    if (![1, 6, 24, 168].includes(hours)) throw invalid('Choose 1, 6, 24 or 168 hours.');
    return dashboard(hours, team);
  }],
  ['GET /api/admin/orders', () => ({ orders: all('SELECT * FROM orders ORDER BY id') })],
  ['POST /api/admin/refund', async req => {
    const body = await readJson(req);
    return resolveRefund(agentTeam, body.message, body.language);
  }]
]);

async function requestHandler(req, res) {
  const url = new URL(req.url, 'http://control');
  const path = url.pathname;
  if (demo && !/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(req.headers.host || '')) throw new ApiError(403, 'forbidden_host', 'Use localhost for the demo.');
  if (req.method === 'GET' && path === '/healthz') return sendJson(res, 200, { service: 'control' });
  if (req.method === 'GET' && path === '/api/status') return sendJson(res, 200, {
    mode: demo ? 'demo' : 'live', configured_providers: providers.length, evaluation_hooks: evalHooks
  });
  if (path === '/mcp') return handleMcp(req, res);
  if (req.method === 'POST' && path === '/api/eval/team' && evalHooks) {
    return sendJson(res, 200, evaluateTeam(await readJson(req, 16000)));
  }
  if (req.method === 'GET' && assets.has(path)) {
    const [file, type] = assets.get(path);
    const asset = await readFile(new URL(`../public/${file}`, import.meta.url));
    res.writeHead(200, {
      'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    });
    res.end(asset);
    return;
  }
  if (!path.startsWith('/api/admin/')) throw missing('Not found.');
  authorizeAdmin(req);
  const handler = jsonRoutes.get(`${req.method} ${path}`);
  if (handler) return sendJson(res, req.method === 'POST' ? 201 : 200, await handler(req, url));
  const team = /^\/api\/admin\/teams\/([a-f0-9-]{36})(\/keys)?$/.exec(path);
  if (team && team[2] && req.method === 'POST') return sendJson(res, 201, issueKey(team[1]));
  if (team && !team[2] && req.method === 'PATCH') {
    const body = scrub(await readJson(req));
    ensureCandidates(body);
    return sendJson(res, 200, updateTeam(team[1], body));
  }
  const key = /^\/api\/admin\/keys\/([a-f0-9-]{36})$/.exec(path);
  if (key && req.method === 'DELETE') {
    const changed = run('UPDATE keys SET revoked_at=? WHERE id=? AND revoked_at IS NULL', Date.now(), key[1]);
    if (!changed.changes) throw missing('Active key not found.');
    return sendJson(res, 200, { revoked: true });
  }
  const trace = /^\/api\/admin\/traces\/([a-f0-9-]{36})$/.exec(path);
  if (trace && req.method === 'GET') {
    const data = getTrace(trace[1]);
    if (!data) throw missing('Trace is queued or unavailable. Refresh shortly.');
    return sendJson(res, 200, data);
  }
  throw missing('Not found.');
}

const server = createServer(async (req, res) => {
  try { await requestHandler(req, res); } catch (error) { sendError(res, error); }
});
listen(server, controlPort, serviceHost);
