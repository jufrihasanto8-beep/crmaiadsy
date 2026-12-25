// api/followup-sender.js — cron job: kirim FU otomatis tiap 5 menit
// Setup cron VPS: */5 * * * * node followup-sender.js
//
// Anti-ban features:
// 1. Smart timing     — tiap customer punya jam kirim optimal (belajar dari response, aktif dari bales pertama)
// 2. Spread window    — tiap customer dapat slot menit random → tidak barengan
// 3. AI auto-vary     — Claude Haiku rephrase template → tiap pesan unik, tidak mirip
// 4. Random delay     — 5-15 detik antar kirim → tidak kelihatan bot
// 5. Per-product rate — adaptive: queue>60→3, 21-60→2, ≤20→1 per produk per 5 menit → tidak blasting massal
// 6. Auto-label       — customer yang tidak balas 3x FU → label tidak_responsif, di-skip otomatis

const SB_URL      = process.env.SUPABASE_URL;
const SB_KEY      = process.env.SUPABASE_SERVICE_KEY;
const BAILEYS     = process.env.BAILEYS_URL;
const SECRET      = process.env.WEBHOOK_SECRET;
const CRON_SECRET = process.env.CRON_SECRET;
const { phoneInFilter } = require('./_lib/phone');

const DEFAULT_SEND_HOUR  = 9;   // jam 9 WIB default kalau belum ada history balas
const SPREAD_WINDOW_H    = 12;  // spread dalam 12 jam dari jam target (9 pagi - 9 malam)
const DELAY_MIN_MS       = 5000;  // delay min antar pesan (5 detik)
const DELAY_MAX_MS       = 15000; // delay max antar pesan (15 detik)
const MAX_NO_REPLY       = 3;   // maks FU berturut-turut tanpa balas → auto tidak_responsif

// Pesan INFO (status pengiriman) tidak minta balasan → tidak dihitung "nggak dibalas",
// dan tetap dikirim walau customer berlabel tidak_responsif.
const INFO_TIPES = new Set(['sebelum_deliv', 'event_otw', 'event_sampai']);
// Dedup kirim: rule yang sama ke customer + produk yang sama tidak dikirim ulang dalam jendela ini.
// Dulu dedup-nya permanen → reorder cuma jalan sekali seumur hidup customer.
const DEDUP_WINDOW_DAYS         = 7;
const DEDUP_WINDOW_REORDER_DAYS = 14;

function isInfoRule(rule) { return INFO_TIPES.has(rule?.tipe); }

// Percakapan untuk dicatat: utamakan percakapan produk jadwal ini (1 customer bisa
// beli beberapa produk; chat tiap produk terpisah di inbox), lalu percakapan lain.
async function cariPercakapan(s) {
  const base = `user_id=eq.${s.user_id}&customer_id=eq.${s.customer_id}&status=neq.selesai&order=last_msg_at.desc.nullslast&limit=1`;
  if (s.product_id) {
    const c = await sb('conversations', `${base}&product_id=eq.${s.product_id}`).catch(() => []);
    if (c.length) return c;
  }
  return sb('conversations', base);
}

const ORDER_SEL = 'select=id,produk,product_id,nomer_resi,ekspedisi,status_resi,alamat,jumlah_cod,qty,jumlah_produk';

/**
 * Order yang dibaca untuk isi pesan ({resi}, {produk}, {total_cod}, ...).
 * Urutan: order yang ditempel ke jadwal (kolom order_id, atau id di dedup_key) →
 * kalau jadwal lama tidak punya: order terbaru nomor ini untuk produk jadwal →
 * order terbaru nomor ini. Nomor dicari dalam format 62xxx DAN 0xxx (data lama).
 */
async function orderUntukJadwal(s, customer, { repeatTable = false } = {}) {
  const ambil = async (q) => (await sb('orders', `${q}&${ORDER_SEL}`).catch(() => []))[0] || null;

  if (s.order_id) {
    const o = await ambil(`id=eq.${encodeURIComponent(s.order_id)}`);
    if (o) return o;
  }
  const idDariKey = orderIdFromDedup(s.dedup_key);
  if (idDariKey) {
    if (!repeatTable) {
      const o = await ambil(`id=eq.${encodeURIComponent(idDariKey)}`);
      if (o) return o;
    } else {
      // Jadwal pelanggan: id di dedup_key = repeat_orders.id → cari order dengan resi yang sama
      const ro = (await sb('repeat_orders',
        `id=eq.${encodeURIComponent(idDariKey)}&select=nomer_resi,product_nama,qty,total_harga,bayar,ekspedisi,alamat`
      ).catch(() => []))[0];
      if (ro?.nomer_resi) {
        const o = await ambil(`nomer_resi=eq.${encodeURIComponent(ro.nomer_resi)}&user_id=eq.${s.user_id}&limit=1`);
        if (o) return o;
      }
      if (ro) {
        return {
          produk: ro.product_nama || null, nomer_resi: ro.nomer_resi || null, ekspedisi: ro.ekspedisi || null,
          status_resi: null, alamat: typeof ro.alamat === 'string' ? ro.alamat : null,
          jumlah_cod: ro.bayar === 'cod' ? ro.total_harga : null, qty: ro.qty || 1, jumlah_produk: ro.qty || 1,
        };
      }
    }
  }
  if (!customer?.wa_number) return null;
  const hp = phoneInFilter('nomer_hp', customer.wa_number);
  if (s.product_id) {
    const o = await ambil(`${hp}&user_id=eq.${s.user_id}&product_id=eq.${s.product_id}&order=created_at.desc&limit=1`);
    if (o) return o;
  }
  return ambil(`${hp}&user_id=eq.${s.user_id}&order=created_at.desc&limit=1`);
}
function isReorderRule(rule, ruleNama) { return rule?.tipe === 'reorder' || ruleNama === 'reorder_auto'; }

