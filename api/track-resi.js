// api/track-resi.js
// GET  /api/track-resi?resi=&ekspedisi=  → polling status dari Mengantar
// POST /api/track-resi (x-webhook-secret) → terima forward dari akuisisitracking webhook

// GET  /api/track-resi?mode=cron (Authorization: Bearer CRON_SECRET / x-cron-secret)
//      → cron: lacak ulang resi yang belum sampai, update status, lalu buat jadwal FU info resi

const { trackShipment, trackPos } = require('../lib/mengantar');
const { generateSchedules, sbAll } = require('./_lib/schedules');
const { getAuthUser, safeEqual } = require('./_lib/auth');
const { phoneInFilter } = require('./_lib/phone');

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const CRON_SECRET = process.env.CRON_SECRET;
// Tidak ada nilai cadangan di kode (repo publik): secret wajib diset di env Vercel.
const WEBHOOK_SECRETS = [
  process.env.TRACKING_WEBHOOK_SECRET,
].filter(Boolean);

// Buat jadwal FU langsung (tanpa HTTP ke /api/generate-schedules: fetch tanpa await
// sering mati duluan saat function selesai, dan URL deployment Vercel diproteksi login).
// Dijalankan dari cron saja (satu per satu per user) supaya tidak ada generate paralel
// dari banyak webhook sekaligus.
async function regenerateForUsers(userIds) {
  const out = {};
  for (const uid of [...new Set(userIds.filter(Boolean))]) {
    try {
      const r = await generateSchedules({ user_id: uid });
      out[uid] = { created: r.created, skipped: r.skipped };
    } catch (e) {
      console.warn('[track-resi] generate-schedules failed:', uid, e.message);
      out[uid] = { error: e.message };
    }
  }
  return out;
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

const COURIER_MAP = {
  'JNE': 'JNE', 'JNT': 'JT', 'JT': 'JT', 'J&T': 'JT',
  'SICEPAT': 'SiCepat', 'SICE': 'SiCepat',
  'ANTERAJA': 'anteraja', 'ANTER': 'anteraja',
  'NINJA': 'Ninja',
  'SAP': 'SAP',
  'LION': 'lion', 'LIONPARCEL': 'lion',
  'TIKI': 'tiki',
  'IDEXPRESS': 'iDexpress', 'IDEX': 'iDexpress',
  'REX': 'rex',
  'GRAB': 'grab',
  'GOJEK': 'gojek', 'GOSEND': 'gojek',
  'NINJAXPRESS': 'Ninja',
};

const RETUR_PATTERN   = /retur|dikembalikan|\brts\b|\brto\b|return to sender/i;
const PROBLEM_PATTERN = /gagal|kendala|bermasalah|tidak ditemukan|alamat tidak (lengkap|dikenal)|tidak ada orang|tidak ditempat|tidak dihuni|menunggu konfirmasi|disimpan di gudang|ditolak|pindah alamat|box undel/i;
const OTW_PATTERN     = /sedang diantar|dalam pengantaran|out for delivery|kurir menuju|\botw\b|akan dikirim ke alamat|with delivery courier|delivery courier|diantar ke alamat|on delivery|1st attempt|2nd attempt|percobaan/i;
const KOTA_PATTERN    = /kota tujuan|gudang tujuan|tiba di kota|received at destination|received at warehouse|process and forward|inbound|sti-dest/i;

function isPickupPhase(e) {
  return !!(e && e.code && /pickup/i.test(e.code));
}
function isSelfReceipt(e) {
  if (!e || !e.place) return false;
  const m = /diterima oleh\s+(.+)/i.exec(e.descOnly || '');
  if (!m) return false;
  const norm = s => (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return norm(m[1]) === norm(e.place);
}

function mapTrackingStage(json) {
  if (!json || !json.success || !json.data) return { stage: 'DIKIRIM', step: 2 };
  const d = json.data;
  const history = Array.isArray(d.history) ? d.history : [];
  const cat = (d.statusCategory || d.status || '').toUpperCase();

  const entries = history.map(h => ({
    desc:     [h.desc, h.code].filter(Boolean).join(' '),
    descOnly: h.desc || '',
    code:     h.code || null,
    place:    h.counter_name || h.city_name || null,
    receivedBy: (h.receiver || '').trim() || null,
    group:    (h.type && h.type.group) || null,
    tag:      (h.type && h.type.tag) || null,
  }));

  const latest    = entries.length ? entries[entries.length - 1] : null;
  const latestD   = (latest && latest.desc || '').toLowerCase();

  // Retur
  if (cat.includes('RETUR') || cat.includes('RETURN') || entries.some(e => RETUR_PATTERN.test(e.desc))) {
    return { stage: 'RETUR', step: 4, detail: d };
  }
  // Sampai
  if (cat === 'DELIVERED' || (/diterima oleh|\bdelivered\b|\bpod\b/.test(latestD) && !isSelfReceipt(latest)) || (latest && latest.receivedBy)) {
    return { stage: 'SAMPAI', step: 5, detail: d };
  }
  // Bermasalah
  const hasStructProblem = entries.some(e => !isPickupPhase(e) && (e.group === 'UNDELIVERED' || e.tag === 'actionRequired'));
  if (hasStructProblem || entries.some(e => !isPickupPhase(e) && PROBLEM_PATTERN.test(e.desc))) {
    return { stage: 'BERMASALAH', step: 3, detail: d };
  }
  // Hitung step tertinggi
  let step = 2;
  entries.forEach(e => {
    if (isPickupPhase(e)) return;
    const dlow = (e.desc || '').toLowerCase();
    if (OTW_PATTERN.test(dlow))   step = Math.max(step, 4);
    else if (KOTA_PATTERN.test(dlow)) step = Math.max(step, 3);
  });
  const stage = step >= 4 ? 'OTW' : step >= 3 ? 'KOTA_TUJUAN' : 'DIKIRIM';
  return { stage, step, detail: d };
}

function normalizeCourier(raw) {
  const key = (raw || '').toUpperCase().replace(/[^A-Z0-9&]/g, '');
  return COURIER_MAP[key] || raw;
}

// ── POST: webhook receiver dari akuisisitracking ─────────────────────────────
async function handleWebhook(req, res) {
  const secret = req.headers['x-webhook-secret'];
  if (!secret || !WEBHOOK_SECRETS.some(s => safeEqual(s, secret))) {
    return res.status(401).json({ error: 'Invalid secret' });
  }

  const { resi, stage, step, ekspedisi, status_category } = req.body || {};
  if (!resi || !stage) {
    return res.status(400).json({ error: 'resi dan stage wajib' });
  }

  const now = new Date().toISOString();

  try {
    // Cari orders yang punya resi ini
    const orders = await sb('orders',
      `nomer_resi=eq.${encodeURIComponent(resi)}&select=id,user_id,product_id,status_resi,nomer_hp`
    );

    if (!orders.length) {
      return res.json({ ok: true, matched: 0, message: 'Resi tidak ditemukan di CRM' });
    }

    // Update semua order yang match
    const patch = {
      status_resi: stage,
      status_resi_step: step || null,
      last_tracked_at: now,
    };
    if (stage === 'SAMPAI') patch.tgl_delivered = now.slice(0, 10);
    if (ekspedisi) patch.ekspedisi = ekspedisi;

    await sb('orders', `nomer_resi=eq.${encodeURIComponent(resi)}`, {
      method: 'PATCH', body: patch
    });

    // Update customers juga
    for (const order of orders) {
      if (!order.nomer_hp) continue;
      const custPatch = { updated_at: now };
      if (stage === 'SAMPAI') custPatch.tgl_delivered = now.slice(0, 10);
      await sb('customers',
        `${phoneInFilter('wa_number', order.nomer_hp)}&user_id=eq.${order.user_id}`,
        { method: 'PATCH', body: custPatch }
      ).catch(() => {});
    }

    // Jadwal FU info resi (event_otw / event_sampai / setelah deliv) dibuat oleh cron
    // GET /api/track-resi?mode=cron untuk semua order yang baru di-update di sini.
    // Dulu webhook memanggil generate-schedules lewat fetch tanpa await → sering tidak jalan,
    // dan hanya untuk SAMPAI (FU OTW tidak pernah dibuat).

    console.log(`[track-resi webhook] ${resi} → ${stage} (${status_category || '-'}), matched ${orders.length}`);
    return res.json({ ok: true, resi, stage, matched: orders.length });
  } catch (e) {
    console.error('[track-resi webhook] Error:', e.message);
    return res.status(500).json({ error: e.message });
  }
}

// ── GET: polling status dari Mengantar ────────────────────────────────────────
async function handleGet(req, res) {
  const { resi, ekspedisi } = req.query;
  if (!resi || !ekspedisi) {
    return res.status(400).json({ error: 'resi and ekspedisi required' });
  }

  try {
    const eksKey = (ekspedisi || '').toUpperCase().replace(/[^A-Z]/g, '');
    const isPos  = eksKey === 'POS' || eksKey.includes('POSINDONESIA');

    let raw;
    if (isPos) {
      raw = await trackPos(resi);
    } else {
      const courier = normalizeCourier(ekspedisi);
      raw = await trackShipment(resi, courier);
    }

    const { stage, step, detail } = mapTrackingStage(raw);
    res.status(200).json({ stage, step, detail });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// ── GET ?mode=cron: lacak ulang resi yang belum selesai ──────────────────────
const CRON_BATCH       = 60;   // maks resi per run
const CRON_CONCURRENCY = 5;
const RETRACK_HOURS    = 3;    // resi yang sama dicek ulang paling cepat tiap 3 jam
const MAX_AGE_DAYS     = 30;   // order lebih tua dari 30 hari tidak dilacak lagi
const REGEN_WINDOW_MIN = 40;   // cron tiap 15 menit; jendela 40 menit supaya 1-2 run gagal tidak bikin terlewat

async function trackOneResi(resi, ekspedisi) {
  const eksKey = (ekspedisi || '').toUpperCase().replace(/[^A-Z]/g, '');
  const isPos  = eksKey === 'POS' || eksKey.includes('POSINDONESIA');
  const raw = isPos ? await trackPos(resi) : await trackShipment(resi, normalizeCourier(ekspedisi));
  return mapTrackingStage(raw);
}

async function handleCron(req, res) {
  const auth = req.headers['authorization'] || '';
  const ok = CRON_SECRET && (auth === `Bearer ${CRON_SECRET}` || req.headers['x-cron-secret'] === CRON_SECRET);
  if (!ok) return res.status(401).json({ error: 'Unauthorized' });

  const now       = new Date();
  const nowIso    = now.toISOString();
  const retrackAt = new Date(now.getTime() - RETRACK_HOURS * 3600 * 1000).toISOString();
  const minDate   = new Date(now.getTime() - MAX_AGE_DAYS * 86400 * 1000).toISOString();
  const results   = { checked: 0, changed: 0, failed: 0, stages: {}, schedules: null };

  try {
    const queue = await sb('orders',
      `nomer_resi=not.is.null&ekspedisi=not.is.null` +
      `&created_at=gte.${encodeURIComponent(minDate)}` +
      `&and=(or(status_resi.is.null,status_resi.not.in.(SAMPAI,RETUR)),` +
      `or(last_tracked_at.is.null,last_tracked_at.lt.${encodeURIComponent('"' + retrackAt + '"')}))` +
      `&order=last_tracked_at.asc.nullsfirst&limit=${CRON_BATCH}` +
      `&select=id,user_id,nomer_resi,ekspedisi,status_resi,nomer_hp,tgl_delivered`);

    for (let i = 0; i < queue.length; i += CRON_CONCURRENCY) {
      await Promise.all(queue.slice(i, i + CRON_CONCURRENCY).map(async (o) => {
        if (!String(o.nomer_resi || '').trim()) return;
        results.checked++;
        let stage, step;
        try {
          ({ stage, step } = await trackOneResi(o.nomer_resi, o.ekspedisi));
        } catch (e) {
          results.failed++;
          // tetap catat waktu cek supaya resi error tidak dicek terus tiap run
          await sb('orders', `id=eq.${o.id}`, { method: 'PATCH', body: { last_tracked_at: nowIso } }).catch(() => {});
          return;
        }
        results.stages[stage] = (results.stages[stage] || 0) + 1;
        const patch = { status_resi: stage, status_resi_step: step || null, last_tracked_at: nowIso };
        if (stage === 'SAMPAI' && !o.tgl_delivered) patch.tgl_delivered = nowIso.slice(0, 10);
        await sb('orders', `id=eq.${o.id}`, { method: 'PATCH', body: patch }).catch(e =>
          console.warn('[track-resi cron] update order failed:', o.id, e.message));

        if (stage !== o.status_resi) {
          results.changed++;
          if (stage === 'SAMPAI' && o.nomer_hp) {
            await sb('customers',
              `${phoneInFilter('wa_number', o.nomer_hp)}&user_id=eq.${o.user_id}`,
              { method: 'PATCH', body: { tgl_delivered: nowIso.slice(0, 10), updated_at: nowIso } }
            ).catch(() => {});
          }
        }
      }));
    }

    // Buat jadwal FU untuk semua user yang order-nya ter-update sejak run sebelumnya
    // (dari cron ini maupun dari webhook akuisisitracking). Aman diulang: dedup_key.
    const since = new Date(now.getTime() - REGEN_WINDOW_MIN * 60 * 1000).toISOString();
    const touched = await sbAll('orders',
      `last_tracked_at=gte.${encodeURIComponent(since)}&select=user_id&order=id.asc`);
    const userIds = [...new Set(touched.map(o => o.user_id).filter(Boolean))];
    if (userIds.length) results.schedules = await regenerateForUsers(userIds);
    console.log('[track-resi cron]', JSON.stringify({ ...results, queue: queue.length }));
    return res.json({ ok: true, queue: queue.length, ...results });
  } catch (e) {
    console.error('[track-resi cron] Error:', e.message);
    return res.status(500).json({ error: e.message, ...results });
  }
}

// ── Router ────────────────────────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method === 'POST') return handleWebhook(req, res);
  if (req.method === 'GET' && req.query && req.query.mode === 'cron') return handleCron(req, res);
  if (req.method === 'GET') {
    // Cek resi satuan dari dashboard: wajib login
    if (!getAuthUser(req)) {
      res.setHeader('x-crm-auth', 'invalid');
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return handleGet(req, res);
  }
  return res.status(405).json({ error: 'Method not allowed' });
};
