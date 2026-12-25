import { handleGateway } from '../src/gateway.mjs';
import { handleControl } from '../src/control.mjs';

export default async function platform(req, res) {
  const url = new URL(req.url, 'http://tomato');
  const path = url.searchParams.get('__tomato_path');
  if (path && url.pathname === '/api/platform' && /^\/(?:v1\/|api\/|mcp$|healthz$)/.test(path)) {
    url.searchParams.delete('__tomato_path');
    req.url = path + url.search;
  }
  await handleGateway(req, res, handleControl);
}
