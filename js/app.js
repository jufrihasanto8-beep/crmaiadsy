/* ── AI CRM Adsy · Shared Utilities ── */

/* ── Token login otomatis ke semua panggilan /api/ ──
   Server mengecek header x-crm-token. Kalau server membalas sesi tidak valid
   (header x-crm-auth: invalid), user diarahkan ke halaman login. */
(function() {
  if (window.__crmFetchPatched) return;
  window.__crmFetchPatched = true;
  const _fetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    init = init || {};
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const isApi = url.startsWith('/api/') || url.startsWith(location.origin + '/api/');
    if (!isApi) return _fetch(input, init);
    let token = null;
    try { token = (JSON.parse(localStorage.getItem('crm_user')) || {}).token || null; } catch {}
    const headers = new Headers(init.headers || (typeof input !== 'string' && input.headers) || {});
    if (token && !headers.has('x-crm-token')) headers.set('x-crm-token', token);
    return _fetch(input, Object.assign({}, init, { headers })).then(res => {
      if (res.status === 401 && res.headers.get('x-crm-auth') === 'invalid') {
        localStorage.removeItem('crm_user');
        if (!/login\.html$/.test(location.pathname)) location.href = 'login.html';
      }
      return res;
    });
  };
})();

/* ── Inject shared CSS untuk sidebar badge ── */
(function() {
  const s = document.createElement('style');
  s.textContent = `.sb-item .sbadge{margin-left:auto;min-width:18px;height:18px;background:#ef4444;border-radius:9px;font-size:9px;color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center;padding:0 4px}`;
  document.head.appendChild(s);
})();

/* ── initConfig: wajib dipanggil PERTAMA sebelum fetch Supabase ── */
async function initConfig() {
  if (window.__SB_URL && window.__SB_KEY) return; // sudah di-load
  try {
    const r = await fetch('/api/config');
    const d = await r.json();
    window.__SB_URL = d.url || d.supabase_url || '';
    window.__SB_KEY = d.key || d.anon_key || d.supabase_anon_key || '';
    window.__BAILEYS_URL = d.baileys_url || '';
  } catch(e) {
    console.error('[initConfig] gagal fetch /api/config:', e);
  }
}

/* ── Supabase REST helpers — semua baca window.__SB_URL saat dipanggil ── */
const _SB_CACHE_TTL = 3 * 60 * 1000; // 3 menit
const _NOCACHE_TABLES = new Set(['conv_messages','conversations']); // tabel realtime, skip cache

function _cacheGet(key) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const { ts, data } = JSON.parse(raw);
    if (Date.now() - ts > _SB_CACHE_TTL) { sessionStorage.removeItem(key); return null; }
    return data;
  } catch { return null; }
}
function _cacheSet(key, data) {
  try { sessionStorage.setItem(key, JSON.stringify({ ts: Date.now(), data })); } catch {}
}
function sbCacheClear(tablePrefix) {
  const prefix = tablePrefix ? `sb:${tablePrefix}` : 'sb:';
  Object.keys(sessionStorage).filter(k => k.startsWith(prefix)).forEach(k => sessionStorage.removeItem(k));
}

async function sbGet(table, params = '') {
  const useCache = !_NOCACHE_TABLES.has(table);
  const cKey = `sb:${table}:${params}`;
  if (useCache) {
    const cached = _cacheGet(cKey);
    if (cached) return cached;
  }
  const data = await _sbFetchAll(table, params);
  if (useCache) _cacheSet(cKey, data);
  return data;
}

/* Supabase (PostgREST) cuma balikin maksimal 1000 baris per request.
   Kalau query tidak pakai limit= sendiri, ambil per halaman sampai habis
   supaya data di atas 1000 baris tidak hilang dari tabel/pipeline. */
const _SB_PAGE = 1000;
const _SB_MAX_PAGES = 100; // pengaman: maks 100rb baris
async function _sbFetchAll(table, params = '') {
  const hasLimit = /(^|&)limit=/.test(params);
  const fetchPage = async (extra) => {
    const q = [params, extra].filter(Boolean).join('&');
    const r = await fetch(`${window.__SB_URL}/rest/v1/${table}?${q}`, {
      headers: { apikey: window.__SB_KEY, Authorization: `Bearer ${window.__SB_KEY}` }
    });
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  };
  if (hasLimit) return fetchPage('');

  let all = [];
  for (let page = 0; page < _SB_MAX_PAGES; page++) {
    const rows = await fetchPage(`limit=${_SB_PAGE}&offset=${page * _SB_PAGE}`);
    if (!Array.isArray(rows)) return rows;
    all = all.concat(rows);
    if (rows.length < _SB_PAGE) break;
  }
  // Buang duplikat kalau ada baris yang bergeser antar halaman
  if (all.length && all[0] && all[0].id !== undefined) {
    const seen = new Set();
    all = all.filter(r => (seen.has(r.id) ? false : (seen.add(r.id), true)));
  }
  return all;
}

