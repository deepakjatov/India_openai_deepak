import { createServer, request as proxyRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import Ajv from 'ajv';
import { controlUrl, demo, evalHooks, evaluatorKeysEnabled, functionMode, gatewayPort, internalToken, providerTimeout, publicHost, assertEnvironment } from './config.mjs';
import { ApiError, bearer, event, invalid, listen, matchesSecret, readJson, sendError, sendJson, startSse } from './http.mjs';
import { authenticate, chargeRpm, getTeam, hash, reserve, settle } from './store.mjs';
import { enforceTopics, scrub, validateChat } from './guardrails.mjs';
import { resolvePrompt } from './prompts.mjs';
import { cacheQuery, lookup, remember } from './cache.mjs';
import { acquire, asProviderError, callProvider, candidates, evaluatorModels, evaluatorProviders, price, providers, publicProviders, release, usageOf } from './providers.mjs';
import { publishTrace, traceCounts } from './telemetry.mjs';
import { background } from './background.mjs';
import { evaluatorKeyHeaders, readEvaluatorKeys } from './evaluator-keys.mjs';

assertEnvironment();
const ajv = new Ajv({ strict: false, allErrors: false, validateFormats: false, ownProperties: true, addUsedSchema: false });
const validators = new Map();
const zeroUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
const rounded = value => Math.round(value * 100) / 100;

function schemaValidator(format) {
  if (format?.type === 'json_object') return value => !!value && typeof value === 'object' && !Array.isArray(value);
  if (format?.type !== 'json_schema') return null;
  const schema = format.json_schema.schema;
  const serialized = JSON.stringify(schema);
  if (serialized.length > 12000) throw invalid('JSON schemas are limited to 12000 characters.');
  const key = hash(serialized);
  if (validators.has(key)) return validators.get(key);
  let validate;
  try {
    // Bound schema compilation work and avoid executing caller-supplied regular expressions in the gateway.
    if (/"(?:pattern|patternProperties|\$dynamicRef|\$recursiveRef)"\s*:/.test(serialized)) throw new Error();
    validate = ajv.compile(schema);
  } catch {
    throw invalid('Invalid or unsupported JSON Schema. Regex and dynamic references are disabled.');
  }
  if (validators.size >= 128) validators.delete(validators.keys().next().value);
  validators.set(key, validate);
  return validate;
}

function matchesOutput(completion, validator) {
  const choice = completion.choices[0];
  if (choice.finish_reason === 'tool_calls') return true;
  try { return validator(JSON.parse(choice.message.content)); } catch { return false; }
}

function estimate(body, provider) {
  const input = Buffer.byteLength(JSON.stringify(body)) + 48;
  const output = body.max_completion_tokens;
  return { tokens: input + output, micros: price(provider, { prompt_tokens: input, completion_tokens: output }) };
}

async function upstream(team, ranked, body, trace, chaos, consume, keys) {
  let last;
  let budgetError;
  for (const [position, provider] of ranked.entries()) {
    if (provider.name === chaos) {
      trace.attempts.push({ provider: provider.name, outcome: 'chaos_injected', ms: 0 });
      continue;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const lease = acquire(provider);
      if (!lease) {
        trace.attempts.push({ provider: provider.name, outcome: 'circuit_open', ms: 0 });
        break;
      }
      const id = randomUUID();
      const quota = estimate(body, provider);
      try {
        await reserve(team.id, id, quota.tokens, quota.micros, providerTimeout + 30000);
      } catch (error) {
        release(provider, lease, 'cancelled', 0);
        if (!(error instanceof ApiError) || error.status !== 429) throw error;
        budgetError = error;
        break;
      }
      const start = performance.now();
      let usage = null;
      let outcome = 'cancelled';
      let firstMs = 0;
      let committed = false;
      try {
        const response = await callProvider(provider, body, keys?.[provider.name]);
        const first = response.stream ? await response.stream.next() : null;
        if (first?.done) throw new Error('Empty SSE stream');
        firstMs = performance.now() - start;
        trace.provider = provider.name;
        trace.model = provider.model;
        trace.fallback ||= position > 0;
        if (response.completion) usage = usageOf(response.completion);
        const result = await consume(response, first, firstMs, provider, meta => {
          if (meta.committed) committed = true;
          if (meta.usage) usage = meta.usage;
        });
        outcome = 'ok';
        return result;
      } catch (error) {
        if (error instanceof ApiError) throw error;
        last = asProviderError(error);
        outcome = last.code;
        if (committed) throw new ApiError(502, last.code, 'The provider stream ended before completion.');
        if (!last.retryable || attempt) break;
      } finally {
        const micros = usage ? price(provider, usage) : 0;
        release(provider, lease, outcome === 'ok' ? 'ok' : last?.retryable && outcome !== 'cancelled' ? 'retryable' : 'cancelled', firstMs);
        await settle(id, team.id, usage?.total_tokens || 0, micros);
        trace.tokens += usage?.total_tokens || 0;
        trace.prompt_tokens += usage?.prompt_tokens || 0;
        trace.completion_tokens += usage?.completion_tokens || 0;
        trace.cost_micros += micros;
        trace.provider_ms += performance.now() - start;
        if (!usage && (committed || outcome === 'ok')) trace.usage_missing = true;
        trace.attempts.push({ provider: provider.name, outcome, ms: rounded(performance.now() - start) });
      }
      await pause(70 + Math.round(Math.random() * 50));
    }
  }
  if (budgetError && !last) throw budgetError;
  if (keys && (last?.status === 401 || last?.status === 403)) {
    throw new ApiError(401, 'provider_key_rejected', 'A provider rejected the supplied key or model access.');
  }
  if (keys && last?.status === 400) {
    throw new ApiError(400, 'provider_request_rejected', 'The provider rejected the request. Check the key and model access.');
  }
  if (keys && last?.status === 429) {
    throw new ApiError(429, 'provider_quota_exceeded', 'The supplied provider account is out of quota or rate limited.', 2);
  }
  throw new ApiError(503, 'providers_unavailable', 'All eligible providers are unavailable.', 2);
}

function synthesizedChunk(completion, delta, finish) {
  return {
    id: completion.id, created: completion.created, model: completion.model,
    object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }]
  };
}

