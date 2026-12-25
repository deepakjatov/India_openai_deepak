import { randomBytes } from 'node:crypto';

export const functionMode = process.env.VERCEL === '1' || process.env.TOMATO_FUNCTION_MODE === 'true';
export const remoteDatabase = process.env.TURSO_DATABASE_URL;
export const demo = process.env.DEMO_MODE === 'true' ||
  (functionMode && !remoteDatabase && process.env.TOMATO_HOSTED_PREVIEW === 'true');
export const localDemo = demo && !functionMode;
export const evalHooks = localDemo || process.env.ENABLE_EVAL_HOOKS === 'true';
export const evaluatorKeysEnabled = evalHooks && process.env.ENABLE_EVAL_BYOK === 'true';
export const adminToken = process.env.ADMIN_TOKEN || (localDemo ? 'tomato-local-admin' : '');
export const adminTokenHash = process.env.ADMIN_TOKEN_HASH || '';
export const internalToken = process.env.INTERNAL_TOKEN || (functionMode ? randomBytes(32).toString('hex') : demo ? 'tomato-local-internal' : '');
export const publicHost = process.env.HOST || (demo ? '127.0.0.1' : '0.0.0.0');
export const serviceHost = process.env.SERVICE_HOST || '127.0.0.1';
export const gatewayPort = Number(process.env.PORT || (demo ? 3400 : 3000));
export const controlPort = Number(process.env.CONTROL_PORT || (demo ? 3411 : 3101));
export const workerPort = Number(process.env.WORKER_PORT || (demo ? 3412 : 3102));
export const gatewayUrl = process.env.GATEWAY_URL || `http://127.0.0.1:${gatewayPort}`;
export const controlUrl = process.env.CONTROL_URL || `http://127.0.0.1:${controlPort}`;
export const workerUrl = process.env.WORKER_URL || `http://127.0.0.1:${workerPort}`;
export const dbPath = process.env.DATA_FILE || './data/tomato.sqlite';
export const providerTimeout = Number(process.env.PROVIDER_TIMEOUT_MS || 25000);
export const spendMicros = value => Math.round(value * 1e6);
export const deploymentBudget = functionMode ? spendMicros(Number(process.env.PLATFORM_BUDGET_INR || 300)) : null;

export function assertEnvironment() {
  if (functionMode) {
    if ((adminToken && adminToken.length < 24) || (adminTokenHash && !/^[a-f0-9]{64}$/.test(adminTokenHash)) ||
      !Number.isSafeInteger(deploymentBudget) || deploymentBudget <= 0 || adminToken === internalToken) {
      throw new Error('Invalid Vercel admin access or platform budget configuration.');
    }
    return;
  }
  if (!demo && (adminToken.length < 24 || internalToken.length < 24 || adminToken === internalToken)) {
    throw new Error('Set separate ADMIN_TOKEN and INTERNAL_TOKEN values of at least 24 characters.');
  }
  if (demo && publicHost !== '127.0.0.1') {
    throw new Error('Demo mode must listen on loopback.');
  }
}
