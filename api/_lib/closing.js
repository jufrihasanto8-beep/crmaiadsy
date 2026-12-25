/**
 * CRM Closing Detection & Insights
 * - detectCloseIntent: detect buy-intent signals in customer messages
 * - detectObjeksi: classify customer objections
 * - loadClosingInsights: load learned patterns from closing_insights table (1hr cache)
 * - learnResponseTime: track customer reply times for optimal FU scheduling
 */

const { sbGet, sbPatch } = require('./helpers');

/* ── DETEKSI SINYAL KUAT INTENT BELI ─────────────────────── */
function detectCloseIntent(msg) {
  if (!msg || msg.length < 3) return false;
  const m = msg.toLowerCase();
  // Tanya harga
  if (/\b(berapa\s+(harga|harganya)|harga(nya)?\s+(berapa|kalau|kalo)|beli\s+\d|mau\s+beli\s+\d|kalau\s+beli|kalo\s+beli)\b/.test(m)) return true;
  // Tanya ongkir
  if (/\b(ongkir|ongkos\s+kirim|biaya\s+kirim|biaya\s+pengiriman|gratis\s+ongkir)\b/.test(m)) return true;
  // Tanya promo / bonus / diskon
  if (/\b(promo|bonus|diskon|potongan|cashback|gratis|free\s+ongkir|ada\s+promo|ada\s+bonus|ada\s+diskon)\b/.test(m)) return true;
  return false;
}

/* ── DETEKSI OBJEKSI CLOSING ──────────────────────────────── */
function detectObjeksi(msg) {
  if (!msg || msg.length < 3) return null;
  const m = msg.toLowerCase();
  if (/\b(mahal|kemahalan|harganya|terlalu mahal|kurang budget|ga ada budget|belum ada budget|murah(in)?|diskon|nego)\b/.test(m)) return 'harga';
  if (/\b(marketplace|shopee|tokopedia|lazada|tiktok shop|olshop|online shop|di toko)\b/.test(m)) return 'marketplace';
  if (/\b(pikir.pikir|pikirin|nanti aja|nanti dulu|besok aja|kapan.kapan|lain kali|belum butuh|belum perlu|belum mau|entar|tar dulu)\b/.test(m)) return 'nanti';
  if (/\b(ga jadi|gak jadi|enggak jadi|tidak jadi|cancel|batal(in)?|ga mau|gak mau|tidak mau|udah ga|ogah)\b/.test(m)) return 'cancel';
  return null;
}

/* ── CLOSING INSIGHTS CACHE ──────────────────────────────── */
const _insightsCache = new Map(); // userId → { data, loadedAt }
const INSIGHTS_TTL_MS = 60 * 60 * 1000; // refresh tiap 1 jam

async function loadClosingInsights(userId) {
  const cached = _insightsCache.get(userId);
  if (cached && (Date.now() - cached.loadedAt) < INSIGHTS_TTL_MS) {
    return cached.data;
  }

  // Ambil top insights dari DB: objeksi + closing signal, sort by frequency desc
  const rows = await sbGet('closing_insights',
    `?user_id=eq.${userId}&order=frequency.desc&limit=20`
  ).catch(() => []);

  if (!rows.length) {
    _insightsCache.set(userId, { data: null, loadedAt: Date.now() });
    return null;
  }

  const objections = rows.filter(r => r.type === 'objection');
  const signals    = rows.filter(r => r.type === 'closing_signal');
  const patterns   = rows.filter(r => r.type === 'success_pattern');

  let ctx = '\n\nPOLA CLOSING DARI DATA NYATA (dipelajari dari percakapan sebelumnya):';

  if (objections.length) {
    ctx += '\n\n📌 Objeksi yang sering muncul + cara mengatasinya:';
    for (const obj of objections.slice(0, 6)) {
      ctx += `\n• [${obj.label}]`;
      if (obj.example_trigger) ctx += ` — Customer biasanya bilang: "${obj.example_trigger.slice(0, 100)}"`;
      if (obj.successful_response) ctx += `\n  → Respons efektif: "${obj.successful_response.slice(0, 200)}"`;
      if (obj.why_it_works) ctx += `\n  → Kenapa efektif: ${obj.why_it_works.slice(0, 150)}`;
    }
  }

  if (signals.length) {
    ctx += '\n\n🎯 Sinyal customer mau closing — bertindak cepat:';
    for (const sig of signals.slice(0, 4)) {
      ctx += `\n• ${sig.label}`;
      if (sig.example_trigger) ctx += ` (contoh: "${sig.example_trigger.slice(0, 80)}")`;
      if (sig.successful_response) ctx += ` → ${sig.successful_response.slice(0, 150)}`;
    }
  }

  if (patterns.length) {
    ctx += '\n\n✅ Pola komunikasi yang terbukti berhasil:';
    for (const pat of patterns.slice(0, 3)) {
      ctx += `\n• ${pat.label}`;
      if (pat.successful_response) ctx += `: ${pat.successful_response.slice(0, 150)}`;
    }
  }

  ctx += '\n\nGunakan pola-pola di atas secara natural saat situasinya sesuai. JANGAN hafalkan kata per kata — sesuaikan dengan konteks percakapan.';

  _insightsCache.set(userId, { data: ctx, loadedAt: Date.now() });
  return ctx;
}

