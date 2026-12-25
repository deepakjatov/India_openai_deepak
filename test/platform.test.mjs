import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { auth, chat, json, startHarness, waitFor } from './harness.mjs';
import { scrub } from '../src/guardrails.mjs';
import { sse } from '../src/http.mjs';
import { acquire, release, retryableStatus } from '../src/providers.mjs';
import { startFunctionHarness } from './harness.mjs';

let platform, base;
before(async () => {
  platform = await startHarness({ DEMO_PROVIDER_DELAY_MS: '45' });
  base = platform.base;
});
after(async () => platform?.stop());

const traceFor = id => waitFor(async () => {
  const response = await json(base, `/api/admin/traces/${id}`);
  return response.ok && await response.json();
});
const create = async settings => {
  const response = await json(base, '/api/admin/teams', settings);
  assert.equal(response.status, 201);
  return response.json();
};
const frames = async response => {
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const events = [];
  for await (const frame of sse(response.body)) events.push(frame === '[DONE]' ? frame : JSON.parse(frame));
  assert.equal(events.pop(), '[DONE]');
  return events;
};

test('evaluation hooks, OpenAI completion, and explicit failure of either provider', async () => {
  const response = await json(base, '/api/eval/team', {});
  assert.equal(response.status, 200);
  const { api_key } = await response.json();
  const { providers } = await (await json(base, '/api/eval/providers')).json();
  assert.deepEqual(providers, ['openai', 'gemini']);
  const normal = await chat(base, api_key, 'Reply pong', { model: 'unknown-model' });
  const answer = await normal.json();
  assert.equal(normal.status, 200);
  assert.equal(answer.object, 'chat.completion');
  assert.equal(answer.choices[0].message.content, 'pong');
  const originalTrace = await traceFor(normal.headers.get('x-tomato-trace-id'));
  assert.equal(originalTrace.tokens, answer.usage.total_tokens);
  for (const provider of providers) {
    const fallback = await chat(base, api_key, 'Reply pong', { model: provider }, { 'x-tomato-chaos': `fail-provider=${provider}` });
    assert.equal(fallback.status, 200);
    assert.notEqual(fallback.headers.get('x-tomato-provider'), provider);
    const trace = await traceFor(fallback.headers.get('x-tomato-trace-id'));
    assert.equal(trace.fallback, true);
    assert.equal(trace.attempts[0].outcome, 'chaos_injected');
  }
});

test('streaming function calls, final usage, and [DONE] from both adapters', async () => {
  const { api_key } = await create({ name: 'Streaming test' });
  const tools = [{ type: 'function', function: { name: 'lookup_order', parameters: { type: 'object' } } }];
  for (const model of ['openai', 'gemini']) {
    const response = await chat(base, api_key, 'Look up order TM-1042', {
      model, stream: true, stream_options: { include_usage: true }, tools
    });
    const chunks = await frames(response);
    assert.ok(chunks.some(chunk => chunk.choices[0]?.delta?.tool_calls?.[0].function.name === 'lookup_order'));
    assert.ok(chunks.some(chunk => chunk.choices[0]?.finish_reason === 'tool_calls'));
    const trace = await traceFor(response.headers.get('x-tomato-trace-id'));
    assert.equal(trace.tokens, chunks.at(-1).usage.total_tokens);
    assert.ok(Number(response.headers.get('x-tomato-gateway-ms')) >= 0);
  }
});

test('per-key RPM, revocation, INR admission, and concurrency-safe token budget', async () => {
  const team = await create({ name: 'Rate', rpm: 1 });
  assert.equal((await chat(base, team.api_key, 'Reply pong')).status, 200);
  const limited = await chat(base, team.api_key, 'Reply pong');
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, 'rate_limit_exceeded');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  const extra = await (await json(base, `/api/admin/teams/${team.team.id}/keys`, {})).json();
  assert.equal((await chat(base, extra.api_key, 'Reply pong')).status, 200);
  await json(base, `/api/admin/keys/${extra.id}`, undefined, {}, 'DELETE');
  assert.equal((await chat(base, extra.api_key, 'Reply pong')).status, 401);
  const noSpend = await create({ name: 'Zero INR', budget_inr: 0 });
  const denied = await chat(base, noSpend.api_key, 'Reply pong');
  assert.equal(denied.status, 429);
  assert.equal((await denied.json()).error.code, 'spend_budget_exceeded');
  const noTokens = await create({ name: 'Token reservation', budget_tokens: 300 });
  const requests = await Promise.all(Array.from({ length: 4 }, () => chat(base, noTokens.api_key, 'Reply pong', { max_tokens: 60 })));
  assert.ok(requests.some(response => response.status === 200));
  assert.ok(requests.some(response => response.status === 429));
  const totals = await (await json(base, '/api/admin/teams')).json();
  const counted = totals.teams.find(item => item.id === noTokens.team.id);
  const completions = await Promise.all(requests.filter(item => item.ok).map(item => item.json()));
  assert.equal(counted.tokens, completions.reduce((sum, item) => sum + item.usage.total_tokens, 0));
  assert.ok(counted.tokens < 300);
});

