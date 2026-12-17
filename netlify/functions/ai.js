// Netlify Function: POST /api/ai  (см. редирект в netlify.toml)
const { handle } = require('../../lib/ai-core');

exports.handler = async (event) => {
  const r = await handle({ method: event.httpMethod, headers: event.headers || {}, body: event.body || '' });
  return {
    statusCode: r.status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: r.status === 204 ? '' : JSON.stringify(r.body),
  };
};