// dedup_key format baru: "<customer>:<rule>:<produk>:o:<order_id>" → ambil order_id-nya
function orderIdFromDedup(dk) {
  if (!dk || typeof dk !== 'string') return null;
  const i = dk.lastIndexOf(':o:');
  return i >= 0 ? dk.slice(i + 3) || null : null;
}

// Set key "customer__rule__produk" yang sudah terkirim dalam jendela dedup (per tipe)
async function loadRecentSent(table) {
  const since = new Date(Date.now() - DEDUP_WINDOW_REORDER_DAYS * 86400000).toISOString();
  const rows = await sbAll(table,
    `status=eq.sent&sent_at=gte.${encodeURIComponent(since)}&select=customer_id,rule_nama,product_id,sent_at&order=id.asc`
  ).catch(() => []);
  const map = new Map(); // key → sent_at terbaru (ms)
  for (const e of rows) {
    const k = `${e.customer_id}__${e.rule_nama}__${e.product_id || ''}`;
    const t = new Date(e.sent_at).getTime();
    if (!map.has(k) || map.get(k) < t) map.set(k, t);
  }
  return map;
}

function sentRecently(recentMap, key, isReorder) {
  const t = recentMap.get(key);
  if (!t) return false;
  const windowMs = (isReorder ? DEDUP_WINDOW_REORDER_DAYS : DEDUP_WINDOW_DAYS) * 86400000;
  return Date.now() - t < windowMs;
}

// Per-product adaptive rate: setiap 10 order = +1 customer per 5 menit, max 3
// 1-10  order → 1 per run
// 11-20 order → 2 per run
// 21+   order → 3 per run
function maxPerProduct(queueSize) {
  return Math.min(Math.ceil(queueSize / 10), 3);
}

async function sb(table, params = '', opts = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}${params ? '?' + params : ''}`, {
    method: opts.method || 'GET',
    headers: {
      apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`,
      'Content-Type': 'application/json',
      Prefer: opts.prefer || (opts.method === 'POST' ? 'return=representation' : 'return=minimal')
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const text = await r.text();
  if (!r.ok) throw new Error(text);
  try { return JSON.parse(text); } catch { return text; }
}

// Supabase maksimal 1000 baris per request → ambil per halaman
async function sbAll(table, params = '') {
  let all = [];
  for (let page = 0; page < 200; page++) {
    const rows = await sb(table, `${params}&limit=1000&offset=${page * 1000}`);
    if (!Array.isArray(rows)) return rows;
    all = all.concat(rows);
    if (rows.length < 1000) break;
  }
  return all;
}