test('semantic cache paraphrases, team isolation, price accounting and incorrect reuse fence', async () => {
  const team = await create({ name: 'FAQ A' });
  const other = await create({ name: 'FAQ B' });
  const cold = await chat(base, team.api_key, 'What is your refund policy?');
  assert.equal(cold.headers.get('x-tomato-cache'), 'MISS');
  const hit = await chat(base, team.api_key, 'Tell me about the return rules');
  assert.equal(hit.headers.get('x-tomato-cache'), 'HIT');
  assert.equal((await hit.json()).usage.total_tokens, 0);
  assert.equal((await chat(base, other.api_key, 'Tell me about the return rules')).headers.get('x-tomato-cache'), 'MISS');
  assert.equal((await chat(base, team.api_key, 'What is your refund policy for an order older than seven days?')).headers.get('x-tomato-cache'), 'BYPASS');
  assert.equal((await chat(base, team.api_key, 'What is your refund policy?', {}, { 'x-tomato-route': 'other' })).headers.get('x-tomato-cache'), 'MISS');
  const dashboard = await (await json(base, `/api/admin/dashboard?team=${team.team.id}`)).json();
  assert.ok(dashboard.cache_rate > 0);
});

test('guardrails redact English and Hindi identifiers, deny topics, and repair JSON once', async () => {
  const raw = 'Phone +91 ९८७६५४३२१० email test@example.com Aadhaar 2345 6789 0123 PAN ABCDE1234F';
  const counts = {};
  const redacted = scrub(raw, counts);
  assert.deepEqual(counts, { EMAIL: 1, PAN: 1, AADHAAR: 1, PHONE: 1 });
  assert.ok(redacted.includes('[REDACTED_PHONE]'));
  const team = await create({ name: 'Guardrails test', blocked_topics: ['forbidden topic'] });
  const blocked = await chat(base, team.api_key, 'Address this forbidden-topic.');
  assert.equal(blocked.status, 400);
  assert.equal((await blocked.json()).error.code, 'blocked_topic');
  const pii = await chat(base, team.api_key, raw);
  const trace = await traceFor(pii.headers.get('x-tomato-trace-id'));
  assert.deepEqual(trace.redactions, counts);
  assert.ok(!JSON.stringify(trace).includes('example.com'));
  const repaired = await chat(base, team.api_key, 'Demo schema repair', {
    response_format: { type: 'json_schema', json_schema: {
      name: 'decision', schema: { type: 'object', properties: { approved: { type: 'boolean' } }, required: ['approved'] }
    } }
  });
  assert.equal(repaired.status, 200);
  assert.deepEqual(JSON.parse((await repaired.json()).choices[0].message.content), { approved: true });
  const repairTrace = await traceFor(repaired.headers.get('x-tomato-trace-id'));
  assert.ok(repairTrace.repaired);
  assert.equal(repairTrace.attempts.length, 2);
});

