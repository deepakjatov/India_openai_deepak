import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import { createClient } from '@libsql/client/web';
import { dbPath, demo, deploymentBudget, functionMode, remoteDatabase, spendMicros } from './config.mjs';
import { ApiError, invalid, missing } from './http.mjs';

export const hash = value => createHash('sha256').update(value).digest('hex');
const schema = `
  CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, policy TEXT NOT NULL, routes TEXT NOT NULL,
    rpm INTEGER NOT NULL, budget_tokens INTEGER, budget_micros INTEGER,
    tokens INTEGER NOT NULL DEFAULT 0, micros INTEGER NOT NULL DEFAULT 0,
    blocked_topics TEXT NOT NULL, cache_threshold REAL NOT NULL, cache_ttl INTEGER NOT NULL,
    shadow_model TEXT, ab_model TEXT, ab_percent INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS keys (
    id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id), digest TEXT UNIQUE NOT NULL,
    prefix TEXT NOT NULL, minute INTEGER DEFAULT 0, hits INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL, revoked_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS reservations (
    id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id),
    tokens INTEGER NOT NULL, micros INTEGER NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS reservation_team ON reservations(team_id, expires_at);
  CREATE TABLE IF NOT EXISTS provision_limits (minute INTEGER PRIMARY KEY, creations INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS system_teams (name TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id));
  CREATE TABLE IF NOT EXISTS cache (
    id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES teams(id), scope TEXT NOT NULL,
    signature TEXT NOT NULL, vector TEXT NOT NULL, completion TEXT NOT NULL,
    expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS cache_scope ON cache(team_id, scope, signature, expires_at);
  CREATE TABLE IF NOT EXISTS trace_queue (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS traces (
    id TEXT PRIMARY KEY, ts INTEGER NOT NULL, team_id TEXT, status INTEGER NOT NULL, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS trace_time ON traces(ts DESC);
  CREATE INDEX IF NOT EXISTS trace_team_time ON traces(team_id, ts DESC);
  CREATE TABLE IF NOT EXISTS prompts (
    slug TEXT NOT NULL, version INTEGER NOT NULL, template TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(slug, version)
  );
  CREATE TABLE IF NOT EXISTS active_prompts (slug TEXT PRIMARY KEY, version INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS datasets (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, cases TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS eval_runs (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, spec TEXT NOT NULL, result TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, item TEXT NOT NULL, amount INTEGER NOT NULL, state TEXT NOT NULL,
    age_days INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO orders VALUES
    ('TM-1042','Family Margherita Pizza',649,'delivered',1),
    ('TM-2089','Paneer Tikka Bowl',349,'cancelled',0),
    ('TM-3105','Masala Dosa Combo',299,'delivered',12),
    ('TM-4206','Chocolate Brownie',189,'refunded',2);
`;

const remote = remoteDatabase ? createClient({ url: remoteDatabase, authToken: process.env.TURSO_AUTH_TOKEN }) : null;
const storageUnavailable = () => new ApiError(503, 'database_unconfigured', 'Connect a Turso database to this Vercel project.');
let db;
let initialized;
if (!remote && (!functionMode || demo)) {
  if (!functionMode) mkdirSync(dirname(dbPath), { recursive: true });
  db = new DatabaseSync(functionMode ? ':memory:' : dbPath);
  db.exec('PRAGMA busy_timeout=1500;');
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;');
      db.exec(schema);
      break;
    } catch (error) {
      if (attempt >= 5 || ![5, 6].includes(error.errcode & 0xff)) throw error;
      await pause(30 * (attempt + 1) + Math.random() * 25);
    }
  }
}

export function initializeStorage() {
  if (db) return Promise.resolve();
  if (!remote) throw storageUnavailable();
  if (!initialized) {
    const statements = schema.split(';').map(sql => sql.trim()).filter(Boolean);
    initialized = remote.batch(statements, 'write').catch(error => {
      initialized = undefined;
      throw error;
    });
  }
  return initialized;
}

const activeTransaction = new AsyncLocalStorage();
let localWriter = Promise.resolve();

const statements = new Map();
const statement = sql => {
  if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
  return statements.get(sql);
};
async function execute(method, sql, params) {
  const tx = activeTransaction.getStore();
  if (remote) {
    if (!tx) await initializeStorage();
    const { rows, rowsAffected } = await (tx || remote).execute({ sql, args: params });
    if (method === 'run') return { changes: rowsAffected };
    return method === 'get' ? rows[0] : rows;
  }
  if (!db) throw storageUnavailable();
  if (!tx) await localWriter;
  return statement(sql)[method](...params);
}
export const get = (sql, ...params) => execute('get', sql, params);
export const all = (sql, ...params) => execute('all', sql, params);
export const run = (sql, ...params) => execute('run', sql, params);

