import { functionMode, gatewayUrl, internalToken } from './config.mjs';
import { ApiError } from './http.mjs';
import { evaluatorKeyHeaders } from './evaluator-keys.mjs';

export async function gatewayChat(teamId, route, body, pin = false, evaluatorKeys) {
  if (functionMode) {
    const { invokeChat } = await import('./gateway.mjs');
    const { status, data, trace_id } = await invokeChat(teamId, route, body, pin, evaluatorKeys);
    if (status >= 400) throw new ApiError(status, data.error?.code || 'gateway_error',
      data.error?.message || 'The gateway could not complete the request.');
    return { result: data, trace_id };
  }
  const response = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(120000),
    headers: {
      authorization: `Bearer ${internalToken}`, 'content-type': 'application/json',
      'x-tomato-team-id': teamId, 'x-tomato-route': route, 'x-tomato-pin': String(pin),
      ...evaluatorKeyHeaders(evaluatorKeys)
    },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new ApiError(response.status, result.error?.code || 'gateway_error',
    result.error?.message || 'The gateway could not complete the request.');
  return { result, trace_id: response.headers.get('x-tomato-trace-id') };
}
