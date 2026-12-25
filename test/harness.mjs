import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import { once } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';

async function openPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

export async function waitFor(fn, ms = 10000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const result = await fn();
    if (result) return result;
    await pause(90);
  }
  throw new Error('Timed out waiting for service state');
}

export async function startHarness(env = {}) {
  const [port, control, worker] = await Promise.all([openPort(), openPort(), openPort()]);
  const directory = await mkdtemp(join(tmpdir(), 'tomato-test-'));
  const base = `http://127.0.0.1:${port}`;
  const children = ['worker', 'control', 'gateway'].map(service => spawn(process.execPath,
    ['--disable-warning=ExperimentalWarning', `src/${service}.mjs`], {
      env: { ...process.env, DEMO_MODE: 'true', DATA_FILE: join(directory, 'test.sqlite'),
        PORT: String(port), CONTROL_PORT: String(control), WORKER_PORT: String(worker), HOST: '127.0.0.1',
        SERVICE_HOST: '127.0.0.1', GATEWAY_URL: base, CONTROL_URL: `http://127.0.0.1:${control}`,
        WORKER_URL: `http://127.0.0.1:${worker}`, ADMIN_TOKEN: 'tomato-local-admin',
        INTERNAL_TOKEN: 'tomato-local-internal', DEMO_PROVIDER_DELAY_MS: '10', ...env },
      stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true
    }));
  const errors = [];
  for (const child of children) child.stderr.on('data', data => errors.push(String(data)));
  const stop = async () => {
    await Promise.all(children.map(child => {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      const exit = once(child, 'exit');
      child.kill();
      return exit;
    }));
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  };
  try {
    await waitFor(async () => {
      if (children.some(child => child.exitCode !== null)) throw new Error(errors.join('\n'));
      try {
        const response = await fetch(`${base}/api/admin/state`, { signal: AbortSignal.timeout(700) });
        return response.ok;
      } catch { return false; }
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return { base, stop };
}

export const json = (base, path, body, headers = {}, method = body === undefined ? 'GET' : 'POST') =>
  fetch(`${base}${path}`, {
    method, headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
export const auth = apiKey => ({ authorization: `Bearer ${apiKey}` });
export const chat = (base, key, content, options = {}, headers = {}) => json(base, '/v1/chat/completions',
  { model: 'auto', messages: [{ role: 'user', content }], ...options }, { ...auth(key), ...headers });

export async function startFunctionHarness({ evaluatorKeys = false } = {}) {
  const port = await openPort();
  const base = `http://127.0.0.1:${port}`;
  const token = randomBytes(32).toString('hex');
  const fixture = evaluatorKeys ? "import './test/evaluator-provider-fixture.mjs';" : '';
  const entry = `${fixture} import { createServer } from 'node:http'; import handler from './api/platform.mjs'; createServer(handler).listen(Number(process.env.PORT), '127.0.0.1');`;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', entry], {
    env: { ...process.env, PORT: String(port), TOMATO_FUNCTION_MODE: 'true', DEMO_MODE: 'false',
      TOMATO_HOSTED_PREVIEW: 'true', ENABLE_EVAL_HOOKS: 'true', PUBLIC_EVAL_OVERVIEW: 'true', TURSO_DATABASE_URL: '',
      ENABLE_EVAL_BYOK: String(evaluatorKeys), OPENAI_MODEL: 'gpt-4.1-mini', GEMINI_MODEL: 'gemini-2.5-flash',
      ADMIN_TOKEN: '', ADMIN_TOKEN_HASH: createHash('sha256').update(token).digest('hex'), DEMO_PROVIDER_DELAY_MS: '5' },
    stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true
  });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  };
  try {
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(stderr);
      try { return (await json(base, '/api/status')).ok; } catch { return false; }
    });
  } catch (error) {
    await stop();
    throw error;
  }
  return { base, token, stop };
}
