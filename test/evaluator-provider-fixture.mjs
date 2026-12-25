const fixtureKeys = { openai: 'openai-evaluator-fixture', gemini: 'gemini-evaluator-fixture' };
const upstreams = {
  'https://api.openai.com/v1/chat/completions': { name: 'openai', model: 'gpt-4.1-mini', tokenField: 'max_completion_tokens' },
  'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions': {
    name: 'gemini', model: 'gemini-2.5-flash', tokenField: 'max_tokens'
  }
};

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const provider = upstreams[url];
  if (!provider) {
    if (new URL(url).hostname !== '127.0.0.1') throw new Error('Unexpected provider URL in test');
    return originalFetch(url, options);
  }
  if (options.headers.authorization !== `Bearer ${fixtureKeys[provider.name]}`) {
    return Response.json({ error: 'invalid evaluator key' }, { status: 401 });
  }
  if (Object.values(fixtureKeys).some(key => options.body.includes(key))) {
    return Response.json({ error: 'credential leaked into upstream payload' }, { status: 422 });
  }
  const request = JSON.parse(options.body);
  if (request.model !== provider.model || !request[provider.tokenField] || options.redirect !== 'error') {
    return Response.json({ error: 'incorrect provider adaptation' }, { status: 400 });
  }
  const base = { id: 'fixture-response', model: provider.model, created: 1 };
  const usage = { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 };
  const message = { role: 'assistant', content: `Fixture response from ${provider.name}` };
  const toolRounds = request.messages.filter(item => item.role === 'tool').length;
  const orderTool = request.tools?.some(tool => tool.function.name === 'lookup_order');
  if (orderTool && toolRounds < 2) {
    const name = toolRounds ? 'check_refund_policy' : 'lookup_order';
    message.content = null;
    message.tool_calls = [{ id: `fixture-call-${toolRounds}`, type: 'function',
      function: { name, arguments: '{"order_id":"TM-1042"}' } }];
  }
  const finish_reason = message.tool_calls ? 'tool_calls' : 'stop';
  if (!request.stream) return Response.json({ ...base, object: 'chat.completion', usage,
    choices: [{ index: 0, message, finish_reason }] });
  const frames = [
    { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: message, finish_reason }] },
    { ...base, object: 'chat.completion.chunk', choices: [], usage }
  ];
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
};