test('version promotion, background 2×2 eval, and refund agent traces', async () => {
  const version = await (await json(base, '/api/admin/prompts', { slug: 'test-template', template: 'Return pong to {{name}}' })).json();
  assert.equal(version.version, 1);
  await json(base, '/api/admin/prompts', { slug: 'test-template', template: 'Reply pong to {{name}}' });
  assert.equal((await json(base, '/api/admin/prompts/promote', { slug: 'test-template', version: 2 })).status, 201);
  const team = await create({ name: 'Prompt test' });
  const response = await chat(base, team.api_key, 'Reply pong', {
    tomato: { prompt: { slug: 'test-template', variables: { name: 'Deepak' } } }
  });
  const trace = await traceFor(response.headers.get('x-tomato-trace-id'));
  assert.deepEqual(trace.prompt, { slug: 'test-template', version: 2 });
  const { data } = await (await json(base, '/v1/models', undefined, auth(team.api_key))).json();
  const queued = await json(base, '/api/admin/evals', {
    slug: 'refund-triage', dataset_id: 'refund-fixtures', versions: [1, 2], models: data.map(model => model.id)
  });
  assert.equal(queued.status, 201);
  const { id } = await queued.json();
  const run = await waitFor(async () => {
    const { runs } = await (await json(base, '/api/admin/evals')).json();
    return runs.find(run => run.id === id && run.status === 'completed');
  });
  assert.equal(run.result.completed, 24);
  assert.equal(run.result.cells.length, 4);
  assert.ok(run.result.cells.every(cell => cell.errors === 0 && cell.average_ms > 0 && cell.cost_inr > 0));
  assert.equal(run.result.cells.find(cell => cell.version === 2).accuracy, 1);
  const refund = await json(base, '/api/admin/refund', { message: 'Can you help me with order TM-1042?' });
  assert.equal(refund.status, 201);
  const agent = await refund.json();
  assert.match(agent.message, /eligible/);
  assert.deepEqual(agent.steps.map(step => step.tool), ['lookup_order', 'check_refund_policy']);
  assert.equal(agent.traces.length, 3);
  const finalTrace = await traceFor(agent.traces.at(-1));
  assert.equal(finalTrace.route, 'refund-agent');
  assert.equal(finalTrace.prompt.version, 2);
});

test('circuit breaker opens, fences stale attempts, and closes after one successful probe', () => {
  const provider = { failures: 0, openUntil: 0, probing: false, epoch: 0, latency: 500 };
  assert.ok([408, 429, 500, 503].every(retryableStatus));
  assert.equal(retryableStatus(400), false);
  const stale = acquire(provider, 10);
  for (let attempt = 0; attempt < 3; attempt++) {
    release(provider, acquire(provider, 10), 'retryable', 0, 10);
  }
  assert.equal(acquire(provider, 11), null);
  release(provider, stale, 'ok', 20, 11);
  assert.equal(acquire(provider, 12), null);
  const firstProbe = acquire(provider, 16000);
  assert.ok(firstProbe.probe);
  assert.equal(acquire(provider, 16000), null);
  release(provider, firstProbe, 'retryable', 0, 16000);
  assert.equal(acquire(provider, 16001), null);
  release(provider, acquire(provider, 32000), 'ok', 55, 32000);
  assert.equal(provider.openUntil, 0);
  assert.equal(provider.failures, 0);
});

