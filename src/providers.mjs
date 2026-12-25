import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { getVercelOidcToken } from '@vercel/oidc';
import { providerTimeout, demo, functionMode } from './config.mjs';

const managedGateway = Boolean(process.env.AI_GATEWAY_API_KEY || (functionMode && process.env.USE_VERCEL_AI_GATEWAY === 'true'));
import { sse } from './http.mjs';

function adapter(name, key, model, url, input, output, quality, latency) {
  const prefix = name.toUpperCase();
  const inputRate = Number(process.env[`${prefix}_INPUT_INR`] ?? input);
  const outputRate = Number(process.env[`${prefix}_OUTPUT_INR`] ?? output);
  if (![inputRate, outputRate].every(rate => Number.isFinite(rate) && rate >= 0 && rate <= 1e6)) {
    throw new Error('Invalid provider price configuration');
  }
  return {
    name, key, model, url, managed: !key && managedGateway, input: inputRate, output: outputRate, quality, latency,
    failures: 0, openUntil: 0, probing: false, epoch: 0
  };
}

const catalog = [
  adapter('openai', process.env.OPENAI_API_KEY, process.env.OPENAI_MODEL || 'gpt-4.1-mini',
    'https://api.openai.com/v1/chat/completions', 34, 136, 2, 650),
  adapter('gemini', process.env.GEMINI_API_KEY, process.env.GEMINI_MODEL || 'gemini-2.5-flash',
    'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', 25.5, 212.5, 1, 500)
];

export const providers = catalog.filter(provider => demo || provider.key || provider.managed);
export const evaluatorModels = catalog.map(({ name, model }) => ({ name, model }));

// Separate evaluator accounts on a team keep independent circuit state.
const evaluatorCircuits = new Map();
export function evaluatorProviders(teamId, keys) {
  const fingerprint = createHash('sha256').update(JSON.stringify([keys.openai, keys.gemini])).digest('hex');
  const scope = `${teamId}:${fingerprint}`;
  let entries = evaluatorCircuits.get(scope);
  if (!entries) {
    entries = catalog.map(provider => ({ ...provider, key: undefined, managed: false,
      failures: 0, openUntil: 0, probing: false, epoch: 0 }));
  }
  evaluatorCircuits.delete(scope);
  if (evaluatorCircuits.size >= 1024) evaluatorCircuits.delete(evaluatorCircuits.keys().next().value);
  evaluatorCircuits.set(scope, entries);
  return entries.filter(provider => Object.hasOwn(keys, provider.name));
}

const chooser = {
  cheapest: (a, b) => a.input + a.output * 0.4 - b.input - b.output * 0.4,
  fastest: (a, b) => a.latency - b.latency,
  best_quality: (a, b) => b.quality - a.quality
};

export function candidates(model, policy, request = {}, available = providers) {
  const preferred = available.find(provider => provider.model === model || provider.name === model);
  if (request.pin) return preferred ? [preferred] : [];
  const sorted = [...available].sort(chooser[policy]);
  return preferred ? [preferred, ...sorted.filter(provider => provider !== preferred)] : sorted;
}

export const publicProviders = () => providers.map(provider => ({
  name: provider.name, model: provider.model, input_inr_per_million: provider.input,
  output_inr_per_million: provider.output, ttft_ms: Math.round(provider.latency),
  circuit: provider.openUntil > Date.now() ? 'open' : provider.openUntil ? 'half-open' : 'closed'
}));

const breakerMs = 15000;

export function acquire(provider, now = Date.now()) {
  if (provider.openUntil > now || provider.probing) return null;
  const probe = Boolean(provider.openUntil);
  if (probe) provider.probing = true;
  return { epoch: provider.epoch, probe };
}

export function release(provider, lease, outcome, latency, now = Date.now()) {
  if (provider.epoch !== lease.epoch) return;
  if (lease.probe) provider.probing = false;
  if (outcome === 'ok') {
    provider.failures = 0;
    provider.openUntil = 0;
    provider.latency = provider.latency * 0.8 + latency * 0.2;
    if (lease.probe) provider.epoch++;
  } else if (outcome === 'retryable' && (++provider.failures >= 3 || lease.probe)) {
    provider.openUntil = now + breakerMs;
    provider.epoch++;
  }
}

