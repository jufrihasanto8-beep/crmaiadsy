/**
 * Shared helpers — Supabase CRUD, fetch timeout, normalisasi
 */

const SUPABASE_URL       = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

/* ── FETCH WITH TIMEOUT ───────────────────────────────────── */
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timeoutId);
  }
}

/* ── SUPABASE HELPERS ─────────────────────────────────────── */
const sbH = () => ({
  'Content-Type': 'application/json',
  'apikey': SUPABASE_SERVICE_KEY,
  'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
});

function sbErrMsg(table, method, status, body) {
  if (body.startsWith('<!') || body.startsWith('<html')) return `${method} ${table}: HTTP ${status} — Supabase unreachable (522/5xx)`;
  return `${method} ${table}: ${body.slice(0, 300)}`;
}

async function sbGet(table, query = '') {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, { headers: sbH() });
  if (!res.ok) throw new Error(sbErrMsg(table, 'sbGet', res.status, await res.text()));
  return res.json();
}

async function sbPost(table, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { ...sbH(), 'Prefer': 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(sbErrMsg(table, 'sbPost', res.status, await res.text()));
  return res.json();
}

async function sbPatch(table, query, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, {
    method: 'PATCH',
    headers: { ...sbH(), 'Prefer': 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(sbErrMsg(table, 'sbPatch', res.status, await res.text()));
  return res.json();
}

/* ── NORMALISASI NOMOR WA ─────────────────────────────────── */
function normalizeWA(num) {
  // Strip @s.whatsapp.net / @lid / @g.us suffix dulu
  const raw = String(num).split('@')[0];
  let n = raw.replace(/\D/g, '');
  if (n.startsWith('0')) n = '62' + n.slice(1);
  if (!n.startsWith('62')) n = '62' + n;
  // LID format: hasil normalisasi lebih dari 13 digit = bukan nomor HP asli
  // Kembalikan digit asli tanpa prefix 62 supaya lookup konsisten
  if (n.length > 13) return raw.replace(/\D/g, '');
  return n;
}

/* ── PEMBULATAN ke kelipatan terdekat ────────────────────── */
function bulatkan(nilai, kelipatan = 500) {
  const bawah = Math.floor(nilai / kelipatan) * kelipatan;
  const atas  = bawah + kelipatan;
  return (nilai - bawah) <= (atas - nilai) ? bawah : atas;
}

module.exports = {
  SUPABASE_URL,
  SUPABASE_SERVICE_KEY,
  fetchWithTimeout,
  sbH,
  sbErrMsg,
  sbGet,
  sbPost,
  sbPatch,
  normalizeWA,
  bulatkan,
};