/* ── SMART TIMING — LEARN RESPONSE TIME ──────────────────── */
async function learnResponseTime(conversation, customerId) {
  // Customer membalas → counter "tidak balas" di-reset di SEMUA percakapan.
  // Dulu hanya percakapan bersumber 'fu': FU yang menempel ke percakapan lama
  // (inbound/form/ctwa) tidak pernah me-reset → customer aktif dicap tidak_responsif.
  // Jam balas tetap hanya dipelajari kalau percakapan ini memang sedang dibalas dari FU.
  const dariFU = conversation.sumber === 'fu' || !!conversation.state?.fu_sent_at;
  if (!dariFU) {
    const rows = await sbGet('customers', `?id=eq.${customerId}&select=fu_no_reply_count,fu_status`);
    const c = rows[0];
    if (!c) return;
    const upd = {};
    if (c.fu_no_reply_count) upd.fu_no_reply_count = 0;
    if (c.fu_status === 'tidak_responsif') upd.fu_status = 'aktif';
    if (Object.keys(upd).length) await sbPatch('customers', `?id=eq.${customerId}`, upd).catch(() => {});
    return;
  }

  // Jam sekarang dalam WIB (float, e.g. 11.83 = 11:50)
  const now = new Date();
  const wibHour = ((now.getUTCHours() + 7) % 24) + (now.getUTCMinutes() / 60);

  // Ambil data customer saat ini
  const custs = await sbGet('customers', `?id=eq.${customerId}&select=response_hours,response_count,optimal_send_hour,fu_no_reply_count,fu_status`);
  if (!custs.length) return;
  const cust = custs[0];

  const responseHours = Array.isArray(cust.response_hours) ? cust.response_hours : [];
  responseHours.push(wibHour);

  // Simpan max 20 data terakhir
  if (responseHours.length > 20) responseHours.splice(0, responseHours.length - 20);

  const count = (cust.response_count || 0) + 1;

  // Hitung optimal jam kirim = rolling avg jam balas - 10 menit
  const avg = responseHours.reduce((a, b) => a + b, 0) / responseHours.length;
  const optimalHour = Math.round(Math.max(0, avg - (10 / 60)) * 100) / 100;

  // Customer balas → reset no-reply counter, aktifkan lagi kalau sempat di-label tidak_responsif
  const shouldReactivate = cust.fu_status === 'tidak_responsif';
  const updates = {
    response_hours:    responseHours,
    response_count:    count,
    optimal_send_hour: optimalHour,
    fu_no_reply_count: 0,
  };
  if (shouldReactivate) {
    updates.fu_status = 'aktif';
    console.log(`[fu-label] Customer ${customerId} balas FU → reaktivasi dari tidak_responsif`);
  }

  await sbPatch('customers', `?id=eq.${customerId}`, updates).catch(() => {});
}

module.exports = {
  detectCloseIntent,
  detectObjeksi,
  loadClosingInsights,
  learnResponseTime,
};
