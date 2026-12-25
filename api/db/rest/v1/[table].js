// api/db/rest/v1/[table].js — pintu database untuk halaman dashboard.
//
// Dulu browser memanggil Supabase langsung pakai anon key (siapa saja bisa
// baca/ubah data). Sekarang semua lewat sini:
//   - wajib login (header x-crm-token, diisi otomatis oleh js/app.js)
//   - tabel milik user dipaksa user_id = user yang login (baca, ubah, hapus, tambah)
//   - tabel users: hanya baris sendiri, kolom password tidak pernah dikirim/diubah
// Supabase dipanggil dari server pakai service key.
//
// URL tetap bergaya PostgREST: /api/db/rest/v1/<tabel>?<query>
// (window.__SB_URL = '/api/db', jadi kode halaman lama tidak perlu diubah).

const { requireUser } = require('../../../_lib/auth');

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;

// Tabel yang punya kolom user_id (dipakai begitu di kode CRM)
const OWNED = new Set([
  'customers', 'orders', 'conversations', 'products',
  'followup_rules', 'followup_rules_pelanggan',
  'followup_schedule', 'followup_schedule_pelanggan',
  'repeat_orders', 'ad_mapping', 'closing_insights', 'closing_objections',
  'cs_contacts', 'followup_config', 'sops', 'promos', 'broadcast_history',
]);

const PASS_HEADERS = ['prefer', 'range', 'range-unit', 'accept'];

function rawQuery(req) {
  const url = req.url || '';
  const i = url.indexOf('?');
  if (i < 0) return [];
  // Buang parameter "table" yang mungkin ditambahkan routing Vercel
  return url.slice(i + 1).split('&').filter(p => p && !/^table=/.test(p));
}

function readBody(req) {
  let b = req.body;
  if (typeof b === 'string' && b.length) { try { b = JSON.parse(b); } catch { return undefined; } }
  if (Buffer.isBuffer(b)) { try { b = JSON.parse(b.toString('utf8')); } catch { return undefined; } }
  return b;
}

function forceOwner(body, uid) {
  if (Array.isArray(body)) return body.map(r => (r && typeof r === 'object') ? { ...r, user_id: uid } : r);
  if (body && typeof body === 'object') return { ...body, user_id: uid };
  return body;
}

module.exports = async function handler(req, res) {
  const uid = requireUser(req, res);
  if (!uid) return;
  if (!SB_URL || !SB_KEY) return res.status(500).json({ error: 'Env Supabase belum diset' });

  const table = String(req.query?.table || '');
  if (!/^[a-z0-9_]+$/.test(table)) return res.status(400).json({ error: 'Tabel tidak valid' });

  const method = req.method;
  if (!['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'].includes(method)) return res.status(405).json({ error: 'Method not allowed' });

  const params = rawQuery(req);
  let body = (method === 'POST' || method === 'PATCH') ? readBody(req) : undefined;
  const uidQ = encodeURIComponent(uid);

  if (table === 'users') {
    if (method !== 'GET' && method !== 'HEAD' && method !== 'PATCH') return res.status(403).json({ error: 'Tidak diizinkan' });
    params.push(`id=eq.${uidQ}`);
    if (method === 'PATCH' && body && typeof body === 'object') {
      body = { ...body };
      delete body.password; delete body.id; delete body.username;
    }
  } else if (OWNED.has(table)) {
    if (method === 'POST') body = forceOwner(body, uid);
    else {
      params.push(`user_id=eq.${uidQ}`);
      if (method === 'PATCH' && body && typeof body === 'object' && !Array.isArray(body) && 'user_id' in body) {
        body = { ...body, user_id: uid };
      }
    }
  }

  const headers = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` };
  for (const h of PASS_HEADERS) {
    const v = req.headers[h];
    if (v) headers[h] = Array.isArray(v) ? v[0] : v;
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  try {
    const r = await fetch(`${SB_URL}/rest/v1/${table}${params.length ? '?' + params.join('&') : ''}`, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let text = await r.text();

    if (table === 'users' && r.ok && text) {
      try {
        const data = JSON.parse(text);
        const strip = (row) => { if (row && typeof row === 'object') delete row.password; return row; };
        text = JSON.stringify(Array.isArray(data) ? data.map(strip) : strip(data));
      } catch { /* bukan JSON */ }
    }

    const cr = r.headers.get('content-range');
    if (cr) res.setHeader('Content-Range', cr);
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(r.status).send(method === 'HEAD' ? '' : text);
  } catch (e) {
    return res.status(502).json({ error: 'Database tidak bisa dihubungi', detail: e.message });
  }
};