export class ProviderError extends Error {
  constructor(status, code, retryable = false) {
    super(code);
    Object.assign(this, { status, code, retryable });
  }
}

export const retryableStatus = status => status === 429 || status === 408 || status >= 500;
export function asProviderError(error) {
  if (error instanceof ProviderError) return error;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return new ProviderError(504, 'upstream_timeout', true);
  return new ProviderError(502, 'upstream_connection', true);
}

export function usageOf(data) {
  const usage = data?.usage;
  if (!usage || !Number.isSafeInteger(usage.prompt_tokens) || !Number.isSafeInteger(usage.completion_tokens) ||
    usage.prompt_tokens < 0 || usage.completion_tokens < 0) return null;
  return {
    prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens,
    total_tokens: Number.isSafeInteger(usage.total_tokens) && usage.total_tokens >= 0 ?
      usage.total_tokens : usage.prompt_tokens + usage.completion_tokens
  };
}

// Rates in INR per million tokens are also micro-INR per token.
export const price = (provider, usage) => Math.round(provider.input * usage.prompt_tokens + provider.output * usage.completion_tokens);

function providerBody(body, provider) {
  const payload = { ...body, model: provider.model };
  if (body.stream) payload.stream_options = { include_usage: true };
  if (provider.managed) {
    payload.model = `${provider.name === 'gemini' ? 'google' : 'openai'}/${provider.model}`;
    return payload;
  }
  if (provider.name === 'gemini') {
    payload.max_tokens = payload.max_completion_tokens;
    delete payload.max_completion_tokens;
    payload.messages = payload.messages.map(message =>
      message.role === 'developer' ? { ...message, role: 'system' } : message);
    delete payload.parallel_tool_calls;
    if (provider.model.startsWith('gemini-2.5-flash')) payload.reasoning_effort = 'none';
  }
  return payload;
}

export async function callProvider(provider, body, evaluatorKey) {
  const start = performance.now();
  if (demo && !evaluatorKey) {
    const completion = demoCompletion(provider, body);
    const delay = Number(process.env.DEMO_PROVIDER_DELAY_MS ?? 75);
    if (body.stream) return { stream: demoStream(completion, delay), start };
    await new Promise(resolve => setTimeout(resolve, delay));
    return { completion, start, ms: performance.now() - start };
  }
  const direct = evaluatorKey ? { ...provider, managed: false } : provider;
  let key = evaluatorKey || direct.key;
  if (direct.managed) {
    try { key = process.env.AI_GATEWAY_API_KEY || await getVercelOidcToken(); }
    catch { throw new ProviderError(401, 'upstream_credentials_unavailable'); }
  }
  const url = direct.managed ? 'https://ai-gateway.vercel.sh/v1/chat/completions' : direct.url;
  const response = await fetch(url, {
    method: 'POST', signal: AbortSignal.timeout(providerTimeout), redirect: 'error',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(providerBody(body, direct))
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ProviderError(response.status, `upstream_${response.status}`, retryableStatus(response.status));
  }
  if (body.stream) return { stream: readProviderStream(response), start };
  const completion = await response.json();
  if (!Array.isArray(completion.choices) || !completion.choices.length) throw new ProviderError(502, 'upstream_invalid_response', true);
  return { completion, start, ms: performance.now() - start };
}

async function* readProviderStream(response) {
  for await (const data of sse(response.body)) {
    if (data === '[DONE]') return;
    const chunk = JSON.parse(data);
    if (chunk.error) {
      const status = Number(chunk.error.status) || 502;
      throw new ProviderError(status, 'upstream_stream_error', retryableStatus(status));
    }
    if (Array.isArray(chunk.choices)) yield chunk;
  }
  throw new ProviderError(502, 'upstream_stream_truncated', true);
}

function demoJson(schema) {
  if (!schema || typeof schema !== 'object') return null;
  if ('const' in schema) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf || schema.oneOf) return demoJson((schema.anyOf || schema.oneOf)[0]);
  if (schema.type === 'object' || schema.properties) return Object.fromEntries(
    Object.entries(schema.properties || {}).map(([key, value]) => [key, demoJson(value)]));
  if (schema.type === 'array') return Array.from({ length: Math.min(10, schema.minItems || 0) }, () => demoJson(schema.items));
  if (['integer', 'number'].includes(schema.type)) return schema.minimum || 1;
  if (schema.type === 'boolean') return true;
  if (schema.type === 'null') return null;
  return 'approved';
}