export async function transaction(fn) {
  if (activeTransaction.getStore()) return fn();
  if (remote) {
    await initializeStorage();
    const tx = await remote.transaction('write');
    try {
      const result = await activeTransaction.run(tx, fn);
      await tx.commit();
      return result;
    } finally {
      tx.close();
    }
  }
  if (!db) throw storageUnavailable();
  const previous = localWriter;
  let unlock;
  localWriter = new Promise(resolve => { unlock = resolve; });
  await previous;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = await activeTransaction.run(true, fn);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    unlock();
  }
}

const policies = new Set(['cheapest', 'fastest', 'best_quality']);
const isPolicy = value => policies.has(value);
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const finite = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;

export function teamSettings(input, previous = {}) {
  const value = {
    name: 'Evaluation team', policy: 'cheapest', routes: {}, rpm: 60,
    budget_tokens: null, budget_inr: null, blocked_topics: [],
    cache_threshold: 0.96, cache_ttl: 900, shadow_model: null, ab_model: null, ab_percent: 0,
    ...previous, ...input
  };
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 100) throw invalid('Team name is required (100 characters maximum).');
  if (!isPolicy(value.policy)) throw invalid('Policy must be cheapest, fastest, or best_quality.');
  if (!value.routes || typeof value.routes !== 'object' || Array.isArray(value.routes) ||
    Object.entries(value.routes).some(([key, policy]) => !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(key) || !isPolicy(policy))) throw invalid('Routes must map route names to valid policies.');
  if (!integer(value.rpm, 1, 10000)) throw invalid('RPM must be an integer from 1 to 10000.');
  if (value.budget_tokens !== null && !integer(value.budget_tokens, 0, 1e12)) throw invalid('Invalid token budget.');
  if (value.budget_inr !== null && !finite(value.budget_inr, 0, 1e8)) throw invalid('Invalid INR budget.');
  if (!Array.isArray(value.blocked_topics) || value.blocked_topics.length > 50 ||
    value.blocked_topics.some(topic => typeof topic !== 'string' || !topic.trim() || topic.length > 100)) throw invalid('Blocked topics must be a list of up to 50 nonempty phrases.');
  if (!finite(value.cache_threshold, 0.8, 1) || !integer(value.cache_ttl, 0, 86400)) throw invalid('Cache threshold must be 0.8–1 and TTL 0–86400 seconds.');
  if (!integer(value.ab_percent, 0, 50)) throw invalid('Canary percentage must be 0–50.');
  for (const key of ['shadow_model', 'ab_model']) {
    if (value[key] !== null && (typeof value[key] !== 'string' || !/^[\w./-]{1,100}$/.test(value[key]))) throw invalid('Invalid candidate model ID.');
  }
  value.name = value.name.trim();
  return value;
}