async function sendWA(sessionId, to, text, imageUrl = null) {
  const r = await fetch(`${BAILEYS}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: SECRET,
      session_id: sessionId,
      wa_number: to,
      message: imageUrl ? undefined : (text || ''),
      image_url: imageUrl || undefined,
      caption: imageUrl ? (text || undefined) : undefined,
    }),
    signal: AbortSignal.timeout(30000)
  });
  const d = await r.json();
  if (!d.success && !d.ok) throw new Error(d.error || 'WA send failed');
  return d;
}

const ANTHROPIC_BASE = 'https://api.anthropic.com';
const PROVIDER_BASE  = { mwapi: 'https://api.mwapi.dev', fableai: 'https://api.fableaiapi.com' };

// Cache user AI config per request (di-reset tiap invocation)
let _userAICache = {};

async function getUserAIConfig(userId) {
  if (_userAICache[userId]) return _userAICache[userId];
  const rows = await sb('users', `id=eq.${userId}&select=anthropic_key,ai_api_key,ai_provider,ai_global_override`);
  const u = rows[0] || {};
  _userAICache[userId] = {
    key: u.ai_api_key || u.anthropic_key || process.env.ANTHROPIC_KEY,
    provider: u.ai_provider || null,
    base: PROVIDER_BASE[u.ai_provider] || ANTHROPIC_BASE,
    override: !!u.ai_global_override,
  };
  return _userAICache[userId];
}

async function getAnthropicKey(userId) {
  const cfg = await getUserAIConfig(userId);
  return cfg.key;
}

function resolveAIBase(product, userCfg) {
  // Kalau user global override ON → pakai user settings
  if (userCfg?.override && userCfg?.key) return userCfg.base;
  // Kalau produk punya provider sendiri → pakai produk
  if (product?.ai_provider) return PROVIDER_BASE[product.ai_provider] || ANTHROPIC_BASE;
  // Fallback ke user settings
  if (userCfg) return userCfg.base;
  return ANTHROPIC_BASE;
}

// AI auto-vary: rephrase pesan supaya tiap customer dapat kalimat unik
async function rephraseWithAI(text, apiKey, baseUrl) {
  if (!apiKey || !text) return text;
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey, baseURL: baseUrl || ANTHROPIC_BASE });
    const msg = await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 200,
      system: 'Kamu adalah asisten yang menulis ulang pesan WhatsApp. Tugasmu hanya menulis ulang pesan yang diberikan dengan kalimat yang sedikit berbeda tapi makna dan informasinya tetap sama persis. Jangan tambah atau kurangi informasi apapun. Jangan ubah nama, nomor, resi, atau data spesifik. Balas HANYA dengan teks pesan barunya saja, tanpa penjelasan, tanpa tanda kutip.',
      messages: [{
        role: 'user',
        content: `Tulis ulang pesan WA ini:\n\n${text}`
      }]
    });
    return msg.content[0].text.trim();
  } catch(e) {
    return text;
  }
}

// Re-engagement: ubah pesan menjadi versi yang memancing balasan
// Untuk customer yang sudah beberapa kali tidak membalas FU
async function reEngageWithAI(text, customer, noReplyCount, apiKey, baseUrl) {
  if (!apiKey) return text;
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey, baseURL: baseUrl || ANTHROPIC_BASE });

    // Pilih strategi berdasarkan sudah berapa kali tidak balas
    const strategies = [
      'Ubah menjadi pertanyaan singkat yang mudah dijawab (1-2 kata cukup). Contoh: tanya kabar produk dengan "Masih oke Kak?" atau "Gimana produknya Kak?"',
      'Buat sangat casual dan personal, seolah teman lama yang menyapa. Max 1 kalimat + 1 pertanyaan pendek.',
      'Mulai dengan pengakuan tidak enak ganggu, lalu sampaikan inti pesan dalam 1 kalimat saja. Buat terasa manusiawi.',
    ];
    const strategy = strategies[Math.min(noReplyCount - MAX_NO_REPLY, strategies.length - 1)];

    const msg = await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 150,
      system: `Kamu menulis ulang pesan WhatsApp untuk customer yang sudah ${noReplyCount}x tidak membalas pesan sebelumnya. Tujuan: buat pesan yang lebih mungkin dibalas. ${strategy} Jangan ubah nama atau data spesifik. Balas HANYA teks pesannya.`,
      messages: [{
        role: 'user',
        content: `Customer: ${customer.nama || 'Kak'}, produk: ${customer.produk_jadwal || customer.produk || 'produk'}.\n\nPesan asli:\n${text}\n\nTulis versi re-engagement-nya:`
      }]
    });
    return msg.content[0].text.trim();
  } catch(e) {
    return text;
  }
}

async function generatePesan(rule, customer, order, apiKey, reEngage = false, baseUrl = null) {
  const hari = rule.hari_sebelum_deliv ?? rule.hari_setelah_delivered ?? '';
  const templates = rule.templates || [];

  if (templates.length) {
    const tmpl      = templates[Math.floor(Math.random() * templates.length)];
    const rawText   = (typeof tmpl === 'object' && tmpl) ? (tmpl.text || '') : (tmpl || '');
    const image_url = (typeof tmpl === 'object' && tmpl) ? (tmpl.image_url || null) : null;

    // Rephrase dulu sebelum isi variabel — supaya AI tidak mangle nilai spesifik seperti Rp{total_cod}
    let rephrased;
    if (reEngage && rawText.length > 20) {
      rephrased = await reEngageWithAI(rawText, { ...customer, produk_jadwal: order?.produk }, customer.fu_no_reply_count || MAX_NO_REPLY, apiKey, baseUrl);
    } else if (rawText.length > 20) {
      rephrased = await rephraseWithAI(rawText, apiKey, baseUrl);
    } else {
      rephrased = rawText;
    }

    // Isi variabel setelah rephrase
    const text = rephrased
      .replace(/{nama}/g,        customer.nama         || 'Kak')
      .replace(/{produk}/g,      order?.produk || customer.produk || 'produk')
      .replace(/{hari}/g,        hari)
      .replace(/{resi}/g,        order?.nomer_resi     || '-')
      .replace(/{ekspedisi}/g,   order?.ekspedisi      || '-')
      .replace(/{status_resi}/g, order?.status_resi    || '-')
      .replace(/{alamat}/g,      order?.alamat         || '-')
      .replace(/{total_cod}/g,   order?.jumlah_cod ? `Rp${Number(order.jumlah_cod).toLocaleString('id-ID')}` : '-')
      .replace(/{qty}/g,         order?.qty || order?.jumlah_produk || '1');

    return { text, image_url };
  }

  // Fallback: AI generate full
  if (!apiKey) return null;
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey, baseURL: baseUrl || ANTHROPIC_BASE });

  const prompt = reEngage
    ? `Buat 1 pesan WA singkat yang memancing balasan untuk customer ${customer.nama || 'Kak'} yang beli ${order?.produk || customer.produk || 'produk'} — dia sudah ${customer.fu_no_reply_count || MAX_NO_REPLY}x tidak balas pesan sebelumnya. Ini pesan reorder reminder. Buat pertanyaan yang mudah dijawab, max 2 kalimat. Balas hanya teks pesannya.`
    : `Buat 1 pesan follow-up WA singkat (max 2 kalimat) untuk customer ${customer.nama || 'Kak'} yang beli ${order?.produk || customer.produk || 'produk'}, ini hari ke-${rule.hari_setelah_delivered} setelah barang diterima. Balas hanya teks pesannya.`;

  const msg = await client.messages.create({
    model: 'claude-haiku-5-5',
    max_tokens: 150,
    messages: [{ role: 'user', content: prompt }]
  });
  return { text: msg.content[0].text.trim(), image_url: null };
}

function nowWIBHour() {
  const now = new Date();
  return ((now.getUTCHours() + 7) % 24) + (now.getUTCMinutes() / 60);
}

// Assign slot menit random untuk customer baru (0 s/d SPREAD_WINDOW_H*60 menit)
// Disimpan di DB supaya konsisten tiap hari
function getSpreadSlot(customer) {
  if (customer.send_minute_slot != null) return customer.send_minute_slot;
  // Belum ada → assign random, akan disimpan saat update customer
  return Math.floor(Math.random() * SPREAD_WINDOW_H * 60);
}

function shouldSendNow(schedule, customer) {
  const currentHour = nowWIBHour();
  // Jangan kirim di luar jam 07:00–21:00 WIB
  if (currentHour < 7 || currentHour >= 21) return false;

  // Kalau jadwal punya send_after → pakai itu (sistem baru, lebih akurat)
  if (schedule.send_after) {
    return new Date() >= new Date(schedule.send_after);
  }

  // Tanpa send_after → pakai jam optimal customer + slot acak.
  // Dulu jam kirim = jam optimal + slot (0–12 jam) tanpa batas: kalau hasilnya ≥ 21.00
  // jadwal tidak pernah lolos lalu dibuang sebagai kadaluarsa. Sekarang slot disebar
  // HANYA di sisa jendela kirim hari itu (jam optimal s/d 20.30 WIB).
  return currentHour >= sendHourFor(customer);
}

const SEND_WINDOW_START = 7;     // 07.00 WIB
const SEND_WINDOW_LAST  = 20.5;  // slot terakhir 20.30 WIB (kirim berhenti 21.00)

function sendHourFor(customer) {
  const raw = customer.optimal_send_hour != null ? Number(customer.optimal_send_hour) : DEFAULT_SEND_HOUR;
  const target = Math.min(Math.max(Number.isFinite(raw) ? raw : DEFAULT_SEND_HOUR, SEND_WINDOW_START), SEND_WINDOW_LAST);
  const slot = getSpreadSlot(customer);                    // 0 .. SPREAD_WINDOW_H*60 menit
  const frac = Math.min(Math.max(slot / (SPREAD_WINDOW_H * 60), 0), 1);
  return target + frac * (SEND_WINDOW_LAST - target);
}

// Kunci jadwal sebelum kirim: hanya 1 runner (Vercel cron / VPS / klik manual) yang
// berhasil ubah pending → sent. Runner lain dapat 0 baris → lewati, jadi tidak dobel kirim.
// Kalau kirim gagal, blok catch mengubah status jadi 'failed'.
async function claimSchedule(table, id) {
  const rows = await sb(table, `id=eq.${id}&status=eq.pending`, {
    method: 'PATCH', prefer: 'return=representation',
    body: { status: 'sent', sent_at: new Date().toISOString() }
  });
  return Array.isArray(rows) && rows.length > 0;
}

// Vercel Cron memanggil GET dengan header Authorization: Bearer <CRON_SECRET>;
// VPS / manual pakai POST + header x-cron-secret.
function isAuthorized(req) {
  if (!CRON_SECRET) return false;
  const auth = req.headers['authorization'] || '';
  return req.headers['x-cron-secret'] === CRON_SECRET || auth === `Bearer ${CRON_SECRET}`;
}

function randomDelay() {
  const ms = Math.floor(Math.random() * (DELAY_MAX_MS - DELAY_MIN_MS + 1)) + DELAY_MIN_MS;
  return new Promise(r => setTimeout(r, ms));
}

module.exports = async function handler(req, res) {
  // Guard: env vars wajib
  if (!BAILEYS || !SB_URL || !SB_KEY) {
    return res.status(500).json({ error: 'Missing env vars (BAILEYS_URL, SUPABASE_URL, or SUPABASE_SERVICE_KEY)' });
  }

  _userAICache = {}; // Reset cache tiap invocation
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).end();
  req.query = req.query || {};

  // ── MODE CLOSING FU ─────────────────────────────────────────
  if (req.query.mode === 'closing') {
    return handleClosingFU(req, res);
  }

  const today     = new Date().toISOString().slice(0, 10);
  const staleCutoff = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const forceMode = req.query.force === 'true' || req.body?.force === true;
  const results   = { sent: 0, failed: 0, skipped: 0, skipped_timing: 0, details: [], force: forceMode };

  try {
    // Reorder otomatis via products.templates_reorder — dedup_key mencegah duplikasi

    const schedules = await sb('followup_schedule',
      `scheduled_date=lte.${today}&status=eq.pending` +
      `&select=*,send_after,customers(nama,wa_number,produk,product_id,optimal_send_hour,response_count,send_minute_slot,fu_status,fu_no_reply_count,fu_sent_count)` +
      `,followup_rules(nama,templates,hari_setelah_delivered,hari_sebelum_deliv,buffer_reorder_hari,tipe)` +
      `,products(templates_reorder,wa_session_id,ai_provider,ai_api_key)&limit=5000`);

    if (!schedules.length) {
      return res.json({ ...results, message: 'Tidak ada jadwal hari ini' });
    }

    // Dedup: 1 customer + 1 rule_nama + produk tidak dikirim 2x dalam jendela dedup.
    // Bukan permanen lagi → siklus reorder berikutnya (order baru) tetap bisa jalan.
    const recentSent = await loadRecentSent('followup_schedule');
    const batchSeen = new Set();
    const toSkipDedup = [];
    for (const s of schedules) {
      const k = `${s.customer_id}__${s.rule_nama}__${s.product_id || ''}`;
      const reorder = s.rule_nama === 'reorder_auto' || s.followup_rules?.tipe === 'reorder';
      if (batchSeen.has(k) || sentRecently(recentSent, k, reorder)) {
        toSkipDedup.push(s);
        continue;
      }
      batchSeen.add(k);
    }
    for (const s of toSkipDedup) {
      await sb('followup_schedule', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
      results.skipped++;
    }
    const activeSchedules = schedules.filter(s => !toSkipDedup.find(d => d.id === s.id));

    // Shuffle supaya tiap run tidak selalu customer yang sama duluan
    const shuffled = activeSchedules.sort(() => Math.random() - 0.5);

    // Per-product queue count (untuk adaptive rate)
    const productQueueCount = {};
    for (const s of activeSchedules) {
      const pid = s.product_id || 'default';
      productQueueCount[pid] = (productQueueCount[pid] || 0) + 1;
    }
    // Per-product sent counter untuk run ini
    const productSentCount = {};

    for (const s of shuffled) {
      // Per-product rate limit
      const pid = s.product_id || 'default';
      const maxThisProduct = maxPerProduct(productQueueCount[pid] || 0);
      if ((productSentCount[pid] || 0) >= maxThisProduct) continue;

      const customer = s.customers;
      let rule = s.followup_rules || {};
      // reorder_auto: rule_id null → inject templates dari products.templates_reorder
      if (s.rule_nama === 'reorder_auto') {
        if (s.products?.templates_reorder) {
          rule = { nama: 'reorder_auto', tipe: 'reorder', templates: s.products.templates_reorder };
        } else {
          // Tidak ada template reorder di product → skip
          await sb('followup_schedule', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
          results.skipped++;
          continue;
        }
      }

      if (!customer?.wa_number) {
        await sb('followup_schedule', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
        results.skipped++;
        continue;
      }

      // Blacklist: stop permanent (set manual oleh CS)
      if (customer.fu_status === 'blacklist') {
        await sb('followup_schedule', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
        results.skipped++;
        results.details.push({ customer: customer.nama, status: 'skipped', reason: 'blacklist' });
        continue;
      }

      const infoMsg    = isInfoRule(rule);
      const reorderMsg = isReorderRule(rule, s.rule_nama);

      // Tidak responsif: skip FU biasa. Pesan info pengiriman tetap dikirim,
      // dan reminder reorder tetap dikirim (versi re-engagement).
      if (customer.fu_status === 'tidak_responsif' && !forceMode && !infoMsg && !reorderMsg) {
        await sb('followup_schedule', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
        results.skipped++;
        results.details.push({ customer: customer.nama, status: 'skipped', reason: 'tidak_responsif' });
        continue;
      }

      // Cek waktu kirim — pakai send_after kalau ada, fallback ke slot timing
      if (!forceMode && !shouldSendNow(s, customer)) {
        results.skipped_timing++;
        continue;
      }

      try {
        const userAI = await getUserAIConfig(s.user_id);
        const apiKey = userAI.key;

        // Order milik jadwal ini (bukan sekadar order terbaru customer)
        const order = await orderUntukJadwal(s, customer);

        // Jadwal yang sudah lewat >3 hari tidak dikirim lagi (backlog lama waktu cron belum jalan)
        if (s.scheduled_date && s.scheduled_date < staleCutoff) {
          await sb('followup_schedule', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
          results.skipped++;
          results.details.push({ customer: customer.nama, status: 'skipped', reason: 'kadaluarsa' });
          continue;
        }
        // Info OTW tidak relevan lagi kalau paket sudah sampai / retur
        if (rule?.tipe === 'event_otw' && ['SAMPAI', 'RETUR'].includes(order?.status_resi)) {
          await sb('followup_schedule', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
          results.skipped++;
          results.details.push({ customer: customer.nama, status: 'skipped', reason: 'sudah_sampai' });
          continue;
        }
        // Skip rule sebelum_deliv kalau paket sudah SAMPAI — pesan "dalam perjalanan" tidak relevan
        if (rule?.tipe === 'sebelum_deliv' && order?.status_resi === 'SAMPAI') {
          await sb('followup_schedule', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
          results.skipped++;
          results.details.push({ customer: customer.nama, status: 'skipped', reason: 'sudah_sampai' });
          continue;
        }

        const reEngage = customer.fu_status === 'tidak_responsif' && reorderMsg;
        const prodBaseUrl = resolveAIBase(s.products, userAI);
        const hasil = await generatePesan(rule, customer, order, apiKey, reEngage, prodBaseUrl);
        if (!hasil) {
          await sb('followup_schedule', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
          results.skipped++;
          continue;
        }
        const { text: pesan, image_url: pesanImage } = hasil;

        let sessionId = s.user_id;
        const joinedWaSession = s.products?.wa_session_id;
        if (joinedWaSession) {
          sessionId = joinedWaSession;
        } else if (s.product_id || customer.product_id) {
          const lookupPid = s.product_id || customer.product_id;
          const prod = await sb('products', `id=eq.${lookupPid}&select=wa_session_id`);
          sessionId = prod[0]?.wa_session_id || s.user_id;
        }

        if (!(await claimSchedule('followup_schedule', s.id))) {
          results.details.push({ customer: customer.nama, status: 'skipped', reason: 'sudah_diproses_runner_lain' });
          continue;
        }
        await sendWA(sessionId, customer.wa_number, pesan, pesanImage || null);

        // Buat / update conversation
        let convs = await cariPercakapan(s);
        let convId;

        // Context FU untuk diinject ke state conversation — dipakai webhook saat customer balas
        const hariNum = rule.tipe === 'sebelum_deliv' ? rule.hari_sebelum_deliv
          : rule.tipe === 'reorder' ? rule.buffer_reorder_hari
          : rule.hari_setelah_delivered;
        const fuContext = {
          fu_rule_nama: rule.nama || s.rule_nama || null,
          fu_tipe:      rule.tipe || 'setelah_deliv',
          fu_hari:      hariNum ?? null,
          fu_sent_at:   new Date().toISOString(),
        };

        const nowIso = new Date().toISOString();
        if (convs.length) {
          convId = convs[0].id;
          // Merge fu_context ke state yang sudah ada
          const prevState = convs[0].state || {};
          await sb('conversations', `id=eq.${convId}`, {
            method: 'PATCH',
            body: { updated_at: nowIso, last_msg_at: nowIso, state: { ...prevState, ...fuContext } }
          });
        } else {
          const newConv = await sb('conversations', '', {
            method: 'POST',
            body: { user_id: s.user_id, customer_id: s.customer_id, product_id: s.product_id || customer.product_id || null, status: 'baru', sumber: 'fu', state: fuContext, last_msg_at: nowIso }
          });
          convId = newConv[0].id;
        }

        const isiLog = pesanImage ? `[Gambar] ${pesan}` : pesan;
        await sb('conv_messages', '', {
          method: 'POST', prefer: 'return=minimal',
          body: { conversation_id: convId, isi: isiLog, role: 'ai' }
        });

        // Simpan send_minute_slot kalau belum ada
        const slotUpdate = customer.send_minute_slot == null
          ? { send_minute_slot: getSpreadSlot(customer) }
          : {};

        // Hitung counter baru — pesan info (otw/sampai/sebelum diterima) tidak dihitung "nggak dibalas"
        const newNoReplyCount = infoMsg
          ? (customer.fu_no_reply_count || 0)
          : (customer.fu_no_reply_count || 0) + 1;
        const newSentCount    = (customer.fu_sent_count || 0) + 1;
        // Auto-label tidak_responsif kalau sudah MAX_NO_REPLY kali tanpa balas
        const autoStatus = infoMsg
          ? (customer.fu_status === 'tidak_responsif' ? 'tidak_responsif' : 'aktif')
          : (newNoReplyCount >= MAX_NO_REPLY ? 'tidak_responsif' : 'aktif');

        await Promise.all([
          sb('followup_schedule', `id=eq.${s.id}`, {
            method: 'PATCH', body: { status: 'sent', sent_at: new Date().toISOString(), pesan_terkirim: isiLog }
          }),
          sb('customers', `id=eq.${s.customer_id}`, {
            method: 'PATCH', body: {
              last_fu_at:         new Date().toISOString(),
              status:             'fu_aktif',
              fu_status:          autoStatus,
              fu_no_reply_count:  newNoReplyCount,
              fu_sent_count:      newSentCount,
              ...slotUpdate
            }
          })
        ]);

        results.sent++;
        productSentCount[pid] = (productSentCount[pid] || 0) + 1;
        results.details.push({ customer: customer.nama, status: 'sent', product_id: pid });
      } catch(e) {
        await sb('followup_schedule', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'failed' } });
        results.failed++;
        results.details.push({ customer: customer?.nama, status: 'failed', error: e.message });
      }

      // Random delay 5-15 detik antar kirim
      await randomDelay();
    }

    // ── PELANGGAN: proses followup_schedule_pelanggan (repeat customers) ──
    try {
      const pelangganSchedules = await sb('followup_schedule_pelanggan',
        `scheduled_date=lte.${today}&status=eq.pending` +
        `&select=*,send_after,customers(nama,wa_number,produk,product_id,optimal_send_hour,response_count,send_minute_slot,fu_status,fu_no_reply_count,fu_sent_count)` +
        `,followup_rules_pelanggan(nama,templates,hari_setelah_delivered,hari_sebelum_deliv,buffer_reorder_hari,tipe)` +
        `,products(wa_session_id)&limit=5000`);

      if (pelangganSchedules.length) {
        // Dedup pelanggan — jendela waktu, bukan permanen (supaya reorder bisa berulang)
        const pRecentSent = await loadRecentSent('followup_schedule_pelanggan');
        const pSentSet = new Set();

        const pActive = pelangganSchedules.filter(s => {
          const k = `${s.customer_id}__${s.rule_nama}__${s.product_id || ''}`;
          const reorder = s.rule_nama === 'reorder_auto' || s.followup_rules_pelanggan?.tipe === 'reorder';
          if (pSentSet.has(k) || sentRecently(pRecentSent, k, reorder)) {
            sb('followup_schedule_pelanggan', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } }).catch(() => {});
            results.skipped++;
            return false;
          }
          pSentSet.add(k);
          return true;
        });

        const pShuffled = pActive.sort(() => Math.random() - 0.5);
        const pProductSent = {};

        for (const s of pShuffled) {
          const pid = s.product_id || 'default';
          const maxP = maxPerProduct(pActive.filter(x => (x.product_id || 'default') === pid).length);
          if ((pProductSent[pid] || 0) >= maxP) continue;

          const customer = s.customers;
          const rule = s.followup_rules_pelanggan || {};

          if (!customer?.wa_number) {
            await sb('followup_schedule_pelanggan', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
            results.skipped++;
            continue;
          }

          if (customer.fu_status === 'blacklist') {
            await sb('followup_schedule_pelanggan', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
            results.skipped++;
            continue;
          }

          if (!forceMode && !shouldSendNow(s, customer)) {
            results.skipped_timing++;
            continue;
          }

          try {
            const pelUserAI = await getUserAIConfig(s.user_id);
            const apiKey = pelUserAI.key;

            // Order milik jadwal ini (repeat order yang dijadwalkan), bukan sekadar order terbaru
            const order = await orderUntukJadwal(s, customer, { repeatTable: true });

            if (rule?.tipe === 'sebelum_deliv' && order?.status_resi === 'SAMPAI') {
              await sb('followup_schedule_pelanggan', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
              results.skipped++;
              continue;
            }

            const reEngage = customer.fu_status === 'tidak_responsif' && !isInfoRule(rule);
            const pelBaseUrl = resolveAIBase(s.products, pelUserAI);
            const hasil = await generatePesan(rule, customer, order, apiKey, reEngage, pelBaseUrl);
            if (!hasil) {
              await sb('followup_schedule_pelanggan', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'skipped' } });
              results.skipped++;
              continue;
            }
            const { text: pesan, image_url: pesanImage } = hasil;

            let sessionId = s.user_id;
            const joinedWaSession = s.products?.wa_session_id;
            if (joinedWaSession) {
              sessionId = joinedWaSession;
            } else if (s.product_id || customer.product_id) {
              const lookupPid = s.product_id || customer.product_id;
              const prod = await sb('products', `id=eq.${lookupPid}&select=wa_session_id`);
              sessionId = prod[0]?.wa_session_id || s.user_id;
            }

            if (!(await claimSchedule('followup_schedule_pelanggan', s.id))) {
              results.details.push({ customer: customer.nama, status: 'skipped', reason: 'sudah_diproses_runner_lain', source: 'pelanggan' });
              continue;
            }
            await sendWA(sessionId, customer.wa_number, pesan, pesanImage || null);

            // Conversation
            let convs = await cariPercakapan(s);
            let convId;
            const fuContext = {
              fu_rule_nama: rule.nama || s.rule_nama || null,
              fu_tipe:      rule.tipe || 'setelah_deliv',
              fu_hari:      rule.hari_setelah_delivered ?? rule.hari_sebelum_deliv ?? null,
              fu_sent_at:   new Date().toISOString(),
              fu_source:    'pelanggan',
            };
            const nowIso = new Date().toISOString();
            if (convs.length) {
              convId = convs[0].id;
              const prevState = convs[0].state || {};
              await sb('conversations', `id=eq.${convId}`, {
                method: 'PATCH',
                body: { updated_at: nowIso, last_msg_at: nowIso, state: { ...prevState, ...fuContext } }
              });
            } else {
              const newConv = await sb('conversations', '', {
                method: 'POST',
                body: { user_id: s.user_id, customer_id: s.customer_id, product_id: s.product_id || customer.product_id || null, status: 'baru', sumber: 'fu', state: fuContext, last_msg_at: nowIso }
              });
              convId = newConv[0].id;
            }

            const isiLog = pesanImage ? `[Gambar] ${pesan}` : pesan;
            await sb('conv_messages', '', {
              method: 'POST', prefer: 'return=minimal',
              body: { conversation_id: convId, isi: isiLog, role: 'ai' }
            });

            await Promise.all([
              sb('followup_schedule_pelanggan', `id=eq.${s.id}`, {
                method: 'PATCH', body: { status: 'sent', sent_at: new Date().toISOString() }
              }),
              sb('customers', `id=eq.${s.customer_id}`, {
                method: 'PATCH', body: {
                  last_fu_at: new Date().toISOString(),
                  status: 'fu_aktif',
                }
              })
            ]);

            results.sent++;
            pProductSent[pid] = (pProductSent[pid] || 0) + 1;
            results.details.push({ customer: customer.nama, status: 'sent', source: 'pelanggan' });
          } catch(e) {
            await sb('followup_schedule_pelanggan', `id=eq.${s.id}`, { method: 'PATCH', body: { status: 'failed' } });
            results.failed++;
            results.details.push({ customer: customer?.nama, status: 'failed', source: 'pelanggan', error: e.message });
          }

          await randomDelay();
        }
      }
    } catch(e) {
      console.error('[followup-sender] pelanggan error:', e.message);
    }

    return res.json(results);
  } catch(e) {
    return res.status(500).json({ error: e.message, ...results });
  }
}

// Standalone VPS runner — dipanggil langsung: node followup-sender.js [--mode=closing] [--force]
if (typeof process !== 'undefined' && process.argv[1] && process.argv[1].endsWith('followup-sender.js')) {
  const args  = process.argv.slice(2);
  const mode  = (args.find(a => a.startsWith('--mode=')) || '').replace('--mode=', '') || 'followup';
  const force = args.includes('--force');
  const req   = { method: 'POST', query: { mode, force: force ? 'true' : 'false' }, body: { mode, force }, headers: { 'x-cron-secret': process.env.CRON_SECRET || '' } };
  const res   = {
    json:   (data) => { process.stdout.write(JSON.stringify(data) + '\n'); },
    status: (code) => ({ json: (data) => { process.stderr.write(JSON.stringify({ code, ...data }) + '\n'); } }),
  };
  handler(req, res).catch(e => process.stderr.write(JSON.stringify({ error: e.message }) + '\n'));
}

// autoCreateReorderSchedules DIHAPUS — sistem reorder otomatis dimatikan
// Penyebab: bug duplikasi masif (57K jadwal untuk 346 customer), WA kebanned

/* ── CLOSING FU HANDLER ─────────────────────────────────────
   Dipanggil via: POST /api/followup-sender?mode=closing
   Cron VPS: setiap 30 menit
   Logic:
   1. Ambil conversations dengan close_intent_at > 2 jam lalu + close_fu_count < 3
   2. Generate pesan closing via Claude (FU ke-1/2/3 tone berbeda)
   3. Kirim WA + log ke conv_messages + update counter
────────────────────────────────────────────────────────────*/
async function handleClosingFU(req, res) {
  const results = { sent: 0, failed: 0, skipped: 0, details: [] };
  const MAX_FU     = 5;                        // total: 3x hari 1 + 1x hari 2 + 1x hari 3
  const WAIT_MS    = 1 * 60 * 60 * 1000;       // 1 jam antar FU dalam hari yang sama
  const NEXT_DAY_MS = 23 * 60 * 60 * 1000;     // ~23 jam untuk lanjut hari berikutnya

  // Cek jam WIB — jangan kirim di luar 07:00–21:00 WIB
  const wibHour = nowWIBHour();
  if (wibHour < 7 || wibHour >= 21) {
    return res.json({ ...results, message: `Skip closing FU — di luar jam aktif (${Math.floor(wibHour)}:${String(Math.floor((wibHour%1)*60)).padStart(2,'0')} WIB)` });
  }

  try {
    const now        = new Date();
    const cutoffIso  = new Date(now.getTime() - WAIT_MS).toISOString();

    // Ambil conversations dengan close_intent_at sudah > 2 jam + belum 3x FU
    const convs = await sb('conversations',
      `close_intent_at=not.is.null` +
      `&close_intent_at=lte.${encodeURIComponent(cutoffIso)}` +
      `&close_fu_count=lt.${MAX_FU}` +
      `&status=neq.selesai` +
      `&select=id,user_id,customer_id,product_id,close_fu_count,close_intent_at,state` +
      `,customers(nama,wa_number,produk)` +
      `,products(nama,harga,harga_bundling,wa_session_id,persona_cs_nama,diskon_info)` +
      `&limit=30`
    );

    if (!convs.length) return res.json({ ...results, message: 'Tidak ada closing FU hari ini' });

    for (const conv of convs) {
      const customer = conv.customers;
      const product  = conv.products;
      if (!customer?.wa_number) { results.skipped++; continue; }

      const fuCount  = conv.close_fu_count || 0;
      const csNama   = product?.persona_cs_nama || 'Sari';
      const namaProd = product?.nama || customer?.produk || 'produk';
      const namaKak  = customer?.nama || 'Kak';

      // Tone berbeda per FU
      const toneMap = {
        0: `Ini follow-up pertama. Tone: hangat dan penasaran — tanya kenapa belum lanjut, tawarkan bantuan. Jangan terlalu agresif.`,
        1: `Ini follow-up kedua. Tone: lebih personal — sebut nama, tunjukkan kamu masih nunggu. Bisa tawarkan promo/keuntungan kecil kalau ada.`,
        2: `Ini follow-up ketiga (terakhir hari ini). Tone: ringan + sedikit urgensi — bilang "hari ini" tapi tidak memaksa.`,
        3: `Ini follow-up hari kedua. Tone: santai tapi tetap hangat — bilang masih nunggu kabarnya, tanya apakah ada yang bisa dibantu.`,
        4: `Ini follow-up terakhir (hari ketiga). Tone: ringan, tanpa tekanan — bilang ini reminder terakhir, tetap buka pintu kalau customer mau lanjut kapanpun.`,
      };
      const tone = toneMap[fuCount] || toneMap[4];

      try {
        const closingUserAI = await getUserAIConfig(conv.user_id);
        const apiKey = closingUserAI.key;
        const closingBaseUrl = resolveAIBase(product, closingUserAI);
        const { default: Anthropic } = await import('@anthropic-ai/sdk');
        const client = new Anthropic({ apiKey, baseURL: closingBaseUrl });

        const hargaInfo = product?.harga
          ? `Harga: Rp ${Number(product.harga).toLocaleString('id-ID')}`
          : '';
        const promoInfo = product?.diskon_info || '';

        const msg = await client.messages.create({
          model: 'claude-haiku-5-5',
          max_tokens: 200,
          messages: [{
            role: 'user',
            content: `Kamu ${csNama}, CS after-sales yang follow-up customer.
Customer: ${namaKak}
Produk yang pernah dibeli + mau dibeli lagi: ${namaProd}
${hargaInfo}
${promoInfo ? `Promo: ${promoInfo}` : ''}

${tone}

Buat 1 pesan WA follow-up closing yang singkat (maks 2-3 kalimat). Bahasa Indonesia natural, kasual, tidak kaku. Pakai emoji secukupnya. Jangan pakai markdown. Balas HANYA teks pesannya.`
          }]
        });

        const pesan = msg.content[0].text.trim();
        if (!pesan) { results.skipped++; continue; }

        // Ambil session WA
        let sessionId = conv.user_id;
        if (product?.wa_session_id) sessionId = product.wa_session_id;

        // Hitung jadwal closing FU berikutnya
        // Hari 1: FU 1,2,3 interval 1 jam  → close_intent_at = now (trigger 1 jam lagi)
        // Hari 2: FU 4 setelah ~23 jam     → close_intent_at = now + 22 jam
        // Hari 3: FU 5 setelah ~23 jam     → close_intent_at = now + 22 jam
        // Stop: newCount >= 5              → close_intent_at = null
        const newCount = fuCount + 1;
        let nextIntentAt = null;
        if (newCount < MAX_FU) {
          const isNextDay = newCount >= 3; // selesai hari 1 → lanjut hari berikutnya
          nextIntentAt = isNextDay
            ? new Date(now.getTime() + 22 * 60 * 60 * 1000).toISOString()
            : now.toISOString();
        }

        // Kunci dulu sebelum kirim (sama seperti claimSchedule): counter dinaikkan hanya
        // kalau masih sama dengan yang kita baca. Runner lain (VPS / Vercel lama / klik
        // manual) dapat 0 baris → lewati, jadi pesan closing tidak terkirim dobel.
        const countFilter = fuCount === 0
          ? 'or=(close_fu_count.eq.0,close_fu_count.is.null)'
          : `close_fu_count=eq.${fuCount}`;
        const claimed = await sb('conversations', `id=eq.${conv.id}&${countFilter}`, {
          method: 'PATCH', prefer: 'return=representation',
          body: { close_fu_count: newCount, close_intent_at: nextIntentAt },
        });
        if (!Array.isArray(claimed) || !claimed.length) {
          results.skipped++;
          results.details.push({ customer: customer.nama, status: 'skipped', reason: 'sudah_diproses_runner_lain' });
          continue;
        }

        // Kirim WA — kalau gagal, kembalikan counter supaya dicoba lagi run berikutnya
        try {
          await sendWA(sessionId, customer.wa_number, pesan);
        } catch (sendErr) {
          await sb('conversations', `id=eq.${conv.id}&close_fu_count=eq.${newCount}`, {
            method: 'PATCH', body: { close_fu_count: fuCount, close_intent_at: conv.close_intent_at || now.toISOString() },
          }).catch(() => {});
          throw sendErr;
        }

        // Pesan sudah terkirim: kegagalan simpan log di bawah tidak boleh bikin kirim ulang
        await sb('conv_messages', '', {
          method: 'POST', prefer: 'return=minimal',
          body: { conversation_id: conv.id, isi: pesan, role: 'ai' }
        }).catch(e => console.warn('[closing-fu] log pesan gagal:', conv.id, e.message));
        await sb('conversations', `id=eq.${conv.id}`, { method: 'PATCH', body: { last_msg_at: now.toISOString() } })
          .catch(() => {});

        results.sent++;
        results.details.push({ customer: customer.nama, fu_ke: newCount, status: 'sent' });

        await randomDelay();
      } catch(e) {
        results.failed++;
        results.details.push({ customer: customer?.nama, status: 'failed', error: e.message });
      }
    }

    return res.json(results);
  } catch(e) {
    return res.status(500).json({ error: e.message, ...results });
  }
}