async function sendBufferedStream(res, trace, completion, includeUsage) {
  if (res.destroyed) return;
  startSse(res, trace.id);
  const { message, finish_reason } = completion.choices[0];
  const toolCalls = message.tool_calls?.map((call, index) => ({ ...call, index }));
  const delta = { role: 'assistant', ...(toolCalls ? { tool_calls: toolCalls } : { content: message.content }) };
  await event(res, synthesizedChunk(completion, delta, null));
  await event(res, synthesizedChunk(completion, {}, finish_reason));
  if (includeUsage) await event(res, { ...synthesizedChunk(completion, {}, null), choices: [], usage: usageOf(completion) });
  await event(res, '[DONE]');
  res.end();
}

async function chat(req, res) {
  const start = performance.now();
  const trace = {
    id: randomUUID(), ts: Date.now(), status: 200, route: 'default', provider: null, model: null,
    mode: demo ? 'demo' : 'live',
    tokens: 0, prompt_tokens: 0, completion_tokens: 0, cost_micros: 0, provider_ms: 0,
    attempts: [], fallback: false, cache: 'bypass', redactions: {}, repaired: false
  };
  res.setHeader('x-tomato-trace-id', trace.id);
  try {
    const token = bearer(req);
    const isInternal = matchesSecret(token, internalToken);
    const key = isInternal ? null : await authenticate(token);
    const team = await getTeam(isInternal ? String(req.headers['x-tomato-team-id'] || '') : key.team_id);
    if (!team) throw new ApiError(401, 'invalid_api_key', 'Team unavailable.');
    trace.team_id = team.id;
    if (key) await chargeRpm(key.id, team.rpm);
    const evaluatorKeys = readEvaluatorKeys(req.headers);
    const credentials = Object.values(evaluatorKeys || {});
    const available = evaluatorKeys ? evaluatorProviders(team.id, evaluatorKeys) : providers;
    if (evaluatorKeys) trace.mode = 'evaluator-keys';
    res.setHeader('x-tomato-mode', trace.mode);
    const body = await readJson(req);
    const payload = validateChat(body);
    const route = req.headers['x-tomato-route'] || 'default';
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(route)) throw invalid('Invalid route name.');
    trace.route = scrub(route, trace.redactions, credentials);
    trace.stream = body.stream === true;
    const policy = team.routes[route] || team.policy;
    trace.policy = policy;
    enforceTopics(payload.messages, team.blocked_topics);
    if (body.tomato?.prompt) {
      const prompt = await resolvePrompt(body.tomato.prompt);
      trace.prompt = { slug: prompt.slug, version: prompt.version };
      payload.messages = [{ role: 'system', content: prompt.content }, ...payload.messages];
    }
    const safe = scrub(payload, trace.redactions, credentials);
    safe.temperature ??= 0;
    const validator = schemaValidator(safe.response_format);
    const chaos = evalHooks ? req.headers['x-tomato-chaos']?.match(/^fail-provider=([a-z0-9_-]+)$/)?.[1] : null;
    if (chaos && !evaluatorModels.some(provider => provider.name === chaos)) throw invalid('Unknown chaos provider.');
    const requested = evaluatorModels.find(provider => provider.model === body.model || provider.name === body.model);
    if (evaluatorKeys && requested && !evaluatorKeys[requested.name]) {
      throw invalid('Supply an API key for the requested provider or use model "auto".');
    }
    const isAuto = !providers.some(provider => provider.model === body.model || provider.name === body.model);
    const variant = !evaluatorKeys && !isInternal && isAuto && team.ab_model && providers.some(provider => provider.model === team.ab_model);
    if (variant) trace.variant = Number.parseInt(hash(trace.id).slice(0, 8), 16) % 100 < team.ab_percent ? 'candidate' : 'control';
    const model = trace.variant === 'candidate' ? team.ab_model : body.model;
    const ranked = candidates(model, policy, { pin: isInternal && req.headers['x-tomato-pin'] === 'true' }, available);
    if (!ranked.length) throw new ApiError(503, 'providers_unavailable', 'No eligible providers are configured.');
    const query = cacheQuery(team, route, policy, ranked[0].model, safe, trace.redactions,
      evaluatorKeys || isInternal || chaos || trace.variant || req.headers['x-tomato-cache'] === 'bypass');
    if (query) trace.cache = 'miss';
    const cached = query && await lookup(query);
    if (cached) {
      trace.cache = 'hit';
      trace.model = cached.model;
      res.setHeader('x-tomato-cache', 'HIT');
      sendJson(res, 200, { ...cached, id: `chatcmpl-${trace.id}`, created: Math.floor(Date.now() / 1000), usage: zeroUsage });
      return;
    }
    res.setHeader('x-tomato-cache', query ? 'MISS' : 'BYPASS');
    if (safe.stream && !validator) {
      await upstream(team, ranked, safe, trace, chaos, async (response, first, firstMs, provider, track) => {
        trace.ttft_ms = rounded(performance.now() - start);
        trace.gateway_ms = rounded(trace.ttft_ms - firstMs);
        if (!res.destroyed) {
          res.setHeader('x-tomato-provider', provider.name);
          res.setHeader('x-tomato-gateway-ms', String(trace.gateway_ms));
          startSse(res, trace.id);
        }
        // An upstream stream is committed once it produces a valid first event.
        track({ committed: true });
        for (let frame = first; !frame.done; frame = await response.stream.next()) {
          const chunk = frame.value;
          const usage = usageOf(chunk);
          if (usage) track({ usage });
          if (!chunk.choices.length && !body.stream_options?.include_usage) continue;
          if (chunk.choices.length && !body.stream_options?.include_usage) delete chunk.usage;
          await event(res, chunk);
        }
      }, evaluatorKeys);
      await event(res, '[DONE]');
      res.end();
      return;
    }
    const complete = request => upstream(team, ranked, { ...request, stream: false }, trace, chaos,
      response => response.completion, evaluatorKeys);
    let completion = await complete(safe);
    if (validator && !matchesOutput(completion, validator)) {
      trace.repaired = true;
      completion = await complete({
        ...safe, messages: [...safe.messages,
          { role: 'assistant', content: scrub(String(completion.choices[0]?.message?.content || '').slice(0, 8000), trace.redactions, credentials) },
          { role: 'user', content: 'Your previous response did not satisfy the required JSON schema. Return a corrected JSON value only.' }]
      });
      if (!matchesOutput(completion, validator)) throw new ApiError(502, 'schema_validation_failed', 'Provider output did not match the JSON schema after one repair.');
    }
    if (query && !trace.fallback) {
      const redacted = scrub(completion);
      try { await remember(query, redacted); } catch { console.warn('Cache write failed'); }
    }
    if (safe.stream) await sendBufferedStream(res, trace, completion, body.stream_options?.include_usage);
    else {
      res.setHeader('x-tomato-provider', trace.provider);
      sendJson(res, 200, completion);
    }
    if (!evaluatorKeys && !isInternal && !chaos && !safe.stream && !safe.tools?.length && !validator &&
      team.shadow_model && team.shadow_model !== trace.model) {
      scheduleShadow(team, safe, completion, trace);
    }
  } catch (error) {
    trace.status = error.status || 500;
    trace.error = error.code || 'internal_error';
    sendError(res, error);
  } finally {
    trace.latency_ms = rounded(performance.now() - start);
    trace.provider_ms = rounded(trace.provider_ms);
    if (res.destroyed && !res.writableEnded && trace.status === 200) trace.status = 499;
    publishTrace(trace);
  }
}

