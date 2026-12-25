import { randomUUID } from 'node:crypto';
import { all, get, run, transaction } from './store.mjs';
import { invalid, missing } from './http.mjs';
import { scrub } from './guardrails.mjs';
import { resolvePrompt } from './prompts.mjs';
import { gatewayChat } from './client.mjs';
import { price, providers, usageOf } from './providers.mjs';

export async function createDataset(body) {
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 100 ||
    !Array.isArray(body.cases) || body.cases.length < 1 || body.cases.length > 30) throw invalid('Dataset requires a name and 1–30 test cases.');
  for (const item of body.cases) {
    if (!item || typeof item.input !== 'string' || !item.input.trim() || item.input.length > 4000 ||
      typeof item.expected !== 'string' || !item.expected.trim() || item.expected.length > 4000 ||
      (item.variables !== undefined && (!item.variables || typeof item.variables !== 'object' || Array.isArray(item.variables)))) {
      throw invalid('Each test case requires input, expected and optional variables.');
    }
  }
  const id = randomUUID();
  await run('INSERT INTO datasets VALUES (?,?,?,?)', id, scrub(body.name), JSON.stringify(scrub(body.cases)), Date.now());
  return { id };
}

export const listDatasets = async () => (await all('SELECT id,name,cases,created_at FROM datasets ORDER BY created_at DESC'))
  .map(({ cases, ...row }) => ({ ...row, case_count: JSON.parse(cases).length }));

export async function enqueueEval(spec, teamId) {
  const { dataset_id, slug, versions, models } = spec;
  if (typeof dataset_id !== 'string' || typeof slug !== 'string' || !Array.isArray(versions) || versions.length !== 2 ||
    versions[0] === versions[1] || !versions.every(Number.isInteger) ||
    !Array.isArray(models) || models.length !== 2 || models[0] === models[1] ||
    !models.every(model => providers.some(provider => provider.model === model))) {
    throw invalid('Select a dataset, two distinct prompt versions and two distinct configured models.');
  }
  const dataset = await get('SELECT cases FROM datasets WHERE id=?', dataset_id);
  if (!dataset) throw missing('Dataset not found.');
  for (const version of versions) {
    for (const item of JSON.parse(dataset.cases)) await resolvePrompt({ slug, version, variables: item.variables });
  }
  const id = randomUUID();
  await run('INSERT INTO eval_runs VALUES (?,?,?,?,?,?)', id, 'queued',
    JSON.stringify({ dataset_id, slug, versions, models, team_id: teamId }), null, Date.now(), Date.now());
  return { id, status: 'queued' };
}

export async function listEvals() {
  return (await all('SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT 40')).map(row => ({
    ...row, spec: JSON.parse(row.spec), result: row.result ? JSON.parse(row.result) : null
  }));
}

const normalize = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : '';

function aggregate(records, spec, count) {
  const cells = spec.versions.flatMap(version => spec.models.map(model => {
    const items = records.filter(record => record.version === version && record.model === model);
    const correct = items.filter(record => record.correct).length;
    return {
      version, model, cases: items.length, case_total: count, correct, accuracy: items.length ? correct / items.length : null,
      errors: items.filter(record => record.error).length,
      average_ms: items.length ? Math.round(items.reduce((sum, record) => sum + record.ms, 0) / items.length) : null,
      cost_inr: items.reduce((sum, record) => sum + record.micros, 0) / 1e6
    };
  }));
  return { cells, records, completed: records.length, total: count * cells.length };
}

export async function runNextEval(deadline = Infinity) {
  const job = await transaction(async () => {
    const row = await get(`SELECT * FROM eval_runs WHERE status='queued' OR (status='running' AND updated_at<?)
      ORDER BY created_at LIMIT 1`, Date.now() - 180000);
    if (row) await run("UPDATE eval_runs SET status='running',updated_at=? WHERE id=?", Date.now(), row.id);
    return row;
  });
  if (!job) return;
  try {
    const spec = JSON.parse(job.spec);
    const cases = JSON.parse((await get('SELECT cases FROM datasets WHERE id=?', spec.dataset_id)).cases);
    const records = job.result ? JSON.parse(job.result).records : [];
    const completed = new Set(records.map(record => `${record.version}/${record.model}/${record.index}`));
    const tasks = spec.versions.flatMap(version => spec.models.flatMap(model =>
      cases.map((item, index) => ({ version, model, item, index }))))
      .filter(task => !completed.has(`${task.version}/${task.model}/${task.index}`));
    let checkpoint = Promise.resolve();
    await Promise.all(Array.from({ length: Math.min(4, tasks.length) }, async () => {
      while (tasks.length && Date.now() < deadline) {
        const { version, model, item, index } = tasks.shift();
        const start = performance.now();
        const record = { version, model, index, correct: false, micros: 0 };
        try {
          const { result, trace_id } = await gatewayChat(spec.team_id, 'prompt-eval', {
            model, messages: [{ role: 'user', content: item.input }], temperature: 0,
            max_completion_tokens: 192, tomato: { prompt: { slug: spec.slug, version, variables: item.variables } }
          }, true);
          record.correct = normalize(result.choices[0]?.message?.content) === normalize(item.expected);
          record.trace_id = trace_id;
          const usage = usageOf(result);
          if (usage) record.micros = price(providers.find(provider => provider.model === model), usage);
        } catch (error) {
          record.error = error instanceof Error ? (error.code || 'evaluation_error') : 'evaluation_error';
        }
        record.ms = Math.round(performance.now() - start);
        records.push(record);
        const result = JSON.stringify(aggregate(records, spec, cases.length));
        checkpoint = checkpoint.then(() => run('UPDATE eval_runs SET result=?,updated_at=? WHERE id=?', result, Date.now(), job.id));
        await checkpoint;
      }
    }));
    await run('UPDATE eval_runs SET status=?,result=?,updated_at=? WHERE id=?', tasks.length ? 'queued' : 'completed',
      JSON.stringify(aggregate(records, spec, cases.length)), Date.now(), job.id);
  } catch {
    await run("UPDATE eval_runs SET status='failed',updated_at=? WHERE id=?", Date.now(), job.id);
  }
}
