/**
 * Auth sederhana untuk dashboard CRM.
 *
 * - Token sesi = base64url(JSON {uid, exp}) + "." + HMAC-SHA256.
 *   Kunci HMAC: env AUTH_SECRET (disarankan), cadangan SUPABASE_SERVICE_KEY
 *   (sama-sama rahasia server, tidak pernah dikirim ke browser).
 * - Browser kirim token lewat header "x-crm-token" (otomatis oleh js/app.js).
 * - Password: scrypt "scrypt$<salt>$<hash>". Password lama (polos) tetap bisa
 *   login dan otomatis di-hash saat login pertama berikutnya.
 */
const crypto = require('crypto');

const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000; // 30 hari

function authKey() {
  return process.env.AUTH_SECRET || process.env.SUPABASE_SERVICE_KEY || '';
}

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function hmac(data) {
  return b64u(crypto.createHmac('sha256', authKey()).update(data).digest());
}

function signToken(uid) {
  if (!authKey()) throw new Error('AUTH_SECRET / SUPABASE_SERVICE_KEY belum diset');
  const payload = b64u(JSON.stringify({ uid: String(uid), exp: Date.now() + TOKEN_TTL_MS }));
  return `${payload}.${hmac(payload)}`;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function verifyToken(token) {
  if (!token || typeof token !== 'string' || !authKey()) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig || !safeEqual(sig, hmac(payload))) return null;
  try {
    const data = JSON.parse(unb64u(payload).toString('utf8'));
    if (!data.uid || !data.exp || Date.now() > data.exp) return null;
    return String(data.uid);
  } catch { return null; }
}

function getHeader(req, name) {
  const v = req.headers?.[name];
  return Array.isArray(v) ? v[0] : v;
}

/** user_id dari token, atau null */
function getAuthUser(req) {
  return verifyToken(getHeader(req, 'x-crm-token'));
}

/** true kalau request dari cron / server (CRON_SECRET) */
function isCron(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const auth = getHeader(req, 'authorization') || '';
  const x = getHeader(req, 'x-cron-secret') || '';
  return safeEqual(x, secret) || safeEqual(auth, `Bearer ${secret}`);
}

/**
 * Wajib login. Kembalikan user_id; kalau tidak valid kirim 401 dan kembalikan null.
 * Header x-crm-auth: invalid → js/app.js mengarahkan ke halaman login.
 */
function requireUser(req, res) {
  const uid = getAuthUser(req);
  if (!uid) {
    res.setHeader('x-crm-auth', 'invalid');
    res.status(401).json({ error: 'Sesi habis, silakan login ulang' });
    return null;
  }
  return uid;
}

/* ── Password ─────────────────────────────────────────────── */
function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function isHashed(stored) {
  return typeof stored === 'string' && stored.startsWith('scrypt$');
}

function checkPassword(plain, stored) {
  if (!stored) return false;
  if (isHashed(stored)) {
    const [, salt, hash] = stored.split('$');
    if (!salt || !hash) return false;
    const calc = crypto.scryptSync(String(plain), salt, 64).toString('hex');
    return safeEqual(calc, hash);
  }
  // Password lama (polos)
  return safeEqual(String(plain), String(stored));
}

module.exports = {
  signToken, verifyToken, getAuthUser, isCron, requireUser,
  hashPassword, isHashed, checkPassword, safeEqual,
};