function demoCompletion(provider, body) {
  const user = body.messages.filter(message => message.role === 'user').at(-1)?.content;
  const text = typeof user === 'string' ? user : JSON.stringify(user ?? '');
  const toolResults = body.messages.filter(message => message.role === 'tool').map(message => {
    try { return JSON.parse(message.content); } catch { return {}; }
  });
  const createCall = (name, args) => ({
    id: `call_${randomUUID().slice(0, 12)}`, type: 'function', function: { name, arguments: JSON.stringify(args) }
  });
  const message = { role: 'assistant', content: null };
  const id = text.match(/TM-\d{4}/i)?.[0].toUpperCase();
  const tool = body.tools?.find(tool => tool.function.name === 'lookup_order');
  const forced = typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : null;
  if (forced || (!toolResults.length && body.tool_choice === 'required' && body.tools?.length)) {
    message.tool_calls = [createCall(forced || body.tools[0].function.name, id ? { order_id: id } : {})];
  } else if (tool && id && !toolResults.length && body.tool_choice !== 'none') {
    message.tool_calls = [createCall('lookup_order', { order_id: id })];
  } else if (tool && toolResults[0]?.id && toolResults.length === 1) {
    message.tool_calls = [createCall('check_refund_policy', { order_id: toolResults[0].id })];
  } else if (tool && toolResults.length) {
    const [order, ruling] = toolResults;
    message.content = order.error || (ruling?.eligible
      ? `Order ${order.id} (${order.item}) is eligible for a ₹${order.amount} refund review. ${ruling.reason}`
      : `Order ${order.id} is outside the automatic refund policy. ${ruling?.reason || 'Contact support for a review.'}`);
  } else if (tool) {
    message.content = 'Please share your Tomato order ID, such as TM-1042, so I can check refund eligibility.';
  } else if (body.response_format?.type === 'json_schema') {
    const repair = body.messages.some(message => String(message.content).startsWith('Your previous response'));
    message.content = /demo schema repair/i.test(text) && !repair ? '{}' :
      JSON.stringify(demoJson(body.response_format.json_schema.schema));
  } else if (body.response_format?.type === 'json_object') {
    message.content = JSON.stringify({ status: 'ok' });
  } else if (body.messages.some(message => String(message.content).includes('ELIGIBLE or REVIEW'))) {
    const improved = body.messages.some(message => String(message.content).includes('within seven days'));
    message.content = /cancelled|missing|damaged/.test(text.toLowerCase()) && (improved || !/damaged/.test(text.toLowerCase())) &&
      !/12 days|already refunded/.test(text.toLowerCase()) ? 'ELIGIBLE' : 'REVIEW';
  } else if (/\b(?:refund|return)(?:s)?\b.+\b(?:policy|rules|guidelines)\b/i.test(text)) {
    message.content = 'Tomato reviews eligible food-quality and missing-item refunds within seven days. Keep your order ID handy so support can verify the order.';
  } else if (/\bpong\b/i.test(text)) {
    message.content = 'pong';
  } else if (/\[REDACTED_/.test(text)) {
    message.content = 'I can help without personal identifiers. The gateway redacted sensitive details before forwarding this request.';
  } else {
    message.content = 'Tomato Gateway is online. For refund help, open the refund agent and enter an order ID.';
  }
  const input = Math.max(1, Math.ceil(JSON.stringify(body.messages).length / 4));
  const output = Math.max(1, Math.ceil(JSON.stringify(message).length / 4));
  return {
    id: `chatcmpl-${randomUUID()}`, model: provider.model, created: Math.floor(Date.now() / 1000),
    object: 'chat.completion', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
  };
}

async function* demoStream(completion, delay) {
  const { id, model, created, choices, usage } = completion;
  const base = { id, model, created, object: 'chat.completion.chunk' };
  const { message, finish_reason } = choices[0];
  const chunk = (delta, finish = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] });
  await new Promise(resolve => setTimeout(resolve, delay));
  yield chunk({ role: 'assistant' });
  if (message.tool_calls) yield chunk({ tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })) });
  if (message.content) {
    for (const content of message.content.match(/.{1,24}/gu) || []) yield chunk({ content });
  }
  yield chunk({}, finish_reason);
  yield { ...base, choices: [], usage };
}
