// api/auth.js — login / daftar / cek sesi / ganti password (semua dicek di server)
// POST { action: 'login', username, password }        → { user, token }
// POST { action: 'register', username, password, nama_toko }  (hanya kalau ALLOW_REGISTER=true)
// POST { action: 'me' }  + header x-crm-token          → { user }
// POST { action: 'change-password', old_password, new_password } + x-crm-token

const { signToken, getAuthUser, hashPassword, isHashed, checkPassword } = require('./_lib/auth');

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;

async function sb(table, params = '', opts = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}${params ? '?' + params : ''}`, {
    method: opts.method || 'GET',
    headers: {
      apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`,
      'Content-Type': 'application/json',
      Prefer: opts.prefer || (opts.method === 'POST' ? 'return=representation' : 'return=minimal'),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(text);
  try { return JSON.parse(text); } catch { return text; }
}

const publicUser = (u) => ({ id: u.id, username: u.username, nama_toko: u.nama_toko || null });

// Rem sederhana per instance: maks 10 percobaan login gagal per username per 10 menit
const _gagal = new Map();
function terlaluBanyakGagal(username) {
  const now = Date.now();
  const list = (_gagal.get(username) || []).filter(t => now - t < 10 * 60 * 1000);
  _gagal.set(username, list);
  return list.length >= 10;
}
function catatGagal(username) {
  const list = _gagal.get(username) || [];
  list.push(Date.now());
  _gagal.set(username, list);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!SB_URL || !SB_KEY) return res.status(500).json({ error: 'Env Supabase belum diset' });

  const body = req.body || {};
  const action = body.action;

  try {
    if (action === 'login') {
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!username || !password) return res.status(400).json({ error: 'Username dan password wajib diisi.' });
      if (terlaluBanyakGagal(username)) return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi 10 menit lagi.' });

      const rows = await sb('users', `username=eq.${encodeURIComponent(username)}&select=id,username,nama_toko,password&limit=1`);
      const u = rows[0];
      if (!u || !checkPassword(password, u.password)) {
        catatGagal(username);
        return res.status(401).json({ error: 'Username atau password salah.' });
      }

      // Password lama masih polos → simpan versi hash (gagal pun login tetap jalan)
      if (!isHashed(u.password)) {
        await sb('users', `id=eq.${u.id}`, { method: 'PATCH', body: { password: hashPassword(password) } })
          .catch(e => console.warn('[auth] upgrade hash gagal:', e.message));
      }

      return res.json({ user: publicUser(u), token: signToken(u.id) });
    }

    if (action === 'register') {
      if (process.env.ALLOW_REGISTER !== 'true') {
        return res.status(403).json({ error: 'Pendaftaran akun ditutup. Minta admin membuatkan akun.' });
      }
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      const nama = String(body.nama_toko || '').trim();
      if (!nama || !username || !password) return res.status(400).json({ error: 'Semua field wajib diisi.' });
      if (!/^[a-z0-9_]+$/.test(username)) return res.status(400).json({ error: 'Username hanya boleh huruf kecil, angka, dan underscore.' });
      if (password.length < 6) return res.status(400).json({ error: 'Password minimal 6 karakter.' });

      const existing = await sb('users', `username=eq.${encodeURIComponent(username)}&select=id&limit=1`);
      if (existing.length) return res.status(409).json({ error: 'Username sudah dipakai, coba username lain.' });

      const created = await sb('users', '', {
        method: 'POST',
        body: { username, password: hashPassword(password), nama_toko: nama },
      });
      if (!created?.[0]) throw new Error('Gagal membuat akun.');
      return res.json({ ok: true });
    }

    if (action === 'me') {
      const uid = getAuthUser(req);
      if (!uid) { res.setHeader('x-crm-auth', 'invalid'); return res.status(401).json({ error: 'Sesi habis' }); }
      const rows = await sb('users', `id=eq.${encodeURIComponent(uid)}&select=id,username,nama_toko&limit=1`);
      if (!rows[0]) { res.setHeader('x-crm-auth', 'invalid'); return res.status(401).json({ error: 'User tidak ada' }); }
      return res.json({ user: publicUser(rows[0]) });
    }

    if (action === 'change-password') {
      const uid = getAuthUser(req);
      if (!uid) { res.setHeader('x-crm-auth', 'invalid'); return res.status(401).json({ error: 'Sesi habis' }); }
      const oldPw = String(body.old_password || '');
      const newPw = String(body.new_password || '');
      if (newPw.length < 6) return res.status(400).json({ error: 'Password baru minimal 6 karakter.' });
      const rows = await sb('users', `id=eq.${encodeURIComponent(uid)}&select=id,password&limit=1`);
      if (!rows[0] || !checkPassword(oldPw, rows[0].password)) return res.status(401).json({ error: 'Password lama salah.' });
      await sb('users', `id=eq.${encodeURIComponent(uid)}`, { method: 'PATCH', body: { password: hashPassword(newPw) } });
      return res.json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('[auth] error:', e.message);
    return res.status(500).json({ error: 'Gagal memproses, coba lagi.' });
  }
};