async function writeTeam(id, value, create) {
  const fields = [value.name, value.policy, JSON.stringify(value.routes), value.rpm, value.budget_tokens,
    value.budget_inr === null ? null : spendMicros(value.budget_inr), JSON.stringify(value.blocked_topics),
    value.cache_threshold, value.cache_ttl, value.shadow_model, value.ab_model, value.ab_percent];
  if (create) {
    await run(`INSERT INTO teams (name,policy,routes,rpm,budget_tokens,budget_micros,blocked_topics,
      cache_threshold,cache_ttl,shadow_model,ab_model,ab_percent,id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, ...fields, id, Date.now());
  } else {
    await run(`UPDATE teams SET name=?,policy=?,routes=?,rpm=?,budget_tokens=?,budget_micros=?,blocked_topics=?,
      cache_threshold=?,cache_ttl=?,shadow_model=?,ab_model=?,ab_percent=? WHERE id=?`, ...fields, id);
  }
}

export function decodeTeam(row) {
  if (!row) return null;
  const { budget_micros, micros, ...fields } = row;
  return {
    ...fields, budget_inr: budget_micros === null ? null : budget_micros / 1e6,
    spent_inr: micros / 1e6, routes: JSON.parse(row.routes), blocked_topics: JSON.parse(row.blocked_topics)
  };
}

export const getTeam = async id => decodeTeam(await get('SELECT * FROM teams WHERE id=?', id));

export async function issueKey(teamId) {
  if (!await getTeam(teamId)) throw missing('Team does not exist.');
  const apiKey = `tmt_${randomBytes(30).toString('base64url')}`;
  const id = randomUUID();
  await run('INSERT INTO keys(id,team_id,digest,prefix,created_at) VALUES (?,?,?,?,?)',
    id, teamId, hash(apiKey), apiKey.slice(0, 12), Date.now());
  return { id, api_key: apiKey };
}

export function createTeam(input) {
  const value = teamSettings(input);
  return transaction(async () => {
    const id = randomUUID();
    await writeTeam(id, value, true);
    return { team: await getTeam(id), ...await issueKey(id) };
  });
}

export function updateTeam(id, input) {
  return transaction(async () => {
    const previous = await getTeam(id);
    if (!previous) throw missing('Team does not exist.');
    await writeTeam(id, teamSettings(input, previous), false);
    return getTeam(id);
  });
}

export async function readTeams() {
  const teams = await all('SELECT * FROM teams ORDER BY created_at DESC');
  const keys = await all('SELECT id,team_id,prefix,created_at,revoked_at FROM keys ORDER BY created_at DESC');
  const byTeam = Map.groupBy(keys, key => key.team_id);
  return teams.map(row => ({
    ...decodeTeam(row),
    keys: (byTeam.get(row.id) || []).map(({ team_id, ...key }) => key)
  }));
}

export async function authenticate(token) {
  if (!token.startsWith('tmt_') || token.length > 100) throw new ApiError(401, 'invalid_api_key', 'A valid team API key is required.');
  const key = await get('SELECT id,team_id FROM keys WHERE digest=? AND revoked_at IS NULL', hash(token));
  if (!key) throw new ApiError(401, 'invalid_api_key', 'A valid team API key is required.');
  return key;
}

export async function chargeRpm(keyId, rpm) {
  const minute = Math.floor(Date.now() / 60000);
  const result = await run(`UPDATE keys SET hits=CASE WHEN minute=? THEN hits+1 ELSE 1 END,minute=?
    WHERE id=? AND revoked_at IS NULL AND (minute<>? OR hits<?)`, minute, minute, keyId, minute, rpm);
  if (!result.changes) throw new ApiError(429, 'rate_limit_exceeded', 'Per-key requests per minute exceeded.', 60 - Math.floor(Date.now() / 1000) % 60);
}

export function reserve(teamId, id, tokens, micros, ttl) {
  return transaction(async () => {
    const team = await get('SELECT tokens,micros,budget_tokens,budget_micros FROM teams WHERE id=?', teamId);
    const held = await get(`SELECT COALESCE(SUM(tokens),0) AS tokens,COALESCE(SUM(micros),0) AS micros
      FROM reservations WHERE team_id=? AND expires_at>?`, teamId, Date.now());
    if (team.budget_tokens !== null && team.tokens + held.tokens + tokens > team.budget_tokens) {
      throw new ApiError(429, 'token_budget_exceeded', 'Team token budget is exhausted or too low for this request.');
    }
    if (team.budget_micros !== null && team.micros + held.micros + micros > team.budget_micros) {
      throw new ApiError(429, 'spend_budget_exceeded', 'Team INR budget is exhausted or too low for this request.');
    }
    if (deploymentBudget !== null) {
      const usage = await get(`SELECT (SELECT COALESCE(SUM(micros),0) FROM teams) +
        (SELECT COALESCE(SUM(micros),0) FROM reservations WHERE expires_at>?) AS micros`, Date.now());
      if (usage.micros + micros > deploymentBudget) {
        throw new ApiError(429, 'deployment_budget_exceeded', 'This deployment has reached its platform spend limit.');
      }
    }
    await run('INSERT INTO reservations VALUES (?,?,?,?,?)', id, teamId, tokens, micros, Date.now() + ttl);
  });
}

export function settle(id, teamId, tokens, micros) {
  return transaction(async () => {
    if ((await run('DELETE FROM reservations WHERE id=?', id)).changes && (tokens || micros)) {
      await run('UPDATE teams SET tokens=tokens+?,micros=micros+? WHERE id=?', tokens, micros, teamId);
    }
  });
}

export async function provisionSystemTeam(name, policy) {
  const known = await get('SELECT team_id FROM system_teams WHERE name=?', name);
  if (known) return known.team_id;
  return transaction(async () => {
    const existing = await get('SELECT team_id FROM system_teams WHERE name=?', name);
    if (existing) return existing.team_id;
    const team = await get('SELECT id FROM teams WHERE name=? ORDER BY created_at LIMIT 1', name);
    const id = team?.id || randomUUID();
    if (!team) await writeTeam(id, teamSettings({ name, policy, rpm: 300, budget_tokens: 1000000, budget_inr: 500 }), true);
    await run('INSERT INTO system_teams VALUES (?,?)', name, id);
    return id;
  });
}

export async function limitProvisioning() {
  const minute = Math.floor(Date.now() / 60000);
  const result = await run(`INSERT INTO provision_limits VALUES (?,1)
    ON CONFLICT(minute) DO UPDATE SET creations=creations+1 WHERE creations<100`, minute);
  if (!result.changes) throw new ApiError(429, 'eval_rate_limit', 'Too many evaluation teams.', 60);
}
