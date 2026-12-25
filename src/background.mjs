import { waitUntil } from '@vercel/functions';
import { functionMode } from './config.mjs';

export function background(task, label) {
  const promise = Promise.resolve().then(task).catch(error => console.warn(label, error.code || error.name));
  if (functionMode) waitUntil(promise);
}
