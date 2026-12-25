const main = document.querySelector('main');
const modal = document.querySelector('#modal');
const modalContent = document.querySelector('#modal-content');
const toast = document.querySelector('#toast');
const pages = {
  overview: 'Overview', traces: 'Request traces', teams: 'Teams & keys', prompts: 'Prompt registry',
  evals: 'Evaluations', agent: 'Refund agent', api: 'API reference'
};
const paths = {
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  activity: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m18 0v-2a4 4 0 0 0-3-4"/><circle cx="9.5" cy="7" r="4"/><path d="M16 3a4 4 0 0 1 0 8"/>',
  file: '<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6"/>',
  beaker: '<path d="M9 3h6m-5 0v7l-5 8a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-8V3M8 15h8"/>',
  chat: '<path d="M20 11a8 8 0 0 1-8 8H5l1-4a8 8 0 1 1 14-4zM9 11h.1m3 0h.1m3 0h.1"/>',
  code: '<path d="m8 6-6 6 6 6m8-12 6 6-6 6m-2-15-4 18"/>',
  refresh: '<path d="M20 7v5h-5m-11 5v-5h5m-4-2a7 7 0 0 1 12-4l3 6M4 12l3 6a7 7 0 0 0 12-4"/>',
  arrow: '<path d="M3 12h17m-6-6 6 6-6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  rupee: '<path d="M6 4h12M6 8h12M6 4h4a4 4 0 1 1 0 8H6l9 8"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  play: '<path d="m7 5 13 7-13 7z"/>'
};
const icon = name => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ''}</svg>`;
document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon); });

const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const num = value => new Intl.NumberFormat('en-IN').format(value ?? 0);
const money = value => `₹${(value ?? 0).toFixed(value > 1 ? 2 : 4)}`;
const time = ts => new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(ts);
const ms = value => value === null || value === undefined ? '—' : `${Math.round(value)} ms`;
const percent = value => value == null ? '—' : `${(value * 100).toFixed(value === 0 || value === 1 ? 0 : 1)}%`;
const badge = (text, tone = '', dot = false) => `<span class="badge ${tone}">${dot ? '<i></i>' : ''}${esc(text)}</span>`;
const button = (action, label, className = '', symbol = '', data = '') =>
  `<button type="button" class="button ${className}" data-action="${action}" ${data}>${symbol ? icon(symbol) : ''}${esc(label)}</button>`;
const empty = text => `<div class="empty">${esc(text)}</div>`;
const headings = (title, text, controls = '') =>
  `<div class="page-heading"><div><h1>${esc(title)}</h1><p class="subtext">${esc(text)}</p></div><div class="actions">${controls}</div></div>`;
const options = (values, chosen) => values.map(([value, label]) =>
  `<option value="${esc(value)}"${String(value) === String(chosen) ? ' selected' : ''}>${esc(label)}</option>`).join('');
const table = (headers, rows, message = 'No activity in this time range.') => rows.length ?
  `<div class="table-scroll"><table><thead><tr>${headers.map(h => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead>
  <tbody>${rows.map(row => `<tr>${row.map(value => `<td>${value}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : empty(message);
const traceButton = id => `<button class="trace-link" data-action="trace" data-id="${esc(id)}">${esc(id.slice(0, 8))}</button>`;

let state, teams = [], prompts = [], datasets = [], runs = [];
let hours = 24, teamFilter = '', loading = false, revision = 0, chartObserver, toastTimer;
let token = sessionStorage.getItem('tomato-admin') || '';
let agentAnswer;
let agentMessage = '';
const isDemo = () => state?.mode === 'demo';
const page = () => Object.hasOwn(pages, location.hash.slice(1)) ? location.hash.slice(1) : 'overview';

async function request(path, method = 'GET', body, headers = {}) {
  const response = await fetch(path, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error?.message || 'Request failed.'), { status: response.status });
  return data;
}

function notify(message) {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toastTimer = setTimeout(() => { toast.textContent = ''; }, 4300);
}

function openModal(title, contents) {
  modalContent.innerHTML = `<div class="modal-head"><h2 id="modal-title">${esc(title)}</h2>
    <button class="icon-button" data-action="close-modal" aria-label="Close">${icon('close')}</button></div>${contents}`;
  if (!modal.open) modal.showModal();
}

function filters(showTeam = false) {
  return `<div class="actions">${showTeam ? `<select class="select" id="team-filter" aria-label="Team">
    ${options([['', 'All teams'], ...teams.map(team => [team.id, team.name])], teamFilter)}</select>` : ''}
    <select class="select" id="period" aria-label="Time range">
    ${options([[1,'Last hour'],[6,'Last 6 hours'],[24,'Last 24 hours'],[168,'Last 7 days']], hours)}</select></div>`;
}

function tracesTable(data) {
  return table(['Request', 'Route', 'Provider', 'Status', 'Latency', 'Tokens', 'Spend', 'Time'], data.map(trace => [
    traceButton(trace.id), esc(trace.route), esc(trace.provider || (trace.cache === 'hit' ? 'Cache' : '—')),
    badge(trace.status >= 400 ? String(trace.status) : trace.fallback ? 'Fallback' : trace.cache === 'hit' ? 'Cache hit' : 'OK',
      trace.status >= 400 ? 'alert' : trace.fallback ? 'warm' : trace.cache === 'hit' ? 'cool' : 'good'),
    ms(trace.latency_ms), num(trace.tokens), money(trace.cost_micros / 1e6), time(trace.ts)
  ]));
}

function drawChart(series) {
  const canvas = document.querySelector('#traffic-chart');
  const draw = () => {
    const box = canvas.getBoundingClientRect();
    if (box.width < 10) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = box.width * dpr;
    canvas.height = box.height * dpr;
    const context = canvas.getContext('2d');
    context.scale(dpr, dpr);
    const left = 25, top = 12, bottom = box.height - 21, width = box.width - left - 8, height = bottom - top;
    const max = Math.max(4, Math.ceil(Math.max(...series.map(bucket => bucket.requests)) / 4) * 4);
    context.font = '9px Segoe UI';
    for (let row = 0; row <= 4; row++) {
      const y = top + row * height / 4;
      context.strokeStyle = '#e9eae4';
      context.beginPath(); context.moveTo(left, y); context.lineTo(box.width - 6, y); context.stroke();
      context.fillStyle = '#73756b';
      context.fillText(String(max * (4 - row) / 4), 2, y + 3);
    }
    const slot = width / series.length;
    series.forEach((bucket, index) => {
      const bar = bucket.requests / max * height;
      if (bar > 0) {
        context.fillStyle = '#f46a54';
        context.fillRect(left + index * slot + slot * .18, bottom - bar, Math.max(2, slot * .64), bar);
      }
      if ([0, 6, 12, 18, 23].includes(index)) {
        const label = new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(bucket.ts);
        context.fillStyle = '#73756b';
        context.fillText(label, Math.min(box.width - 29, left + index * slot), bottom + 15);
      }
    });
  };
  chartObserver = new ResizeObserver(draw);
  chartObserver.observe(canvas);
  draw();
}

function overview(data) {
  const stats = [
    ['Requests', num(data.count), `${num(data.fallbacks)} fallbacks · ${percent(data.error_rate)} errors`, 'activity'],
    ['P95 latency', ms(data.p95_ms), `P50 ${ms(data.p50_ms)}`, 'clock'],
    ['Total spend', money(data.spend_inr), `${num(data.tokens)} provider tokens`, 'rupee'],
    ['Cache hit rate', percent(data.cache_rate), `${num(data.cache_hits)} semantic cache hits`, 'layers']
  ];
  main.innerHTML = `<section class="hero"><div class="hero-art"><i class="orbit"></i><i class="orbit second"></i><i class="orbit third"></i>
    <i class="node one"></i><i class="node red two"></i><i class="node three"></i><i class="node red four"></i>
    <div class="hero-core"><img src="/tomato.svg" alt=""></div></div>
    <div class="hero-text"><span class="eyebrow">${isDemo() ? (state.hosted ? 'HOSTED SIMULATION' : 'LOCAL SIMULATION') : 'GATEWAY CONTROL PLANE'}</span>
    <h1>Gateway overview</h1><p>Monitor model traffic, provider health, and team spend from one place.</p>
    <a class="button accent" href="#agent">Try the refund agent ${icon('arrow')}</a></div></section>
    <div class="section-heading"><h2>Platform activity</h2><div class="actions">${isDemo() && !state.hosted ?
      button('demo-traffic', 'Generate traffic', '', 'play') : ''}${filters()}</div></div>
    <div class="metric-grid">${stats.map(([label, value, detail, symbol]) => `<article class="card metric">
      <div class="metric-label">${label}<span class="metric-icon">${icon(symbol)}</span></div>
      <strong>${value}</strong><small>${detail}</small></article>`).join('')}</div>
    <div class="overview-grid"><section class="card"><div class="card-heading">
      <div><h2>Request volume</h2><p class="subtext">Gateway requests over time</p></div><span class="legend"><i></i>Requests</span></div>
      <div class="chart-wrap"><canvas id="traffic-chart" role="img" aria-label="Request volume in this time range · ${num(data.count)} requests"></canvas></div></section>
      <section class="card"><div class="card-heading"><div><h2>Provider health</h2><p class="subtext">Routing and circuit status</p></div></div>
      <div class="provider-list">${state.providers.map(provider => `<div class="provider">
        <span class="provider-mark ${esc(provider.name)}" aria-hidden="true">${provider.name === 'openai' ? '◎' : '✦'}</span>
        <div><h3>${provider.name === 'openai' ? 'OpenAI' : 'Gemini'}</h3><span class="model">${esc(provider.model)}</span></div>
        ${badge(provider.circuit === 'closed' ? 'Ready' : provider.circuit, provider.circuit === 'closed' ? 'good' : 'alert', true)}</div>`).join('') ||
        '<p class="empty compact">Configure provider credentials to start routing.</p>'}</div></section></div>
    <div class="section-heading"><h2>Recent requests</h2><a class="button link" href="#traces">View traces ${icon('arrow')}</a></div>
    <section class="card table-card">${tracesTable(data.recent.slice(0, 8))}</section>
    ${state.admin ? `<div class="section-heading"><h2>Spend by team</h2></div>
    <section class="card table-card">${table(['Team', 'Requests', 'Tokens', 'P95 latency', 'Spend'],
      data.by_team.map(team => [esc(team.name), num(team.count), num(team.tokens), ms(team.p95_ms), money(team.spend_inr)]))}</section>` : ''}`;
  drawChart(data.series);
}

function tracePage(data) {
  const reports = data.variants.length || data.shadows.length ? `<section class="stack">
    <div class="section-heading"><h2>Routing comparisons</h2></div>
    <div class="card table-card">${table(['Variant', 'Requests', 'P95', 'Errors', 'Spend'],
      data.variants.map(row => [esc(row.name), num(row.count), ms(row.p95_ms), percent(row.error_rate), money(row.spend_inr)]), 'No canary traffic.')}</div>
    <div class="card table-card">${table(['Shadow model', 'Paired requests', 'Exact agreement', 'Shadow P95', 'Primary mean', 'Spend'],
      data.shadows.map(row => [esc(row.model), num(row.paired), percent(row.agreement), ms(row.p95_ms), ms(row.primary_latency_ms), money(row.spend_inr)]), 'No shadow traffic.')}</div>
    </section>` : '';
  main.innerHTML = `${headings('Request traces', 'Inspect routing decisions, retries, cache results, and provider usage.', filters(state.admin))}
    <section class="card table-card">${tracesTable(data.recent)}</section>${reports}`;
}

const teamButtons = team => `data-id="${esc(team.id)}"`;
function teamPage() {
  main.innerHTML = `${headings('Teams & keys', 'Manage credentials, route policies, rate limits, and budgets.',
    button('new-team', 'New team', 'primary', 'plus'))}<div class="team-grid">
    ${teams.map(team => `<article class="card padded"><div class="row"><h2>${esc(team.name)}</h2>
    ${button('edit-team', 'Edit', 'small', '', teamButtons(team))}</div>
    <div class="chips">${badge(team.policy.replace('_', ' '), 'cool')}${badge(`${team.rpm} RPM`)}
    ${team.routes && Object.keys(team.routes).length ? badge(`${Object.keys(team.routes).length} route overrides`) : ''}</div>
    <p class="subtext">${money(team.spent_inr)} spent${team.budget_inr === null ? '' : ` of ${money(team.budget_inr)}`}
    · ${num(team.tokens)} tokens${team.budget_tokens === null ? '' : ` of ${num(team.budget_tokens)}`}</p>
    <div class="team-keys"><div class="row"><h3>API keys</h3>
      ${button('issue-key', 'Issue key', 'small', 'plus', teamButtons(team))}</div>
      ${team.keys.filter(key => !key.revoked_at).map(key => `<div class="row">
        <code>${esc(key.prefix)}…</code>${button('revoke-key', 'Revoke', 'small link', '', `data-id="${esc(key.id)}"`)}</div>`).join('') ||
        '<p class="subtext">No active keys.</p>'}</div></article>`).join('')}</div>`;
}

function teamForm(team = {}) {
  const policies = [['cheapest','Cheapest'], ['fastest','Fastest'], ['best_quality','Best quality']];
  const models = [['', 'Disabled'], ...state.providers.map(provider => [provider.model, provider.model])];
  openModal(team.id ? 'Edit team' : 'Create a team', `<form data-form="team" data-id="${esc(team.id)}" class="form two">
    <label>Name<input name="name" required maxlength="100" value="${esc(team.name)}"></label>
    <label>Default route policy<select name="policy">${options(policies, team.policy)}</select></label>
    <label>Requests per minute per key<input name="rpm" type="number" min="1" max="10000" value="${team.rpm ?? 60}" required></label>
    <label>INR budget<input name="budget_inr" type="number" min="0" step="0.000001" value="${esc(team.budget_inr)}" placeholder="Unlimited"></label>
    <label>Token budget<input name="budget_tokens" type="number" min="0" value="${esc(team.budget_tokens)}" placeholder="Unlimited"></label>
    <label>Cache TTL in seconds<input name="cache_ttl" type="number" min="0" max="86400" value="${team.cache_ttl ?? 900}" required></label>
    <label>Cache similarity threshold<input name="cache_threshold" type="number" min=".8" max="1" step=".01" value="${team.cache_threshold ?? .96}" required></label>
    <label>Blocked topic phrases<input name="blocked_topics" value="${esc(team.blocked_topics?.join(', '))}" placeholder="Comma separated"></label>
    <label>Shadow model<select name="shadow_model">${options(models, team.shadow_model || '')}</select></label>
    <label>Canary model<select name="ab_model">${options(models, team.ab_model || '')}</select></label>
    <label>Canary traffic percentage<input name="ab_percent" type="number" min="0" max="50" value="${team.ab_percent ?? 0}" required></label>
    <label class="span">Route overrides<textarea name="routes" class="mono" spellcheck="false" placeholder='{"refund-agent":"fastest"}'>${esc(JSON.stringify(team.routes ?? {}, null, 2))}</textarea></label>
    <div class="actions form-actions span"><button class="button primary">${team.id ? 'Save team' : 'Create team and key'}</button></div><div class="error-box span" role="alert"></div>
    </form>`);
}

function promptPage() {
  const groups = Map.groupBy(prompts, prompt => prompt.slug);
  main.innerHTML = `${headings('Prompt registry', 'Manage versioned templates and promote changes without a deploy.',
    button('new-prompt', 'New version', 'primary', 'plus'))}<div class="stack">
    ${[...groups].map(([slug, versions]) => `<section class="card padded"><h2>${esc(slug)}</h2>
      ${versions.map(prompt => `<div class="prompt-row"><div><span class="mono">v${prompt.version}</span>
        ${prompt.active === prompt.version ? badge('Live', 'good') : badge('Available')}
        <p class="snippet">${esc(prompt.template)}</p></div><div class="actions">
        ${button('edit-prompt', 'New from version', 'small', '', `data-slug="${esc(slug)}" data-version="${prompt.version}"`)}
        ${prompt.active === prompt.version ? '' : button('promote', 'Promote', 'small', '', `data-slug="${esc(slug)}" data-version="${prompt.version}"`)}
        </div></div>`).join('')}</section>`).join('') || empty('No prompt versions.')}</div>`;
}

function promptForm(prompt = {}) {
  openModal('Create a prompt version', `<form data-form="prompt" class="form">
    <label>Prompt slug<input name="slug" value="${esc(prompt.slug)}" pattern="[a-z][a-z0-9\\-]{0,63}" required></label>
    <label>Template<textarea name="template" required maxlength="12000" placeholder="Use {{variable}} for prompt variables.">${esc(prompt.template)}</textarea></label>
    <div class="actions form-actions"><button class="button primary">Save version</button></div><div class="error-box" role="alert"></div>
    </form>`);
}

function evalPage() {
  main.innerHTML = `${headings('Evaluations', 'Compare two versions on two models using the same dataset.',
    button('new-dataset', 'New dataset') + button('new-eval', 'Run comparison', 'primary', 'play'))}
    <div class="stack">${runs.map(run => `<article class="card padded">
      <div class="row"><div><h2>${esc(run.spec.slug)}</h2><p class="subtext">${esc(datasets.find(dataset => dataset.id === run.spec.dataset_id)?.name || 'Dataset')} · ${time(run.created_at)}</p></div>
      ${badge(run.status, run.status === 'completed' ? 'good' : run.status === 'failed' ? 'alert' : 'warm', true)}</div>
      <div class="chips">${run.result ? badge(`${run.result.completed}/${run.result.total} cases`) : ''}</div>
      ${table(['Prompt', 'Model', 'Accuracy', 'Mean latency', 'Cost', 'Errors'], (run.result?.cells ?? []).map(cell =>
        [`v${cell.version}`, esc(cell.model), percent(cell.accuracy), ms(cell.average_ms), money(cell.cost_inr), num(cell.errors)]), 'Waiting for the eval worker.')}
      </article>`).join('') || `<div class="card">${empty('No eval runs yet. Start a comparison with the included refund triage dataset.')}</div>`}
      <article class="card padded"><h2 class="title-space">Datasets</h2>${table(['Name', 'Cases'],
      datasets.map(dataset => [esc(dataset.name), num(dataset.case_count)]), 'No datasets.')}</article></div>`;
}

function evalForm() {
  const slugs = [...new Set(prompts.map(prompt => prompt.slug))];
  const chosen = slugs.includes('refund-triage') ? 'refund-triage' : slugs[0];
  const models = state.providers.map(provider => [provider.model, provider.model]);
  const versions = prompts.filter(prompt => prompt.slug === chosen).map(prompt => [prompt.version, `v${prompt.version}`]);
  openModal('Run an evaluation', `<form data-form="eval" class="form two">
    <label>Prompt<select name="slug" id="eval-slug" required>${options(slugs.map(slug => [slug,slug]), chosen)}</select></label>
    <label>Dataset<select name="dataset_id" required>${options(datasets.map(dataset => [dataset.id,dataset.name]))}</select></label>
    <label>Baseline version<select name="version_a" required>${options(versions, versions.at(-1)?.[0])}</select></label>
    <label>Candidate version<select name="version_b" required>${options(versions, versions[0]?.[0])}</select></label>
    <label>First model<select name="model_a" required>${options(models, models[0]?.[0])}</select></label>
    <label>Second model<select name="model_b" required>${options(models, models[1]?.[0])}</select></label>
    <div class="actions form-actions span"><button class="button primary">Queue comparison</button></div><div class="error-box span" role="alert"></div>
    </form>`);
}

function datasetForm() {
  openModal('Create an evaluation dataset', `<form data-form="dataset" class="form">
    <label>Dataset name<input name="name" required maxlength="100"></label>
    <label>Cases as JSON<textarea name="cases" class="mono" required placeholder='[{"input":"Outlet cancelled","expected":"ELIGIBLE","variables":{"market":"India"}}]'></textarea></label>
    <div class="actions form-actions"><button class="button primary">Save dataset</button></div><div class="error-box" role="alert"></div>
    </form>`);
}

function agentPage(orders) {
  main.innerHTML = `${headings('Refund agent', 'Check refund eligibility against Tomato’s mock order database.')}
    <div class="agent-grid"><section class="card padded"><h2 class="title-space">Customer request</h2>
    <form class="form" data-form="refund" method="post" autocomplete="off"><label>Message<textarea name="message" maxlength="2000" required
      placeholder="Is order TM-1042 eligible for a refund?">${esc(agentMessage)}</textarea></label>
      <label>Reply language<select name="language">${options([['English','English'],['Hindi','Hindi']])}</select></label>
      ${state.evaluator_keys ? `<details class="evaluator-keys"><summary>Use your provider keys</summary>
        <div class="form"><p class="subtext">Add one or both restricted project keys to use real models. Tomato forwards each key to its provider and clears the form on submit. Your provider account pays for usage.</p>
        <label>OpenAI API key<input name="openai_key" type="password" autocomplete="new-password" maxlength="512" spellcheck="false"></label>
        <label>Gemini API key<input name="gemini_key" type="password" autocomplete="new-password" maxlength="512" spellcheck="false"></label>
        <label>Preferred provider<select name="model">${options([['auto','Auto'],['openai','OpenAI'],['gemini','Gemini']])}</select></label>
        </div></details>` : ''}
      <div class="actions"><button class="button primary">Resolve request ${icon('arrow')}</button></div><div class="error-box" role="alert"></div>
      </form><div class="team-keys"><h3>Example orders</h3>${orders.map(order =>
        `<div class="row"><span class="subtext">${esc(order.item)} · ${esc(order.state)}</span>
        ${button('sample-order', order.id, 'small', '', `data-id="${esc(order.id)}"`)}</div>`).join('')}</div></section>
    <section class="card padded result"><h2 class="title-space">Resolution</h2><div id="agent-answer"></div></section></div>`;
  renderAnswer();
}

function renderAnswer() {
  const area = document.querySelector('#agent-answer');
  if (!area) return;
  if (!agentAnswer) {
    area.innerHTML = '<p class="subtext">Submit a request to see the reply, tool calls, and gateway traces.</p>';
    return;
  }
  area.innerHTML = `<p class="answer">${esc(agentAnswer.message)}</p><div class="chips">${badge(agentAnswer.model, 'cool')}
    ${agentAnswer.mode === 'evaluator-keys' ? badge('Evaluator credentials', 'good') : isDemo() ? badge('Simulated response') : ''}</div>
    <div class="team-keys"><h3>Tool calls</h3>
    ${agentAnswer.steps.length ? `<ul class="workflow">${agentAnswer.steps.map(step => `<li>
      <div class="row"><code>${esc(step.tool)}</code>${traceButton(step.trace_id)}</div><pre>${esc(JSON.stringify(step.result, null, 2))}</pre></li>`).join('')}</ul>` :
      '<p class="subtext">No order tool was called.</p>'}
    <h3>Gateway traces</h3><div class="actions">${agentAnswer.traces.map(traceButton).join('')}</div></div>`;
}

function apiPage() {
  const command = `curl ${location.origin}/v1/chat/completions \\\n  -H "Authorization: Bearer YOUR_TOMATO_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"auto","messages":[{"role":"user","content":"What is your refund policy?"}]}'`;
  main.innerHTML = `${headings('API reference', 'Send OpenAI-compatible chat requests through the Tomato gateway.',
    state.evaluator_keys ? button('evaluators-key', 'Create evaluator key', 'primary', 'plus') :
      '<a class="button primary" href="#teams">Manage API keys</a>')}<div class="stack">
    <section class="card padded stack"><h2>Chat completions</h2><pre class="code-dark">${esc(command)}</pre>
      <p class="subtext">Set <code>stream: true</code> for server-sent events and <code>stream_options.include_usage: true</code> for the provider usage frame.</p></section>
    ${state.evaluator_keys ? `<section class="card padded stack"><h2>Use evaluator credentials</h2>
      <p class="subtext">Use the Tomato key from <code>POST /api/eval/team</code> as your Bearer token. Send restricted provider keys with <code>X-Tomato-OpenAI-Key</code> and <code>X-Tomato-Gemini-Key</code>.</p>
      <p class="subtext">Supply both to test failover. The response header <code>X-Tomato-Mode</code> shows <code>evaluator-keys</code> for those requests.</p>
    </section>` : ''}
    <section class="card padded stack"><h2>Request controls</h2>
      ${table(['Control', 'Behavior'], [
        ['<code>model</code>', 'A configured model gets preference. Auto and unknown names follow the team’s route policy.'],
        ['<code>X-Tomato-Route</code>', 'Select a named team policy override.'],
        ['<code>X-Tomato-Cache: bypass</code>', 'Skip semantic cache lookup and insertion.'],
        ['<code>tomato.prompt</code>', 'Render a stored prompt with slug, optional version, and variables.'],
        ['<code>X-Tomato-Trace-Id</code>', 'Every gateway response carries a trace identifier.']
      ])}</section></div>`;
}

function login() {
  main.innerHTML = `<section class="card splash"><h1>Sign in</h1><p class="subtext title-space">Enter the admin token configured on the server.</p>
    <form class="form" data-form="login"><label>Admin token<input name="token" type="password" required autocomplete="current-password"></label>
    <div><button class="button primary">Open workspace</button></div><div class="error-box" role="alert"></div></form></section>`;
}

async function render({ quiet = false } = {}) {
  const current = page();
  const version = ++revision;
  loading = true;
  if (!quiet) main.innerHTML = '<div class="loading">Loading workspace…</div>';
  document.querySelector('#crumb').textContent = pages[current];
  for (const item of document.querySelectorAll('[data-page]')) {
    if (item.dataset.page === current) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  try {
    const nextState = await request('/api/admin/state');
    if (version !== revision) return;
    state = nextState;
    const connection = document.querySelector('#connection');
    connection.className = state.providers.length ? 'status good' : 'status';
    connection.innerHTML = `<i></i>${isDemo() ? (state.hosted ? 'Hosted demo' : 'Local demo') : state.providers.length ? 'Gateway online' : 'No providers configured'}`;
    document.querySelector('#workspace-mode').textContent = isDemo() ? 'Simulated providers' : 'Live environment';
    if (current === 'overview' || current === 'traces') {
      const [data, teamData] = await Promise.all([
        request(`/api/admin/dashboard?hours=${hours}${current === 'traces' && teamFilter ? `&team=${encodeURIComponent(teamFilter)}` : ''}`),
        current === 'traces' && state.admin ? request('/api/admin/teams') : Promise.resolve(null)
      ]);
      if (version !== revision) return;
      chartObserver?.disconnect();
      if (teamData) teams = teamData.teams;
      if (current === 'overview') overview(data);
      else tracePage(data);
    } else if (current === 'teams') {
      const data = await request('/api/admin/teams');
      if (version !== revision) return;
      teams = data.teams;
      teamPage();
    } else if (current === 'prompts' || current === 'evals') {
      const [promptData, evalData, datasetData] = await Promise.all([
        request('/api/admin/prompts'), current === 'evals' && request('/api/admin/evals'),
        current === 'evals' && request('/api/admin/datasets')
      ]);
      if (version !== revision) return;
      prompts = promptData.prompts;
      if (current === 'prompts') promptPage();
      else {
        runs = evalData.runs;
        datasets = datasetData.datasets;
        evalPage();
      }
    } else if (current === 'agent') {
      const { orders } = await request('/api/admin/orders');
      if (version === revision) agentPage(orders);
    } else apiPage();
  } catch (error) {
    if (version !== revision) return;
    if (error.status === 401) login();
    else if (quiet) notify(error.message);
    else main.innerHTML = `<section class="card padded"><h2>Workspace unavailable</h2><p class="subtext">${esc(error.message)}</p></section>`;
  } finally {
    if (version === revision) loading = false;
  }
}

function showKey(key) {
  openModal('New team API key', `<p class="subtext title-space">Copy this key now. The platform stores its hash.</p>
    <pre id="key-value">${esc(key)}</pre><div class="actions form-actions">${button('copy-key', 'Copy API key', 'primary')}</div>`);
}

document.addEventListener('click', async event => {
  const el = event.target.closest('[data-action]');
  if (!el) return;
  const { action, id, slug, version } = el.dataset;
  try {
    if (action === 'refresh') await render({ quiet: true });
    if (action === 'close-modal') modal.close();
    if (action === 'new-team') teamForm();
    if (action === 'edit-team') teamForm(teams.find(team => team.id === id));
    if (action === 'new-prompt') promptForm();
    if (action === 'edit-prompt') promptForm(prompts.find(prompt => prompt.slug === slug && prompt.version === Number(version)));
    if (action === 'new-eval') evalForm();
    if (action === 'new-dataset') datasetForm();
    if (action === 'evaluators-key') {
      el.disabled = true;
      showKey((await request('/api/eval/team', 'POST', {})).api_key);
    }
    if (action === 'copy-key') {
      await navigator.clipboard.writeText(document.querySelector('#key-value').textContent);
      notify('API key copied.');
    }
    if (action === 'trace') {
      const trace = await request(`/api/admin/traces/${id}`);
      openModal(`Trace ${id.slice(0, 8)}`, `<div class="chips">${badge(trace.route)}${badge(trace.model || 'No model')}
        ${badge(String(trace.status), trace.status < 400 ? 'good' : 'alert')}</div><pre>${esc(JSON.stringify(trace, null, 2))}</pre>`);
    }
    if (action === 'sample-order') {
      const input = document.querySelector('textarea[name="message"]');
      input.value = `I had an issue with order ${id}. Is it eligible for a refund?`;
      input.focus();
    }
    if (['issue-key', 'revoke-key', 'promote', 'demo-traffic'].includes(action)) {
      el.disabled = true;
      if (action === 'issue-key') showKey((await request(`/api/admin/teams/${id}/keys`, 'POST', {})).api_key);
      if (action === 'revoke-key' && window.confirm('Revoke this API key? Requests using it will fail immediately.')) {
        await request(`/api/admin/keys/${id}`, 'DELETE');
        notify('Key revoked.');
      }
      if (action === 'promote') {
        await request('/api/admin/prompts/promote', 'POST', { slug, version: Number(version) });
        notify(`Version ${version} is live.`);
      }
      if (action === 'demo-traffic') {
        await request('/api/admin/demo/traffic', 'POST', {});
        await new Promise(resolve => setTimeout(resolve, 325));
      }
      await render({ quiet: true });
    }
  } catch (error) { notify(error.message); }
  finally { el.disabled = false; }
});

document.addEventListener('submit', async event => {
  const form = event.target.closest('[data-form]');
  if (!form) return;
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(form));
  const errorBox = form.querySelector('.error-box');
  const submit = form.querySelector('button');
  submit.disabled = true;
  errorBox.textContent = '';
  try {
    const kind = form.dataset.form;
    if (kind === 'login') {
      token = fields.token;
      if (!(await request('/api/admin/state')).admin) throw new Error('Invalid admin token.');
      sessionStorage.setItem('tomato-admin', token);
      await render();
      return;
    }
    if (kind === 'refund') {
      const { message, language, model, openai_key, gemini_key } = fields;
      const credentials = {
        ...(openai_key?.trim() ? { 'x-tomato-openai-key': openai_key.trim() } : {}),
        ...(gemini_key?.trim() ? { 'x-tomato-gemini-key': gemini_key.trim() } : {})
      };
      for (const input of form.querySelectorAll('input[type="password"]')) input.value = '';
      agentMessage = message;
      document.querySelector('#agent-answer').innerHTML = '<p class="subtext" role="status">Checking the order and policy…</p>';
      try {
        agentAnswer = await request('/api/admin/refund', 'POST', { message, language, model }, credentials);
        renderAnswer();
      } catch (error) {
        renderAnswer();
        throw error;
      }
      return;
    }
    let newKey;
    if (kind === 'team') {
      const id = form.dataset.id;
      const body = { ...fields, rpm: Number(fields.rpm), cache_ttl: Number(fields.cache_ttl),
        cache_threshold: Number(fields.cache_threshold), ab_percent: Number(fields.ab_percent),
        budget_tokens: fields.budget_tokens === '' ? null : Number(fields.budget_tokens),
        budget_inr: fields.budget_inr === '' ? null : Number(fields.budget_inr),
        routes: JSON.parse(fields.routes), blocked_topics: fields.blocked_topics.split(',').map(value => value.trim()).filter(Boolean),
        shadow_model: fields.shadow_model || null, ab_model: fields.ab_model || null };
      const result = await request(id ? `/api/admin/teams/${id}` : '/api/admin/teams', id ? 'PATCH' : 'POST', body);
      newKey = result.api_key;
    }
    if (kind === 'prompt') await request('/api/admin/prompts', 'POST', fields);
    if (kind === 'dataset') await request('/api/admin/datasets', 'POST', { name: fields.name, cases: JSON.parse(fields.cases) });
    if (kind === 'eval') await request('/api/admin/evals', 'POST', {
      dataset_id: fields.dataset_id, slug: fields.slug, versions: [Number(fields.version_a), Number(fields.version_b)],
      models: [fields.model_a, fields.model_b]
    });
    if (newKey) showKey(newKey);
    else modal.close();
    await render({ quiet: true });
  } catch (error) { errorBox.textContent = error.message; }
  finally { submit.disabled = false; }
});

document.addEventListener('change', event => {
  const target = event.target;
  if (target.id === 'period') { hours = Number(target.value); render({ quiet: true }); }
  if (target.id === 'team-filter') { teamFilter = target.value; render({ quiet: true }); }
  if (target.id === 'eval-slug') {
    const versions = prompts.filter(prompt => prompt.slug === target.value).map(prompt => [prompt.version, `v${prompt.version}`]);
    target.form.elements.version_a.innerHTML = options(versions, versions.at(-1)?.[0]);
    target.form.elements.version_b.innerHTML = options(versions, versions[0]?.[0]);
  }
});
window.addEventListener('hashchange', () => {
  if (location.hash === '#main') return;
  chartObserver?.disconnect();
  window.scrollTo(0, 0);
  render();
});
setInterval(() => {
  const current = page();
  const busy = current === 'evals' && runs.some(run => ['queued', 'running'].includes(run.status));
  if (!loading && !modal.open && !document.hidden && busy) render({ quiet: true });
}, 1500);
render();
