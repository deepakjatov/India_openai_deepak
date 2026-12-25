import { functionMode, workerUrl, internalToken } from './config.mjs';
import { run, transaction, all, get } from './store.mjs';
import { background } from './background.mjs';

const pending = [];
let sending = false;
let lost = 0;
let schedule;

export function traceCounts() {
  return { pending: pending.length, dropped: lost };
}

export function publishTrace(trace) {
  if (functionMode) {
    background(async () => {
      await enqueueTraces([trace]);
      await consumeTraces();
    }, 'Trace worker unavailable');
    return;
  }
  if (pending.length >= 2048) {
    lost++;
    return;
  }
  pending.push(trace);
  if (!sending && !schedule) schedule = setTimeout(flush, 20);
}

async function flush() {
  schedule = undefined;
  if (!pending.length || sending) return;
  sending = true;
  let next = 20;
  const batch = pending.slice(0, 48);
  try {
    const response = await fetch(`${workerUrl}/internal/traces`, {
      method: 'POST', signal: AbortSignal.timeout(2000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${internalToken}` },
      body: JSON.stringify({ traces: batch })
    });
    if (!response.ok) throw new Error('Trace queue unavailable');
    await response.text();
    pending.splice(0, batch.length);
  } catch {
    next = 500;
  } finally {
    sending = false;
    if (pending.length) schedule = setTimeout(flush, next);
  }
}

export function enqueueTraces(traces) {
  return transaction(async () => {
    for (const trace of traces) await run('INSERT OR IGNORE INTO trace_queue VALUES (?,?)', trace.id, JSON.stringify(trace));
  });
}

export function consumeTraces() {
  return transaction(async () => {
    const batch = await all('SELECT * FROM trace_queue LIMIT 200');
    for (const row of batch) {
      const trace = JSON.parse(row.data);
      await run('INSERT OR IGNORE INTO traces VALUES (?,?,?,?,?)',
        row.id, trace.ts, trace.team_id || null, trace.status, row.data);
      await run('DELETE FROM trace_queue WHERE id=?', row.id);
    }
  });
}

const percentile = (values, p) => values.length ? values[Math.ceil(p * values.length) - 1] : null;
const round = value => Math.round(value * 10) / 10;

export function summarize(traces) {
  const latency = traces.map(trace => trace.latency_ms).sort((a, b) => a - b);
  const eligible = traces.filter(trace => ['hit', 'miss'].includes(trace.cache));
  const count = traces.length;
  const cacheHits = eligible.filter(trace => trace.cache === 'hit').length;
  return {
    count, p50_ms: percentile(latency, 0.5), p95_ms: percentile(latency, 0.95),
    errors: traces.filter(trace => trace.status >= 400).length,
    error_rate: count ? traces.filter(trace => trace.status >= 400).length / count : 0,
    spend_inr: traces.reduce((sum, trace) => sum + trace.cost_micros, 0) / 1e6,
    tokens: traces.reduce((sum, trace) => sum + trace.tokens, 0),
    cache_hits: cacheHits, cache_rate: eligible.length ? cacheHits / eligible.length : 0,
    fallbacks: traces.filter(trace => trace.fallback).length
  };
}

export async function dashboard(hours, teamId) {
  const now = Date.now();
  const since = now - hours * 3600000;
  const rows = await (teamId ? all('SELECT data FROM traces WHERE ts>=? AND team_id=? ORDER BY ts DESC', since, teamId) :
    all('SELECT data FROM traces WHERE ts>=? ORDER BY ts DESC', since));
  const traces = rows.map(row => JSON.parse(row.data));
  const teams = await all('SELECT id,name FROM teams');
  const names = new Map(teams.map(team => [team.id, team.name]));
  const grouped = Map.groupBy(traces.filter(trace => trace.team_id), trace => trace.team_id);
  const byTeam = Array.from(grouped, ([id, teamTraces]) => ({ id, name: names.get(id), ...summarize(teamTraces) }))
    .sort((a, b) => b.spend_inr - a.spend_inr);
  const series = Array.from({ length: 24 }, (_, index) => ({
    ts: since + (now - since) * index / 24, requests: 0, errors: 0
  }));
  for (const trace of traces) {
    const bucket = series[Math.max(0, Math.min(23, Math.floor(24 * (trace.ts - since) / (now - since))))];
    bucket.requests++;
    if (trace.status >= 400) bucket.errors++;
  }
  const variants = Array.from(Map.groupBy(traces.filter(trace => trace.variant), trace => trace.variant),
    ([name, variant]) => ({ name, ...summarize(variant) }));
  const shadows = traces.filter(trace => trace.shadow_of);
  const shadowReport = Array.from(Map.groupBy(shadows, trace => trace.model || 'unavailable'),
    ([model, items]) => {
      const paired = items.filter(trace => trace.shadow_agreement !== null && trace.shadow_agreement !== undefined);
      return { model, ...summarize(items), paired: paired.length,
        agreement: paired.length ? paired.filter(trace => trace.shadow_agreement).length / paired.length : null,
        primary_latency_ms: paired.length ? round(paired.reduce((sum, trace) => sum + trace.primary_latency_ms, 0) / paired.length) : null };
    });
  return {
    ...summarize(traces), by_team: byTeam, series, variants, shadows: shadowReport,
    recent: traces.slice(0, 100).map(trace => ({ ...trace, team_name: names.get(trace.team_id) || 'Unassigned' }))
  };
}

export async function getTrace(id) {
  const row = await get('SELECT data FROM traces WHERE id=?', id);
  return row ? JSON.parse(row.data) : null;
}