async function _parseRes(r) {
  const txt = await r.text();
  if (!txt) return null;
  try { return JSON.parse(txt); } catch { return null; }
}

async function sbPost(table, body, opts = {}) {
  sbCacheClear(table);
  const r = await fetch(`${window.__SB_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: {
      apikey: window.__SB_KEY,
      Authorization: `Bearer ${window.__SB_KEY}`,
      'Content-Type': 'application/json',
      Prefer: opts.prefer || 'return=representation',
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(await r.text());
  return _parseRes(r);
}

async function sbPatch(table, params, body) {
  sbCacheClear(table);
  const r = await fetch(`${window.__SB_URL}/rest/v1/${table}?${params}`, {
    method: 'PATCH',
    headers: {
      apikey: window.__SB_KEY,
      Authorization: `Bearer ${window.__SB_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(await r.text());
  return _parseRes(r);
}

async function sbDelete(table, params) {
  sbCacheClear(table);
  const r = await fetch(`${window.__SB_URL}/rest/v1/${table}?${params}`, {
    method: 'DELETE',
    headers: { apikey: window.__SB_KEY, Authorization: `Bearer ${window.__SB_KEY}` },
  });
  if (!r.ok) throw new Error(await r.text());
  return true;
}

/* ── AUTH & SESSION ── */
function getUser() {
  try { return JSON.parse(localStorage.getItem('crm_user')); } catch { return null; }
}

function requireAuth() {
  const u = getUser();
  // Sesi lama tanpa token (sebelum login server-side) → login ulang sekali
  if (!u || !u.token) { localStorage.removeItem('crm_user'); window.location.href = 'login.html'; return null; }
  return u;
}

function logout() {
  localStorage.removeItem('crm_user');
  try { sessionStorage.clear(); } catch {}
  window.location.href = 'login.html';
}

/* ── TOAST ── */
function toast(msg, type = 'default', dur = 2800) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#1e293b;color:#e2e8f0;padding:10px 18px;border-radius:10px;font-size:13px;z-index:9999;opacity:0;transition:opacity .3s;pointer-events:none;white-space:nowrap;border:1px solid rgba(255,255,255,.08);box-shadow:0 8px 24px rgba(0,0,0,.4)';
    document.body.appendChild(el);
  }
  if (type === 'error') { el.style.background = '#3b1f1f'; el.style.borderColor = 'rgba(239,68,68,.3)'; }
  else if (type === 'ok') { el.style.background = '#1a2e1a'; el.style.borderColor = 'rgba(34,197,94,.3)'; }
  else { el.style.background = '#1e293b'; el.style.borderColor = 'rgba(255,255,255,.08)'; }
  el.textContent = msg;
  el.style.opacity = '1';
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.opacity = '0'; }, dur);
}
// alias
function showToast(msg, dur) { toast(msg, 'default', dur); }

/* ── UTILS ── */
function initials(n) {
  return (n || '?').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
}

function avatarColor(n) {
  const colors = ['#6366f1','#3b82f6','#0ea5e9','#10b981','#f59e0b','#ef4444','#8b5cf6','#ec4899'];
  let h = 0; for (let c of (n || '')) h = (h * 31 + c.charCodeAt(0)) % colors.length;
  return colors[Math.abs(h)];
}