test('shadow comparison and read-only MCP reporting', async () => {
  const team = await create({ name: 'Shadow test', shadow_model: 'gemini-2.5-flash', ab_model: 'gemini-2.5-flash' });
  const primary = await chat(base, team.api_key, 'Reply pong', { model: 'openai' });
  const primaryId = primary.headers.get('x-tomato-trace-id');
  const shadow = await waitFor(async () => {
    const snapshot = await (await json(base, `/api/admin/dashboard?team=${team.team.id}`)).json();
    return snapshot.recent.find(trace => trace.shadow_of === primaryId);
  });
  assert.equal(shadow.provider, 'gemini');
  assert.equal(shadow.shadow_agreement, true);
  const mcp = (method, params) => json(base, '/mcp', { jsonrpc: '2.0', id: 1, method, params }, auth('tomato-local-admin'));
  assert.equal((await json(base, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
  const list = await (await mcp('tools/list')).json();
  assert.equal(list.result.tools[0].name, 'team_spend_yesterday');
  const report = await (await mcp('tools/call', { name: 'team_spend_yesterday' })).json();
  assert.equal(report.result.structuredContent.timezone, 'Asia/Kolkata');
  assert.ok(Array.isArray(report.result.structuredContent.teams));
});

test('Vercel production entry handles rewrites, public refund, and hashed admin access', async () => {
  const instance = await startFunctionHarness();
  try {
    const target = instance.base;
    const status = await (await json(target, '/api/platform?__tomato_path=/api/status')).json();
    assert.equal(status.mode, 'demo');
    assert.equal(status.persistent_storage, false);
    const state = await (await json(target, '/api/admin/state')).json();
    assert.equal(state.admin, false);
    assert.equal((await json(target, '/api/admin/teams')).status, 401);
    assert.equal((await json(target, '/api/admin/teams', undefined, auth(instance.token))).status, 200);
    const refund = await json(target, '/api/platform?__tomato_path=/api/admin/refund',
      { message: 'Is order TM-1042 eligible?' });
    assert.equal(refund.status, 201);
    const result = await refund.json();
    assert.deepEqual(result.steps.map(step => step.tool), ['lookup_order', 'check_refund_policy']);
    const trace = await waitFor(async () => {
      const response = await json(target, `/api/admin/traces/${result.traces[0]}`);
      return response.ok && await response.json();
    });
    assert.equal(trace.team_id, undefined);
  } finally {
    await instance.stop();
  }
});

test('evaluator keys use only the supplied provider accounts in chat and refund workflows', async () => {
  const instance = await startFunctionHarness({ evaluatorKeys: true });
  try {
    const target = instance.base;
    const openai = 'openai-evaluator-fixture';
    const gemini = 'gemini-evaluator-fixture';
    const headers = { 'x-tomato-openai-key': openai, 'x-tomato-gemini-key': gemini };
    const status = await (await json(target, '/api/status')).json();
    assert.equal(status.mode, 'demo');
    assert.equal(status.evaluator_keys, true);
    const { api_key } = await (await json(target, '/api/eval/team', {})).json();
    const forbidden = await chat(target, 'invalid', 'Call OpenAI', { model: 'openai' }, headers);
    assert.equal(forbidden.status, 401);

    const response = await chat(target, api_key, `Accidentally pasted ${gemini}`, { model: 'openai' }, headers);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-tomato-mode'), 'evaluator-keys');
    assert.equal(response.headers.get('x-tomato-provider'), 'openai');
    assert.equal(response.headers.get('x-tomato-cache'), 'BYPASS');
    assert.equal((await response.json()).choices[0].message.content, 'Fixture response from openai');
    const trace = await waitFor(async () => {
      const item = await json(target, `/api/admin/traces/${response.headers.get('x-tomato-trace-id')}`);
      return item.ok && await item.json();
    });
    assert.equal(trace.redactions.PROVIDER_KEY, 1);
    assert.equal(trace.mode, 'evaluator-keys');
    assert.ok(![openai, gemini].some(secret => JSON.stringify(trace).includes(secret)));

    const stream = await chat(target, api_key, 'Reply pong', {
      model: 'openai', stream: true, stream_options: { include_usage: true }
    }, { ...headers, 'x-tomato-chaos': 'fail-provider=openai' });
    assert.equal(stream.headers.get('x-tomato-mode'), 'evaluator-keys');
    assert.equal(stream.headers.get('x-tomato-provider'), 'gemini');
    const events = await frames(stream);
    assert.equal(events[0].choices[0].delta.content, 'Fixture response from gemini');
    assert.equal(events.at(-1).usage.total_tokens, 24);

    const missingKey = await chat(target, api_key, 'Reply pong', { model: 'gemini' }, { 'x-tomato-openai-key': openai });
    assert.equal(missingKey.status, 400);
    const rejected = await chat(target, api_key, 'Reply pong', {}, { 'x-tomato-openai-key': 'incorrect-openai-fixture' });
    assert.equal(rejected.status, 401);
    assert.equal((await rejected.json()).error.code, 'provider_key_rejected');

    const refund = await json(target, '/api/admin/refund', { message: 'Refund TM-1042', model: 'gemini' }, headers);
    assert.equal(refund.status, 201);
    const resolution = await refund.json();
    assert.equal(resolution.mode, 'evaluator-keys');
    assert.equal(resolution.message, 'Fixture response from gemini');
    assert.deepEqual(resolution.steps.map(step => step.tool), ['lookup_order', 'check_refund_policy']);
    const simulation = await chat(target, api_key, 'Reply pong');
    assert.equal(simulation.headers.get('x-tomato-mode'), 'demo');
    assert.equal((await simulation.json()).choices[0].message.content, 'pong');
  } finally {
    await instance.stop();
  }
});
