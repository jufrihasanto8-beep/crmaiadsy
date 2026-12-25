/**
 * Baileys Proxy — forward request dari dashboard (HTTPS) ke Baileys VPS.
 * GET/POST /api/baileys-proxy?path=/session/status/xxx[&session_id=...]
 *
 * - Wajib login (header x-crm-token).
 * - Session WA yang dipakai harus milik user yang login
 *   (session_id = user_id, atau wa_session_id salah satu produknya).
 * - Secret Baileys hanya ditambahkan di sini (server), tidak pernah ada di browser.
 * - session_id dari URL ikut dimasukkan ke body POST (dulu hilang → kirim dari nomor salah).
 */

const { requireUser } = require('./_lib/auth');

const BAILEYS_URL    = process.env.BAILEYS_URL || '';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const SB_URL         = process.env.SUPABASE_URL;
const SB_KEY         = process.env.SUPABASE_SERVICE_KEY;

// Path yang boleh diteruskan ke VPS
const ALLOWED_PATH = /^\/(health|send|delete-msg|edit-msg|session\/(start|stop|status\/[^/?]+)|qr-data\/[^/?]+|groups(\/[^/?]+)?)(\?.*)?$/;

async function sessionMilikUser(sessionId, uid) {
  if (!sessionId || sessionId === uid) return true;
  const r = await fetch(
    `${SB_URL}/rest/v1/products?wa_session_id=eq.${encodeURIComponent(sessionId)}&user_id=eq.${encodeURIComponent(uid)}&select=id&limit=1`,
    { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } }
  );
  if (!r.ok) return false;
  const rows = await r.json().catch(() => []);
  return Array.isArray(rows) && rows.length > 0;
}

function sessionDariPath(path) {
  const ids = [];
  const m = path.match(/^\/(?:session\/status|qr-data|groups)\/([^/?]+)/);
  if (m) ids.push(decodeURIComponent(m[1]));
  const q = path.split('?')[1];
  if (q) {
    const sp = new URLSearchParams(q);
    if (sp.get('session_id')) ids.push(sp.get('session_id'));
  }
  return ids;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const uid = requireUser(req, res);
  if (!uid) return;
  if (!BAILEYS_URL) return res.status(500).json({ error: 'BAILEYS_URL belum diset' });

  const path = String(req.query.path || '/health');
  if (!ALLOWED_PATH.test(path)) return res.status(400).json({ error: 'Path tidak diizinkan' });

  const qSession = req.query.session_id ? String(req.query.session_id) : '';
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  body = (body && typeof body === 'object') ? { ...body } : {};
  delete body.secret;
  if (req.method === 'POST' && !body.session_id && qSession) body.session_id = qSession;

  // Semua session yang disebut di request harus milik user ini
  const sessions = [...new Set([qSession, body.session_id, ...sessionDariPath(path)].filter(Boolean).map(String))];
  for (const sid of sessions) {
    if (!(await sessionMilikUser(sid, uid))) {
      return res.status(403).json({ error: 'Session WA ini bukan milik akun kamu' });
    }
  }

  let url;
  if (req.method === 'GET') {
    const sep = path.includes('?') ? '&' : '?';
    url = BAILEYS_URL + path + sep + `secret=${encodeURIComponent(WEBHOOK_SECRET)}` +
      (qSession ? `&session_id=${encodeURIComponent(qSession)}` : '');
  } else {
    url = BAILEYS_URL + path;
  }

  try {
    const fetchOpts = {
      method: req.method,
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(25000),
    };
    if (req.method === 'POST') fetchOpts.body = JSON.stringify({ ...body, secret: WEBHOOK_SECRET });

    const upstream = await fetch(url, fetchOpts);
    const text = await upstream.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    // 401/403 dari VPS = masalah secret server, bukan sesi login dashboard
    const status = (upstream.status === 401 || upstream.status === 403) ? 502 : upstream.status;
    res.status(status).json(data);
  } catch (e) {
    res.status(502).json({ error: 'Tidak bisa terhubung ke Baileys server', detail: e.message });
  }
};
