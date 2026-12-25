import { ApiError, invalid } from './http.mjs';
import { get } from './store.mjs';
import { gatewayChat } from './client.mjs';
import { scrub } from './guardrails.mjs';

const parameters = {
  type: 'object', properties: { order_id: { type: 'string', description: 'Tomato order ID, for example TM-1042' } },
  required: ['order_id'], additionalProperties: false
};
const functionTool = (name, description) => ({ type: 'function', function: { name, description, parameters } });
const tools = [
  functionTool('lookup_order', 'Find a mock Tomato order and its state by order ID.'),
  functionTool('check_refund_policy', 'Check eligibility for a mock Tomato order that has already been looked up.')
];

async function toolResult(call, allowedIds, seen) {
  const name = call.function?.name;
  let id;
  try { id = JSON.parse(call.function?.arguments).order_id?.toUpperCase(); } catch { /* handled below */ }
  if (!allowedIds.has(id)) return { error: 'Ask the customer to supply this order ID before looking it up.' };
  if (name !== 'lookup_order' && name !== 'check_refund_policy') return { error: 'Unknown tool.' };
  if (name === 'check_refund_policy' && !seen.has(id)) return { error: 'Look up the order before checking policy.' };
  const order = await get('SELECT * FROM orders WHERE id=?', id);
  if (!order) return { error: 'Order not found. Please check the order ID.' };
  seen.add(id);
  if (name === 'lookup_order') return order;
  if (order.state === 'refunded') return { eligible: false, reason: 'This order already has a refund.' };
  if (order.age_days > 7) return { eligible: false, reason: 'The seven-day review window has closed.' };
  return { eligible: true, amount: order.amount, reason: order.state === 'cancelled'
    ? 'The outlet cancelled the order.' : 'The order falls within the seven-day review window.' };
}

export async function resolveRefund(teamId, input, language = 'English', evaluatorKeys, model = 'auto') {
  if (typeof input !== 'string' || !input.trim() || input.length > 2000) throw invalid('Enter a refund message of up to 2000 characters.');
  if (!['English', 'Hindi'].includes(language)) throw invalid('Choose English or Hindi.');
  if (!['auto', 'openai', 'gemini'].includes(model)) throw invalid('Choose Auto, OpenAI, or Gemini.');
  const allowedIds = new Set(input.toUpperCase().match(/\bTM-\d{4}\b/g) || []);
  const seen = new Set();
  const messages = [{ role: 'user', content: input }];
  const steps = [];
  const traces = [];
  for (let round = 0; round < 5; round++) {
    const { result, trace_id } = await gatewayChat(teamId, 'refund-agent', {
      model, messages, tools, temperature: 0, max_completion_tokens: 400,
      tomato: { prompt: { slug: 'refund-resolution', variables: { language } } }
    }, false, evaluatorKeys);
    traces.push(trace_id);
    const message = result.choices[0].message;
    if (!message.tool_calls?.length && typeof message.content === 'string' && message.content.trim()) {
      return { message: scrub(message.content, {}, Object.values(evaluatorKeys || {})), steps, traces, model: result.model,
        ...(evaluatorKeys ? { mode: 'evaluator-keys' } : {}) };
    }
    if (!message.tool_calls?.length || message.tool_calls.length > 4) break;
    messages.push({ role: 'assistant', content: message.content || null, tool_calls: message.tool_calls });
    for (const call of message.tool_calls) {
      const result = await toolResult(call, allowedIds, seen);
      steps.push({ tool: scrub(call.function.name), result, trace_id });
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  throw new ApiError(502, 'agent_incomplete', 'The refund agent could not finish the tool workflow.');
}
