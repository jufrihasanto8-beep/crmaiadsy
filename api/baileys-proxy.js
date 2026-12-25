/**
 * Baileys Proxy — forward request dari frontend (HTTPS) ke Baileys VPS (HTTP)
 * Semua endpoint: GET/POST ke /api/baileys-proxy?path=/session/status/xxx
 */

const BAILEYS_URL    = process.env.BAILEYS_URL    || 'http://144.91.93.12:3003';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';

module.exports = async function handler(req, res) {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const path       = req.query.path || '/health';
  const session_id = req.query.session_id || '';

  // Inject secret + session_id ke URL untuk GET, ke body untuk POST
  let url;
  if (req.method === 'GET') {
    const sep = path.includes('?') ? '&' : '?';
    url = BAILEYS_URL + path + sep + `secret=${WEBHOOK_SECRET}` + (session_id ? `&session_id=${session_id}` : '');
  } else {
    url = BAILEYS_URL + path;
  }

  try {
    const fetchOpts = {
      method: req.method,
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(25000),
    };
    if (req.method === 'POST' && req.body) {
      fetchOpts.body = JSON.stringify({ ...req.body, secret: WEBHOOK_SECRET });
    }

    const upstream = await fetch(url, fetchOpts);
    const text = await upstream.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    res.status(upstream.status).json(data);
  } catch (e) {
    res.status(502).json({ error: 'Tidak bisa terhubung ke Baileys server', detail: e.message });
  }
};
