import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { controlPort, demo, evalHooks, evaluatorKeysEnabled, functionMode, gatewayUrl, internalToken, localDemo, remoteDatabase, serviceHost, assertEnvironment } from './config.mjs';
import { ApiError, bearer, invalid, listen, matchesAdmin, missing, readJson, sendError, sendJson } from './http.mjs';
import { all, createTeam, get, issueKey, limitProvisioning, provisionSystemTeam, readTeams, run, updateTeam } from './store.mjs';
import { addPrompt, listPrompts, promotePrompt, seedPrompts } from './prompts.mjs';
import { createDataset, enqueueEval, listDatasets, listEvals, runNextEval } from './evals.mjs';
import { dashboard, getTrace } from './telemetry.mjs';
import { resolveRefund } from './agent.mjs';
import { providers, publicProviders } from './providers.mjs';
import { scrub } from './guardrails.mjs';
import { gatewayChat } from './client.mjs';
import { handleMcp } from './mcp.mjs';
import { background } from './background.mjs';
import { readEvaluatorKeys } from './evaluator-keys.mjs';

assertEnvironment();
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/tomato.svg', ['tomato.svg', 'image/svg+xml']]
]);

let workspace;
function initializeWorkspace() {
  if (!workspace) workspace = (async () => {
    await seedPrompts();
    return {
      agentTeam: await provisionSystemTeam('Customer Support', 'fastest'),
      evalTeam: await provisionSystemTeam('Evaluation Lab', 'best_quality')
    };
  })().catch(error => {
    workspace = undefined;
    throw error;
  });
  return workspace;
}

let demoRunning = false;
async function demoTraffic() {
  if (!localDemo) throw missing('Not found.');
  if (demoRunning) throw new ApiError(409, 'demo_running', 'Demo traffic is already running.');
  demoRunning = true;
  try {
    const { agentTeam, evalTeam } = await initializeWorkspace();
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
    const demoTeam = await get('SELECT id FROM teams WHERE name=? ORDER BY created_at LIMIT 1', 'Demo Playground');
    const key = demoTeam ? await issueKey(demoTeam.id) : await createTeam({ name: 'Demo Playground', budget_inr: 20, rpm: 40 });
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
    await run('UPDATE keys SET revoked_at=? WHERE id=?', Date.now(), key.id);
    const results = await work;
    return { successful: results.filter(result => result.status === 'fulfilled').length + 4 };
  } finally { demoRunning = false; }
}

function checkOrigin(req) {
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) throw new ApiError(403, 'forbidden_origin', 'Origin is forbidden.');
}

const publicRoutes = new Set(['GET /api/admin/state', 'GET /api/admin/dashboard', 'GET /api/admin/orders', 'POST /api/admin/refund']);
function authorizeAdmin(req, path) {
  checkOrigin(req);
  if (localDemo || matchesAdmin(bearer(req))) return true;
  if (functionMode && evalHooks && process.env.PUBLIC_EVAL_OVERVIEW === 'true' &&
    (publicRoutes.has(`${req.method} ${path}`) ||
      (req.method === 'GET' && /^\/api\/admin\/traces\/[a-f0-9-]{36}$/.test(path)))) return false;
  throw new ApiError(401, 'admin_required', 'Enter your admin token.');
}

