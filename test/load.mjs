import assert from 'node:assert/strict';
import { chat, json, startHarness } from './harness.mjs';

const platform = await startHarness({ DEMO_PROVIDER_DELAY_MS: '35' });
try {
  const response = await json(platform.base, '/api/eval/team', { rpm: 500, budget_inr: 20 });
  assert.equal(response.status, 200);
  const { api_key } = await response.json();
  const streams = await Promise.all(Array.from({ length: 50 }, async () => {
    const start = performance.now();
    const stream = await chat(platform.base, api_key, 'Reply pong', { stream: true, max_tokens: 40 });
    assert.equal(stream.status, 200);
    const overhead = Number(stream.headers.get('x-tomato-gateway-ms'));
    const body = await stream.text();
    assert.match(body, /data: \[DONE\]/);
    return { overhead, round_trip: performance.now() - start };
  }));
  const percentile = (key, p) => streams.map(sample => sample[key]).sort((a,b) => a - b)[Math.ceil(p * streams.length) - 1];
  const result = {
    streams: streams.length, gateway_p50_ms: percentile('overhead', .5), gateway_p95_ms: percentile('overhead', .95),
    round_trip_p95_ms: Math.round(percentile('round_trip', .95)), provider: '35 ms deterministic simulator'
  };
  console.log(JSON.stringify(result, null, 2));
  assert.ok(result.gateway_p95_ms < 50, 'p95 gateway overhead must be under 50 ms');
} finally {
  await platform.stop();
}