let shadows = 0;
function scheduleShadow(team, body, primary, parent) {
  const provider = providers.find(provider => provider.model === team.shadow_model);
  if (!provider || shadows >= 4) return;
  shadows++;
  const execute = async () => {
    const start = performance.now();
    const trace = {
      id: randomUUID(), ts: Date.now(), team_id: team.id, route: 'shadow', status: 200, model: provider.model,
      provider: null, tokens: 0, prompt_tokens: 0, completion_tokens: 0, cost_micros: 0, provider_ms: 0,
      cache: 'bypass', fallback: false, attempts: [], shadow_of: parent.id, primary_latency_ms: parent.latency_ms,
      shadow_agreement: null
    };
    try {
      const result = await upstream(team, [provider], { ...body, stream: false }, trace, null, response => response.completion);
      const normalize = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : null;
      trace.shadow_agreement = normalize(result.choices[0].message.content) === normalize(primary.choices[0].message.content);
    } catch (error) {
      trace.status = error.status || 500;
      trace.error = error.code || 'internal_error';
    } finally {
      trace.latency_ms = rounded(performance.now() - start);
      trace.provider_ms = rounded(trace.provider_ms);
      publishTrace(trace);
      shadows--;
    }
  };
  if (functionMode) background(execute, 'Shadow call failed');
  else setImmediate(execute);
}