async function providerState() {
  if (functionMode) return publicProviders();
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

async function evaluateTeam(body) {
  await limitProvisioning();
  const options = Object.fromEntries(Object.entries(body).filter(([key]) => ['rpm', 'budget_inr', 'blocked_topics'].includes(key)));
  const { api_key } = await createTeam({ budget_tokens: 100000, budget_inr: 40, ...options });
  return { api_key };
}

function scheduleEvaluation() {
  if (functionMode) background(() => runNextEval(Date.now() + 120000), 'Evaluation worker unavailable');
}

const jsonRoutes = new Map([
  ['POST /api/admin/demo/traffic', demoTraffic],
  ['GET /api/admin/state', async (_, __, admin) => ({
    mode: demo ? 'demo' : 'live', hosted: functionMode, admin, providers: await providerState(),
    evaluator_keys: evaluatorKeysEnabled
  })],
  ['GET /api/admin/teams', async () => ({ teams: await readTeams() })],
  ['POST /api/admin/teams', async req => {
    const body = scrub(await readJson(req));
    ensureCandidates(body);
    return createTeam(body);
  }],
  ['GET /api/admin/prompts', async () => ({ prompts: await listPrompts() })],
  ['POST /api/admin/prompts', async req => addPrompt(await readJson(req))],
  ['POST /api/admin/prompts/promote', async req => {
    const { slug, version } = await readJson(req);
    return promotePrompt(slug, version);
  }],
  ['GET /api/admin/datasets', async () => ({ datasets: await listDatasets() })],
  ['POST /api/admin/datasets', async req => createDataset(await readJson(req))],
  ['GET /api/admin/evals', async () => {
    const runs = await listEvals();
    if (runs.some(job => job.status === 'queued' || (job.status === 'running' && job.updated_at < Date.now() - 180000))) scheduleEvaluation();
    return { runs };
  }],
  ['POST /api/admin/evals', async req => {
    const { evalTeam } = await initializeWorkspace();
    const job = await enqueueEval(await readJson(req), evalTeam);
    scheduleEvaluation();
    return job;
  }],
  ['GET /api/admin/dashboard', async (req, url, admin) => {
    const hours = Number(url.searchParams.get('hours') || 24);
    const team = url.searchParams.get('team');
    if (![1, 6, 24, 168].includes(hours)) throw invalid('Choose 1, 6, 24 or 168 hours.');
    const result = await dashboard(hours, admin ? team : null);
    if (!admin) {
      result.by_team = [];
      result.recent = result.recent.map(({ team_id, team_name, ...trace }) => trace);
    }
    return result;
  }],
  ['GET /api/admin/orders', async () => ({ orders: await all('SELECT * FROM orders ORDER BY id') })],
  ['POST /api/admin/refund', async (req, _, admin) => {
    if (!admin) await limitProvisioning();
    const evaluatorKeys = readEvaluatorKeys(req.headers);
    const { agentTeam } = await initializeWorkspace();
    const body = await readJson(req);
    return resolveRefund(agentTeam, body.message, body.language, evaluatorKeys, body.model);
  }]
]);

export async function requestHandler(req, res) {
  const url = new URL(req.url, 'http://control');
  const path = url.pathname;
  if (localDemo && !/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(req.headers.host || '')) throw new ApiError(403, 'forbidden_host', 'Use localhost for the demo.');
  if (req.method === 'GET' && path === '/healthz') return sendJson(res, 200, { service: 'control' });
  if (req.method === 'GET' && path === '/api/status') return sendJson(res, 200, {
    mode: demo ? 'demo' : 'live', configured_providers: providers.length, evaluation_hooks: evalHooks,
    persistent_storage: !functionMode || Boolean(remoteDatabase), evaluator_keys: evaluatorKeysEnabled
  });
  if (path === '/mcp') return handleMcp(req, res);
  if (req.method === 'POST' && path === '/api/eval/team' && evalHooks) {
    return sendJson(res, 200, await evaluateTeam(await readJson(req, 16000)));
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
  const admin = authorizeAdmin(req, path);
  if (!['/api/admin/state', '/api/admin/dashboard'].includes(path)) await initializeWorkspace();
  const handler = jsonRoutes.get(`${req.method} ${path}`);
  if (handler) return sendJson(res, req.method === 'POST' ? 201 : 200, await handler(req, url, admin));
  const team = /^\/api\/admin\/teams\/([a-f0-9-]{36})(\/keys)?$/.exec(path);
  if (team && team[2] && req.method === 'POST') return sendJson(res, 201, await issueKey(team[1]));
  if (team && !team[2] && req.method === 'PATCH') {
    const body = scrub(await readJson(req));
    ensureCandidates(body);
    return sendJson(res, 200, await updateTeam(team[1], body));
  }
  const key = /^\/api\/admin\/keys\/([a-f0-9-]{36})$/.exec(path);
  if (key && req.method === 'DELETE') {
    const changed = await run('UPDATE keys SET revoked_at=? WHERE id=? AND revoked_at IS NULL', Date.now(), key[1]);
    if (!changed.changes) throw missing('Active key not found.');
    return sendJson(res, 200, { revoked: true });
  }
  const trace = /^\/api\/admin\/traces\/([a-f0-9-]{36})$/.exec(path);
  if (trace && req.method === 'GET') {
    const data = await getTrace(trace[1]);
    if (!data) throw missing('Trace is queued or unavailable. Refresh shortly.');
    if (!admin) delete data.team_id;
    return sendJson(res, 200, data);
  }
  throw missing('Not found.');
}

export async function handleControl(req, res) {
  try { await requestHandler(req, res); } catch (error) { sendError(res, error); }
}
if (!functionMode) {
  await initializeWorkspace();
  listen(createServer(handleControl), controlPort, serviceHost);
}
