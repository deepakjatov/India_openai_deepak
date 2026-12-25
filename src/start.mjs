import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (existsSync('.env')) process.loadEnvFile();
if (process.argv.includes('--demo')) process.env.DEMO_MODE = 'true';
const { assertEnvironment, demo, gatewayPort } = await import('./config.mjs');
assertEnvironment();

const children = ['worker', 'control', 'gateway'].map(service => {
  const file = fileURLToPath(new URL(`./${service}.mjs`, import.meta.url));
  const child = spawn(process.execPath, [...process.execArgv, file], { stdio: 'inherit', windowsHide: true });
  child.on('error', () => stop(1));
  child.on('exit', code => stop(code || 0));
  return child;
});
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  process.exitCode = code;
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
console.log(`Tomato Platform · ${demo ? 'local simulator' : 'live mode'} · http://localhost:${gatewayPort}`);

if (demo && process.env.NO_DEMO_SEED !== 'true') {
  const { setTimeout: pause } = await import('node:timers/promises');
  for (let attempt = 0; attempt < 35 && !stopping; attempt++) {
    try {
      const base = `http://127.0.0.1:${gatewayPort}`;
      const response = await fetch(`${base}/api/admin/teams`, { signal: AbortSignal.timeout(600) });
      if (response.ok) {
        const { teams } = await response.json();
        if (!teams.some(team => team.name === 'Demo Playground')) {
          await fetch(`${base}/api/admin/demo/traffic`, { method: 'POST', signal: AbortSignal.timeout(8000) });
        }
        break;
      }
    } catch { /* allow the child services to start */ }
    await pause(150);
  }
}
