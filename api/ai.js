// Vercel Serverless Function: POST /api/ai
const { handle } = require('../lib/ai-core');

module.exports = async (req, res) => {
  const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
  const r = await handle({ method: req.method, headers: req.headers, body });
  res.setHeader('Cache-Control', 'no-store');
  if (r.status === 204) return res.status(204).end();
  return res.status(r.status).json(r.body);
};