function esc(s) {
  return (s == null ? '' : String(s)).replace(/[&<>"']/g, c =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])
  );
}

function timeStr(ts) {
  if (!ts) return '';
  const d = new Date(ts), now = new Date();
  const diff = now - d;
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm lalu';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' jam lalu';
  return d.toLocaleDateString('id-ID', { day:'numeric', month:'short' });
}

function formatPhone(raw) {
  if (!raw) return '—';
  const n = String(raw).split('@')[0].replace(/\D/, '');
  if (!n) return '—';
  if (n.length >= 10 && n.length <= 13) {
    const local = n.startsWith('62') ? n.slice(2) : n;
    return '+62 ' + local.slice(0, 3) + '-' + local.slice(3, 7) + '-' + local.slice(7);
  }
  return n;
}

function updateDatetime(elId = 'th-datetime') {
  const el = document.getElementById(elId);
  if (!el) return;
  const now = new Date();
  const opts = { weekday:'long', day:'numeric', month:'long', year:'numeric' };
  const wib = now.toLocaleString('id-ID', { ...opts, timeZone:'Asia/Jakarta' });
  const time = now.toLocaleTimeString('id-ID', { hour:'2-digit', minute:'2-digit', timeZone:'Asia/Jakarta' });
  el.textContent = `${wib} · ${time} WIB`;
}

function toggleTheme() {
  const isLight = document.body.classList.toggle('light');
  const btn = document.getElementById('theme-btn');
  if (btn) btn.textContent = isLight ? '☀️' : '🌙';
  localStorage.setItem('cs_theme', isLight ? 'light' : 'dark');
}

// Apply saved theme immediately
(function() {
  if (localStorage.getItem('cs_theme') === 'light') document.body.classList.add('light');
})();

/* ── checkBotStatus ── */
async function checkBotStatus() {
  const sbBot = document.getElementById('sb-bot-status');
  const user = getUser();
  if (!sbBot || !user) return;

  // Pakai session_id dari produk aktif (bukan user.id)
  // Tunggu prod-switcher load dulu, max 3 detik
  let waited = 0;
  while (!window.__userProducts && waited < 3000) {
    await new Promise(r => setTimeout(r, 200));
    waited += 200;
  }

  const prodId = window.__activeProductFilter;
  const prods  = window.__userProducts || [];
  const prod   = prodId ? prods.find(p => p.id === prodId) : prods[0];
  const sessionId = prod?.wa_session_id;

  if (!sessionId) {
    sbBot.innerHTML = '⚠️ WA belum terhubung';
    sbBot.style.color = '#f59e0b';
    return;
  }

  try {
    const res = await fetch('/api/baileys-proxy?path=' + encodeURIComponent('/session/status/' + sessionId));
    const s = await res.json();
    const connected = s.status === 'connected';
    if (connected) {
      sbBot.innerHTML = '<div class="bot-dot"></div> Bot online';
      sbBot.style.color = '#22c55e';
    } else {
      sbBot.innerHTML = '⚠️ WA offline';
      sbBot.style.color = '#f59e0b';
    }
    // Update label prod-switcher
    if (typeof window.__updateProdWaStatus === 'function') {
      window.__updateProdWaStatus(sessionId, connected);
    }
    // Sync wa_status ke DB supaya load berikutnya langsung akurat (fire & forget)
    if (prod?.id && window.__SB_URL && window.__SB_KEY) {
      const newStatus = connected ? 'connected' : 'disconnected';
      if (prod.wa_status !== newStatus) {
        fetch(`${window.__SB_URL}/rest/v1/products?id=eq.${prod.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', apikey: window.__SB_KEY, Authorization: 'Bearer ' + window.__SB_KEY },
          body: JSON.stringify({ wa_status: newStatus }),
        }).catch(() => {});
        // Update local cache juga
        prod.wa_status = newStatus;
      }
    }
  } catch(e) {
    sbBot.innerHTML = '⚠️ WA offline';
    sbBot.style.color = '#f59e0b';
    if (typeof window.__updateProdWaStatus === 'function') {
      window.__updateProdWaStatus(sessionId, false);
    }
  }
}

// Re-cek status bot saat user ganti produk
window.addEventListener('productSwitch', () => checkBotStatus());

/* ── Auth object (compatibility shim untuk halaman yang pakai Auth.xxx) ── */
const Auth = {
  getUser: getUser,
  guard: () => { if (!getUser()) window.location.href = 'login.html'; },
  logout: logout,
  isLoggedIn: () => !!getUser(),
};

/* ── renderSidebar: inject sidebar HTML ke #sidebar ── */
function renderSidebar(activePage) {
  const SVG = {
    analytics:  `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><line x1='18' y1='20' x2='18' y2='10'/><line x1='12' y1='20' x2='12' y2='4'/><line x1='6' y1='20' x2='6' y2='14'/></svg>`,
    'tiktok-import': `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M9 12h6'/><path d='M12 9v6'/><rect x='3' y='3' width='18' height='18' rx='3'/></svg>`,
    dashboard:  `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M7.9 20A9 9 0 1 0 4 16.1L2 22Z'/></svg>`,
    customers:  `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'/><circle cx='9' cy='7' r='4'/><path d='M22 21v-2a4 4 0 0 0-3-3.87'/><path d='M16 3.13a4 4 0 0 1 0 7.75'/></svg>`,
    followup:   `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9'/><path d='M10.3 21a1.94 1.94 0 0 0 3.4 0'/></svg>`,
    pipeline:        `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><rect x='2' y='3' width='5' height='18' rx='1'/><rect x='9.5' y='3' width='5' height='12' rx='1'/><rect x='17' y='3' width='5' height='7' rx='1'/></svg>`,
    'pipeline-pelanggan': `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><rect x='2' y='3' width='5' height='18' rx='1'/><rect x='9.5' y='3' width='5' height='12' rx='1'/><rect x='17' y='3' width='5' height='7' rx='1'/><polyline points='17 14 19 16 23 12'/></svg>`,
    'pipeline-undell': `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z'/><path d='M12 9v4'/><path d='M12 17h.01'/></svg>`,
    cases:      `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><rect x='3' y='5' width='6' height='6' rx='1'/><path d='m3 17 2 2 4-4'/><path d='M13 6h8'/><path d='M13 12h8'/><path d='M13 18h8'/></svg>`,
    contacts:   `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2'/><circle cx='9' cy='7' r='4'/><path d='M23 21v-2a4 4 0 0 0-3-3.87'/><path d='M16 3.13a4 4 0 0 1 0 7.75'/></svg>`,
    aiinsights: `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z'/></svg>`,
    broadcast:  `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M22 8.01c0-4.42-4.48-8-10-8S2 3.59 2 8.01c0 2.83 1.84 5.31 4.62 6.76L6 18l3.58-2.46C10.34 15.8 11.16 16 12 16c5.52 0 10-3.58 10-7.99Z'/></svg>`,
    products:   `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='m7.5 4.27 9 5.15'/><path d='M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z'/><path d='m3.3 7 8.7 5 8.7-5'/><path d='M12 22V12'/></svg>`,
    settings:   `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z'/><circle cx='12' cy='12' r='3'/></svg>`,
    pelanggan:  `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'/><circle cx='9' cy='7' r='4'/><polyline points='16 11 18 13 22 9'/></svg>`,
    'all-orders': `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><rect x='8' y='2' width='8' height='4' rx='1'/><path d='M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2'/><path d='M12 11h4'/><path d='M12 16h4'/><path d='M8 11h.01'/><path d='M8 16h.01'/></svg>`,
    'qc-transfer': `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z'/><path d='m9 12 2 2 4-4'/></svg>`,
    story:      `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M12 2a10 10 0 0 1 7.38 16.75'/><path d='M12 22a10 10 0 0 1-7.38-16.75' stroke-dasharray='2 3'/><circle cx='12' cy='12' r='4'/></svg>`,
    'followup-pelanggan': `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9'/><path d='M10.3 21a1.94 1.94 0 0 0 3.4 0'/><path d='m15 3 2 2-2 2'/></svg>`,
  };
  const nav = [
    ['analytics',  'analytics.html',  'Ringkasan'],
    ['dashboard',  'dashboard.html',  'Percakapan'],
    ['customers',  'customers.html',  'Customer'],
    ['all-orders', 'all-orders.html', 'All Order'],
    ['qc-transfer','qc-transfer.html','QC Transfer'],
    ['followup',   'followup.html',   'Follow-up'],
    ['pelanggan',  'pelanggan.html',  'Pelanggan'],
    ['story',      'story.html',      'Story Pelanggan'],
    ['followup-pelanggan', 'followup-pelanggan.html', 'FU Pelanggan'],
    ['pipeline',        'pipeline.html',        'Pipeline FU'],
    ['pipeline-pelanggan', 'pipeline-pelanggan.html', 'Pipeline Pelanggan'],
    ['pipeline-undell', 'pipeline-undell.html', 'Pipeline Undell'],
    ['cases',      'cases.html',      'Cases'],
    ['contacts',   'contacts.html',   'Kontak'],
    ['aiinsights', 'aiinsights.html', 'AI Insights'],
    ['broadcast',  'broadcast.html',  'Broadcast'],
    ['products',   'products.html',   'Katalog & SOP'],
  ];

  const user = getUser();
  const nama = user?.nama_toko || user?.username || 'User';
  const inisial = nama.split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);

  const navHtml = nav.map(([key, href, label]) => {
    const active = key === activePage ? ' active' : '';
    // Badge untuk Percakapan (unread) dan Pipeline FU (pending hari ini)
    const badgeHtml = key === 'dashboard'
      ? `<span class="sbadge" id="unread-badge" style="display:none">0</span>`
      : key === 'pipeline'
      ? `<span class="sbadge" id="pipeline-badge" style="display:none;background:#f59e0b">0</span>`
      : key === 'qc-transfer'
      ? `<span class="sbadge" id="qc-badge" style="display:none;background:#ef4444">0</span>`
      : '';
    return `<a class="sb-item${active}" href="${href}"><span class="si">${SVG[key]}</span> ${label}${badgeHtml}</a>`;
  }).join('\n    ');

  const html = `
<div class="sb-brand">
  <img src="img/logo-adsy.png" style="width:32px;height:32px;border-radius:8px;object-fit:cover;flex-shrink:0" onerror="this.style.display='none';this.nextElementSibling.style.display='flex'">
  <div class="sb-logo" style="display:none">CRM</div>
  <div>
    <div class="sb-title">AI CRM Adsy</div>
    <div class="sb-subtitle">Follow-up Engine</div>
  </div>
</div>
<div class="bot-online" id="sb-bot-status" style="color:#64748b">⏳ Mengecek...</div>
<div class="sb-nav">
    ${navHtml}
    <div class="sb-divider"></div>
    <div class="sb-section">Akun</div>
    <a class="sb-item${'settings' === activePage ? ' active' : ''}" href="settings.html"><span class="si">${SVG.settings}</span> Pengaturan</a>
    <a class="sb-item${'tiktok-import' === activePage ? ' active' : ''}" href="tiktok-import.html"><span class="si">${SVG['tiktok-import']}</span> Import TikTok</a>
</div>
<div class="sb-user">
  <div class="sb-avatar" id="sb-av">${inisial}</div>
  <div style="flex:1;min-width:0">
    <div style="font-size:12px;font-weight:500;color:#e2e8f0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" id="sb-name">${nama}</div>
    <button style="font-size:11px;color:#475569;border:none;background:none;cursor:pointer;padding:0" onclick="logout()">Logout</button>
  </div>
</div>`;

  // Inject ke #sidebar (atau return HTML kalau tidak ada element)
  const el = document.getElementById('sidebar') || document.getElementById('sidebar-container');
  if (el) {
    el.innerHTML = html;
    // Load prod-switcher setelah sidebar ter-render
    if (typeof window.__loadProdSwitcher === 'function') window.__loadProdSwitcher();
    // Load badge counts + bot status setelah sidebar ter-render
    setTimeout(loadSidebarBadges, 300);
    setTimeout(checkBotStatus, 500);
  }
  return html;
}

/* ── loadSidebarBadges: isi badge angka di sidebar dari semua halaman ── */
async function loadSidebarBadges() {
  const user = getUser();
  if (!user) return;

  // Tunggu config siap
  if (!window.__SB_URL) await initConfig();
  if (!window.__SB_URL) return;

  const userId = user.id;
  const today  = new Date().toISOString().slice(0, 10);
  const prodId = window.__activeProductFilter;
  const prodQ  = prodId ? `&or=(product_id.eq.${prodId},product_id.is.null)` : '';

  try {
    const [convs, fuToday] = await Promise.all([
      sbGet('conversations', `user_id=eq.${userId}&status=eq.baru&select=id`).catch(() => []),
      sbGet('followup_schedule', `user_id=eq.${userId}&scheduled_date=eq.${today}&status=eq.pending${prodQ}&select=id`).catch(() => []),
    ]);

    const unread = convs.length;
    const fuCount = fuToday.length;

    const unreadBadge   = document.getElementById('unread-badge');
    const pipelineBadge = document.getElementById('pipeline-badge');

    if (unreadBadge) { unreadBadge.textContent = unread; unreadBadge.style.display = unread ? '' : 'none'; }
    if (pipelineBadge) { pipelineBadge.textContent = fuCount; pipelineBadge.style.display = fuCount ? '' : 'none'; }

    // QC Transfer: bukti TF yang perlu dicek (kolom qc_status baru ada setelah SQL QC dijalankan)
    const qcBadge = document.getElementById('qc-badge');
    if (qcBadge) {
      const qc = await sbGet('repeat_orders', `user_id=eq.${userId}&qc_status=eq.perlu_cek&select=id`).catch(() => []);
      qcBadge.textContent = qc.length;
      qcBadge.style.display = qc.length ? '' : 'none';
    }
  } catch(e) {}
}
