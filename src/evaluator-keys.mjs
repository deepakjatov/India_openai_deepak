import { evaluatorKeysEnabled } from './config.mjs';
import { ApiError, invalid } from './http.mjs';

const keyHeaders = {
  openai: 'x-tomato-openai-key',
  gemini: 'x-tomato-gemini-key'
};

export function readEvaluatorKeys(headers) {
  const supplied = Object.entries(keyHeaders).filter(([, name]) => headers[name] !== undefined);
  if (!supplied.length) return null;
  if (!evaluatorKeysEnabled) throw new ApiError(403, 'evaluator_keys_disabled', 'Evaluator-supplied keys are disabled.');
  return Object.fromEntries(supplied.map(([provider, name]) => {
    const key = headers[name];
    if (typeof key !== 'string' || !/^[a-zA-Z0-9._-]{12,512}$/.test(key)) {
      throw invalid(`The ${provider === 'openai' ? 'OpenAI' : 'Gemini'} key format is invalid.`);
    }
    return [provider, key];
  }));
}

export function evaluatorKeyHeaders(keys) {
  return keys ? Object.fromEntries(Object.entries(keyHeaders)
    .filter(([provider]) => keys[provider]).map(([provider, header]) => [header, keys[provider]])) : {};
}
