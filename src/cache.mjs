import { all, hash, run } from './store.mjs';
import { demo } from './config.mjs';

const stop = new Set('a an the how what whats is are can could would will you me tell please about do does i where find see get show our your of to for information details explain'.split(' '));
const aliases = {
  returns: 'refund', return: 'refund', refunds: 'refund', reimbursement: 'refund',
  guidelines: 'policy', rules: 'policy', policies: 'policy', shipping: 'delivery', ship: 'delivery',
  hours: 'hours', timings: 'hours', open: 'hours', opening: 'hours', business: 'business'
};
const unsafe = /\b(?:not|never|without|except|unless|before|after|under|over|either|versus|vs|different|yesterday|today|now|latest|current|price|cost|balance|account|order|status|pin|password|secret|since|but|only|no|my|mine|personal|weather|recent|live|time)\b/i;
const referenceIntents = new Set(['refund policy', 'delivery policy', 'business hours']);

function canonicalIntent(text, terms) {
  const intent = terms.join(' ');
  if (referenceIntents.has(intent)) return intent;
  const clean = text.replace(/\?$/, '').trim();
  const capital = clean.match(/^(?:what (?:city )?is |name )the capital of ([a-z]+(?: [a-z]+){0,3})$/) ||
    clean.match(/^what is ([a-z]+(?: [a-z]+){0,3})'s capital$/);
  if (capital) return `capital of ${capital[1]}`;
  const definition = clean.match(/^(?:define|what does) ([a-z]+(?: [a-z]+){0,3}?)(?: mean)?$/);
  if (definition) return `definition of ${definition[1]}`;
  return null;
}

export function cacheQuery(team, route, policy, target, body, counts, bypass) {
  if (!team.cache_ttl || bypass || body.stream || body.tools?.length ||
    (body.response_format && body.response_format.type !== 'text') ||
    body.temperature > 0 || Object.keys(counts).length ||
    Object.keys(body).some(key => !['messages', 'stream', 'tools', 'tool_choice', 'parallel_tool_calls',
      'temperature', 'response_format', 'max_completion_tokens', 'n'].includes(key))) return null;
  const user = body.messages.at(-1);
  if (user.role !== 'user' || typeof user.content !== 'string' ||
    body.messages.slice(0, -1).some(message => !['system', 'developer'].includes(message.role))) return null;
  const exact = user.content.trim();
  const text = exact.toLowerCase().replace(/’/g, "'");
  if (text.length > 280 || !/^[a-z '?-]+$/.test(text) || unsafe.test(text) || /\?.+/.test(text)) return null;
  const words = text.match(/[a-z]+/g) || [];
  if (!words.length) return null;
  const terms = words.filter(word => !stop.has(word)).map(word => aliases[word] || word);
  if (terms.length < 2 || terms.length > 8) return null;
  const intent = canonicalIntent(text, terms);
  const signature = intent ? hash(`intent:${intent}`) : hash(`exact:${exact}`);
  const scope = hash(JSON.stringify(['v2', demo, route, policy, target, body.max_completion_tokens, body.messages.slice(0, -1)]));
  return { teamId: team.id, scope, signature, vector: embed(intent || exact, words), threshold: team.cache_threshold, ttl: team.cache_ttl };
}

function featuresFor(words) {
  const vector = Array(64).fill(0);
  const features = [...words, ...words.slice(1).map((word, i) => `${words[i]} ${word}`)];
  for (const feature of features) {
    const index = Number.parseInt(hash(feature).slice(0, 4), 16) % vector.length;
    vector[index]++;
  }
  const magnitude = Math.hypot(...vector);
  return vector.map(value => value / magnitude);
}

function embed(signature, original) {
  const concept = featuresFor(signature.split(' ')).map(value => value * Math.sqrt(0.975));
  const surface = featuresFor(original).map(value => value * Math.sqrt(0.025));
  return [...concept, ...surface];
}

export async function lookup(query) {
  const rows = await all(`SELECT vector,completion FROM cache WHERE team_id=? AND scope=? AND signature=?
    AND expires_at>? ORDER BY created_at DESC LIMIT 24`, query.teamId, query.scope, query.signature, Date.now());
  for (const row of rows) {
    const vector = JSON.parse(row.vector);
    const score = vector.reduce((sum, value, i) => sum + value * query.vector[i], 0);
    if (Math.min(1, score + 1e-12) >= query.threshold) return JSON.parse(row.completion);
  }
  return null;
}

export function remember(query, completion) {
  if (completion.choices?.[0]?.finish_reason !== 'stop' ||
    typeof completion.choices[0].message?.content !== 'string' ||
    /\[REDACTED_/.test(completion.choices[0].message.content)) return;
  const id = hash(JSON.stringify([query.teamId, query.scope, query.signature]));
  return run('INSERT OR REPLACE INTO cache VALUES (?,?,?,?,?,?,?,?)', id, query.teamId, query.scope, query.signature,
    JSON.stringify(query.vector), JSON.stringify(completion), Date.now() + query.ttl * 1000, Date.now());
}
