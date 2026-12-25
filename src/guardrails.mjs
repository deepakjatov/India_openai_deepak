import { invalid, ApiError } from './http.mjs';

const patterns = [
  ['EMAIL', /[\p{L}\d._%+-]+@[\p{L}\d.-]+\.[\p{L}]{2,}/giu],
  ['PAN', /(?<![A-Z0-9])[A-Z]{5}[0-9]{4}[A-Z](?![A-Z0-9])/gi],
  ['AADHAAR', /(?<!\d)[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}(?!\d)/g],
  ['PHONE', /(?<![\p{L}\d])\+[1-9](?:[ .-]?\d){9,14}(?!\d)|(?<![\p{L}\d])[6-9]\d{4}[ -]?\d{5}(?!\d)|(?<![\p{L}\d])\+?\d{1,3}[ .-]?\(\d{2,4}\)[ .-]?\d{3,4}[ .-]?\d{4}(?!\d)|(?<![\p{L}\d])1?[ -]?\d{3}[ .-]\d{3}[ .-]\d{4}(?!\d)/gu]
];

export function scrub(value, counts = {}, credentials = []) {
  if (typeof value === 'string') {
    let text = value.normalize('NFKC').replace(/[\u0966-\u096f]/g, digit => String(digit.charCodeAt(0) - 0x966));
    for (const key of credentials) {
      text = text.replaceAll(key, () => {
        counts.PROVIDER_KEY = (counts.PROVIDER_KEY || 0) + 1;
        return '[REDACTED_PROVIDER_KEY]';
      });
    }
    for (const [label, pattern] of patterns) {
      text = text.replace(pattern, () => {
        counts[label] = (counts[label] || 0) + 1;
        return `[REDACTED_${label}]`;
      });
    }
    return text;
  }
  if (Array.isArray(value)) return value.map(item => scrub(item, counts, credentials));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [scrub(key, counts, credentials), scrub(item, counts, credentials)]));
  }
  return value;
}

const normalizeTopic = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

export function enforceTopics(messages, topics) {
  if (!topics.length) return;
  const userText = messages.filter(message => message.role === 'user')
    .map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content))
    .join(' ');
  const text = ` ${normalizeTopic(userText)} `;
  if (topics.some(topic => {
    const phrase = normalizeTopic(topic);
    return phrase && text.includes(` ${phrase} `);
  })) throw new ApiError(400, 'blocked_topic', 'Request rejected by the team blocked-topics policy.');
}

const forwardedFields = ['messages', 'stream', 'tools', 'tool_choice', 'parallel_tool_calls',
  'temperature', 'top_p', 'stop', 'seed', 'n', 'response_format', 'frequency_penalty', 'presence_penalty', 'logprobs', 'top_logprobs'];

export function validateChat(body) {
  if (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 120) throw invalid('model is required.');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw invalid('stream must be Boolean.');
  if (body.n !== undefined && body.n !== 1) throw invalid('Only n=1 is supported.');
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 100) throw invalid('Provide 1–100 messages.');
  for (const message of body.messages) {
    if (!message || !['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role)) throw invalid('Invalid message role.');
    const text = typeof message.content === 'string' || (Array.isArray(message.content) &&
      message.content.length > 0 && message.content.every(part => part?.type === 'text' && typeof part.text === 'string'));
    const calls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0 &&
      message.tool_calls.every(call => call?.type === 'function' && typeof call.id === 'string' &&
        typeof call.function?.name === 'string' && typeof call.function?.arguments === 'string');
    if (!text && !(message.role === 'assistant' && calls)) throw invalid('Only text message content and assistant function calls are supported.');
    if (message.role === 'tool' && typeof message.tool_call_id !== 'string') throw invalid('A tool message must include tool_call_id.');
  }
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > 24 ||
    body.tools.some(tool => tool?.type !== 'function' || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.function?.name || '')))) throw invalid('Invalid function tools.');
  const maxTokens = body.max_completion_tokens ?? body.max_tokens ?? 512;
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 4096) throw invalid('max_completion_tokens must be an integer from 1 to 4096.');
  if (body.stream_options?.include_usage !== undefined && typeof body.stream_options.include_usage !== 'boolean') throw invalid('stream_options.include_usage must be Boolean.');
  const format = body.response_format;
  if (format !== undefined && !['text', 'json_object', 'json_schema'].includes(format?.type)) throw invalid('Invalid response_format.');
  if (format?.type === 'json_schema' && (!format.json_schema?.schema || !/^[\w-]{1,64}$/.test(format.json_schema.name || ''))) {
    throw invalid('response_format.json_schema requires name and schema.');
  }
  return Object.fromEntries([...forwardedFields.filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]),
    ['max_completion_tokens', maxTokens]]);
}
