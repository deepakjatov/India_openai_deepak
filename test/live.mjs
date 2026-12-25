import assert from 'node:assert/strict';
import { auth, chat, json } from './harness.mjs';
import { sse } from '../src/http.mjs';

const base = process.env.TOMATO_URL;
if (!base) throw new Error('Set TOMATO_URL to the evaluation deployment URL.');
const status = await (await json(base, '/api/status')).json();
const { EVAL_OPENAI_API_KEY: openaiKey, EVAL_GEMINI_API_KEY: geminiKey } = process.env;
const useEvaluatorKeys = Boolean(openaiKey || geminiKey);
if (useEvaluatorKeys) {
  assert.ok(openaiKey && geminiKey, 'Set both evaluator provider variables for the BYOK smoke test.');
  assert.equal(status.evaluator_keys, true, 'Enable evaluator-supplied keys on the deployment.');
} else {
  assert.equal(status.mode, 'live', 'Use a live deployment or set both evaluator provider variables.');
}
const evaluatorHeaders = useEvaluatorKeys ? {
  'x-tomato-openai-key': openaiKey, 'x-tomato-gemini-key': geminiKey
} : {};
const expectedMode = useEvaluatorKeys ? 'evaluator-keys' : 'live';
const providerResponse = await json(base, '/api/eval/providers');
assert.equal(providerResponse.status, 200, 'Enable evaluation hooks on the evaluation deployment.');
const { providers } = await providerResponse.json();
assert.ok(providers.length >= 2, 'At least two real providers must be configured.');
const key = process.env.TOMATO_KEY || (await (await json(base, '/api/eval/team', { budget_inr: 10 })).json()).api_key;
assert.ok(key);
const modelList = await json(base, '/v1/models', undefined, auth(key));
assert.equal(modelList.status, 200);
const tools = [{ type: 'function', function: {
  name: 'lookup_order', description: 'Look up an order by ID.',
  parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] }
} }];
for (const provider of providers) {
  const response = await chat(base, key, 'Call lookup_order for order TM-1042 now.', {
    model: provider, stream: true, stream_options: { include_usage: true }, tools,
    tool_choice: { type: 'function', function: { name: 'lookup_order' } }
  }, evaluatorHeaders);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-tomato-mode'), expectedMode);
  assert.equal(response.headers.get('x-tomato-provider'), provider);
  let called = false, usage = false, done = false;
  for await (const frame of sse(response.body)) {
    if (frame === '[DONE]') { done = true; continue; }
    const chunk = JSON.parse(frame);
    assert.ok(!chunk.error, 'Stream errored after opening.');
    called ||= Boolean(chunk.choices?.some(choice => choice.delta?.tool_calls?.length));
    usage ||= Number.isSafeInteger(chunk.usage?.total_tokens);
  }
  assert.ok(called && usage && done, `${provider} must return a tool call, usage, and [DONE].`);
  const fallback = await chat(base, key, 'Say pong', { model: provider },
    { ...evaluatorHeaders, 'x-tomato-chaos': `fail-provider=${provider}` });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers.get('x-tomato-mode'), expectedMode);
  assert.notEqual(fallback.headers.get('x-tomato-provider'), provider);
  await fallback.json();
}
console.log(`Live smoke passed for ${providers.join(', ')}.`);