function proxy(req, res) {
  const target = new URL(req.url, controlUrl);
  if (target.origin !== new URL(controlUrl).origin) throw invalid('Invalid path.');
  const upstream = proxyRequest(target, { method: req.method, headers: req.headers }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  upstream.setTimeout(55000, () => upstream.destroy());
  upstream.on('error', () => sendError(res, new ApiError(503, 'control_unavailable', 'Control plane is unavailable.')));
  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy();
  });
  req.pipe(upstream);
}

export async function handleGateway(req, res, onMiss = proxy) {
  try {
    if (!req.url.startsWith('/') || req.url.startsWith('//')) throw invalid('Invalid path.');
    const path = new URL(req.url, 'http://local').pathname;
    if (req.method === 'POST' && path === '/v1/chat/completions') return await chat(req, res);
    if (req.method === 'GET' && path === '/v1/models') {
      if (!matchesSecret(bearer(req), internalToken)) await authenticate(bearer(req));
      return sendJson(res, 200, { object: 'list', data: (evaluatorKeysEnabled ? evaluatorModels : providers).map(provider => ({
        id: provider.model, object: 'model', created: 0, owned_by: provider.name
      })) });
    }
    if (req.method === 'GET' && path === '/healthz') return sendJson(res, providers.length ? 200 : 503, {
      service: 'gateway', mode: demo ? 'demo' : 'live', providers: providers.length, ...traceCounts()
    });
    if (req.method === 'GET' && path === '/api/eval/providers' && evalHooks) return sendJson(res, 200, {
      providers: (evaluatorKeysEnabled ? evaluatorModels : providers).map(provider => provider.name)
    });
    if (req.method === 'GET' && path === '/internal/providers') {
      if (!matchesSecret(bearer(req), internalToken)) throw new ApiError(404, 'not_found', 'Not found.');
      return sendJson(res, 200, publicProviders());
    }
    if (path.startsWith('/internal/')) throw new ApiError(404, 'not_found', 'Not found.');
    await onMiss(req, res);
  } catch (error) {
    sendError(res, error);
  }
}

export async function invokeChat(teamId, route, body, pin, evaluatorKeys) {
  const req = Readable.from([Buffer.from(JSON.stringify({ ...body, stream: false }))]);
  req.headers = {
    authorization: `Bearer ${internalToken}`, 'x-tomato-team-id': teamId,
    'x-tomato-route': route, 'x-tomato-pin': String(pin), ...evaluatorKeyHeaders(evaluatorKeys)
  };
  const headers = new Map();
  let status;
  let data;
  const res = {
    setHeader: (name, value) => headers.set(name, value),
    writeHead: code => { status = code; },
    end: value => { data = JSON.parse(value); res.writableEnded = true; }
  };
  await chat(req, res);
  return { status, data, trace_id: headers.get('x-tomato-trace-id') };
}

if (!functionMode) listen(createServer((req, res) => handleGateway(req, res)), gatewayPort, publicHost);
