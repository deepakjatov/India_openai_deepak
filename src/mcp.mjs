import { adminToken } from './config.mjs';
import { ApiError, bearer, matchesSecret, readJson, sendJson } from './http.mjs';
import { all } from './store.mjs';

const protocol = '2025-11-25';
const tool = {
  name: 'team_spend_yesterday', title: 'Team spend yesterday',
  description: 'Rank Tomato teams by recorded gateway spend in INR for the previous calendar day in India.',
  inputSchema: { type: 'object', properties: {
    limit: { type: 'integer', minimum: 1, maximum: 20, default: 1 }
  }, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
};

function yesterday(limit) {
  const day = 86400000;
  const offset = 19800000;
  const to = Math.floor((Date.now() + offset) / day) * day - offset;
  const data = all(`SELECT teams.name AS team, SUM(json_extract(traces.data,'$.cost_micros')) / 1000000.0 AS spend_inr
    FROM traces JOIN teams ON traces.team_id=teams.id WHERE traces.ts>=? AND traces.ts<?
    GROUP BY teams.id HAVING spend_inr>0 ORDER BY spend_inr DESC, team LIMIT ?`, to - day, to, limit);
  return { date: new Date(to - day + offset).toISOString().slice(0, 10), timezone: 'Asia/Kolkata', teams: data };
}

export async function handleMcp(req, res) {
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== req.headers.host) throw new ApiError(403, 'forbidden_origin', 'Origin is forbidden.');
  if (!matchesSecret(bearer(req), adminToken)) {
    res.setHeader('www-authenticate', 'Bearer');
    throw new ApiError(401, 'admin_required', 'Provide an admin bearer token.');
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' });
    res.end();
    return;
  }
  const message = await readJson(req, 16000);
  const respond = result => sendJson(res, 200, { jsonrpc: '2.0', id: message.id, result });
  const reject = (code, detail, status = 200) => sendJson(res, status, {
    jsonrpc: '2.0', id: message.id ?? null, error: { code, message: detail }
  });
  const version = req.headers['mcp-protocol-version'];
  if (version && ![protocol, '2025-06-18', '2025-03-26'].includes(version)) return reject(-32600, 'Unsupported MCP protocol version.', 400);
  if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') return reject(-32600, 'Invalid JSON-RPC request.', 400);
  if (message.id === undefined) {
    res.writeHead(202);
    res.end();
    return;
  }
  if (message.method === 'initialize') {
    const requested = message.params?.protocolVersion;
    return respond({
      protocolVersion: ['2025-06-18', '2025-03-26'].includes(requested) ? requested : protocol,
      capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'tomato-operations', version: '1.0.0' }
    });
  }
  if (message.method === 'ping') return respond({});
  if (message.method === 'tools/list') return respond({ tools: [tool] });
  if (message.method !== 'tools/call') return reject(-32601, 'Method not found.');
  if (message.params?.name !== tool.name) return reject(-32602, 'Tool not found.');
  const limit = message.params.arguments?.limit ?? 1;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) return reject(-32602, 'Limit must be 1–20.');
  const result = yesterday(limit);
  const label = result.teams.length ? result.teams.map(team => `${team.team}: ₹${team.spend_inr.toFixed(4)}`).join('\n') : 'No team spend was recorded.';
  return respond({ content: [{ type: 'text', text: `${result.date} IST\n${label}` }], structuredContent: result });
}
