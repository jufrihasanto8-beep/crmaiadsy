// api/generate-schedules-pelanggan.js
// Generate followup_schedule_pelanggan dari repeat_orders + followup_rules_pelanggan
// Dedup pakai kolom dedup_key (UNIQUE constraint di DB) → anti double

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;

async function sb(table, params = '', opts = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}${params ? '?' + params : ''}`, {
    method: opts.method || 'GET',
    headers: {
      apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`,
      'Content-Type': 'application/json',
      Prefer: opts.prefer || (opts.method === 'POST' ? 'return=representation' : undefined)
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(txt);
  try { return JSON.parse(txt); } catch { return txt; }
}

// Supabase/PostgREST maksimal 1000 baris per request (limit=50000 tetap dipotong 1000)
// → ambil per halaman supaya cek dobel & daftar customer lengkap.
const PAGE = 1000;
async function sbAll(table, params = '') {
  let all = [];
  for (let page = 0; page < 200; page++) {
    const rows = await sb(table, `${params}${params ? '&' : ''}limit=${PAGE}&offset=${page * PAGE}`);
    if (!Array.isArray(rows)) return rows;
    all = all.concat(rows);
    if (rows.length < PAGE) break;
  }
  return all;
}

import { normalizePhone } from './_lib/phone';

function addDays(dateStr, n) {
  const d = new Date(dateStr);
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

// dedup_key LAMA: per customer + rule + produk (seumur hidup). Dipakai untuk baca data lama.
function makeDedup(customerId, ruleName, productId) {
  return `${customerId}:${ruleName}:${productId || 'ALL'}`;
}
// dedup_key BARU: per repeat order → tiap siklus beli lagi dapat jadwalnya sendiri
function makeDedupOrder(customerId, ruleName, productId, orderId) {
  return `${makeDedup(customerId, ruleName, productId)}:o:${orderId}`;
}
function isLegacyKey(dk) { return !!dk && !dk.includes(':o:'); }
function roDate(o) { return o.created_at ? String(o.created_at).slice(0, 10) : null; }

import { requireUser } from './_lib/auth';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  const user_id = requireUser(req, res); // user_id dari sesi login, bukan dari body
  if (!user_id) return;
  const { product_id, rule_id } = req.body || {};

  try {
    // 1. Rules pelanggan aktif
    let ruleQ = `user_id=eq.${user_id}&aktif=eq.true&order=urutan.asc`;
    if (rule_id) ruleQ += `&id=eq.${rule_id}`;
    else if (product_id) ruleQ += `&or=(product_id.eq.${product_id},product_id.is.null)`;
    const rules = await sb('followup_rules_pelanggan', ruleQ);
    if (!rules.length) return res.json({ created: 0, skipped: 0, message: 'Tidak ada rule pelanggan aktif' });

    // 2. Repeat orders yang sudah dikirim
    let orderQ = `user_id=eq.${user_id}&status=in.(dikirim,selesai)&select=*&order=created_at.desc,id.asc`;
    if (product_id) orderQ += `&product_id=eq.${product_id}`;
    const repeatOrders = await sbAll('repeat_orders', orderQ);
    if (!repeatOrders.length) return res.json({ created: 0, skipped: 0, message: 'Tidak ada repeat order yang sudah dikirim' });

    // 3. Customers & products (limit=10000, Supabase default cuma 1000!)
    const [customers, products, csOrders] = await Promise.all([
      sbAll('customers', `user_id=eq.${user_id}&select=id,wa_number,product_id&order=id.asc`),
      sb('products', `user_id=eq.${user_id}&select=id,konsumsi_hari,buffer_reorder_hari&limit=1000`),
      // Order dari CS (tabel orders) — kalau customer beli lagi lewat CS setelah repeat order,
      // reminder reorder siklus repeat ini tidak perlu (diurus generate-schedules)
      sbAll('orders', `user_id=eq.${user_id}&select=id,nomer_hp,product_id,tanggal,created_at,nomer_resi&order=created_at.desc,id.asc`).catch(() => [])
    ]);
    // Kolom order_id (sql/2026-12-25-satu-sumber-orders.sql) — hanya dikirim kalau sudah ada
    let hasOrderCol = false;
    try { await sb('followup_schedule_pelanggan', 'select=order_id&limit=1'); hasOrderCol = true; } catch {}
    // Repeat order yang resinya sudah diisi punya baris sendiri di tabel orders (dibuat
    // di halaman Pelanggan) → jadwal ditempel ke order itu supaya pesan baca resi/total-nya.
    const orderIdByResi = new Map();
    for (const o of csOrders) {
      const r = String(o.nomer_resi || '').trim().toUpperCase();
      if (r && !orderIdByResi.has(r)) orderIdByResi.set(r, o.id);
    }
    const productMap = {};
    products.forEach(p => { productMap[p.id] = p; });
    const custMap = {};
    customers.forEach(c => { custMap[c.id] = c; });

    // 4. Existing schedules — fallback kalau kolom dedup_key belum ada
    let existKeys = new Set();
    let hasDedupCol = false;
    let existRows = [];
    try {
      existRows = await sbAll('followup_schedule_pelanggan',
        `user_id=eq.${user_id}&select=id,dedup_key,customer_id,rule_nama,product_id,scheduled_date,status&order=id.asc`);
      existKeys = new Set(existRows.map(e => e.dedup_key).filter(Boolean));
      hasDedupCol = true;
    } catch {
      existRows = await sbAll('followup_schedule_pelanggan',
        `user_id=eq.${user_id}&select=id,customer_id,rule_nama,product_id,scheduled_date,status&order=id.asc`);
      existKeys = new Set(existRows.map(e => makeDedup(e.customer_id, e.rule_nama, e.product_id)));
    }

    // Jadwal format lama menutup repeat order yang dibuat sampai tanggal jadwal itu
    const legacyCoverUntil = new Map();
    for (const e of existRows) {
      if (hasDedupCol && !isLegacyKey(e.dedup_key)) continue;
      const k = makeDedup(e.customer_id, e.rule_nama, e.product_id);
      const d = e.scheduled_date || '';
      if (!legacyCoverUntil.has(k) || legacyCoverUntil.get(k) < d) legacyCoverUntil.set(k, d);
    }
    function sudahAdaJadwal(custId, ruleNama, pid, order) {
      if (existKeys.has(makeDedupOrder(custId, ruleNama, pid, order.id))) return true;
      const cover = legacyCoverUntil.get(makeDedup(custId, ruleNama, pid));
      const od = roDate(order);
      return !!(cover && od && od <= cover);
    }

    // Repeat order terbaru per customer + produk → reorder hanya untuk siklus terakhir
    const latestRepeat = new Map();
    for (const o of repeatOrders) {
      if (!o.customer_id) continue;
      const k = `${o.customer_id}:${o.product_id || 'ALL'}`;
      const cur = latestRepeat.get(k);
      if (!cur || String(cur.created_at || '') < String(o.created_at || '')) latestRepeat.set(k, o);
    }
    const isLatestRepeat = o => {
      const l = latestRepeat.get(`${o.customer_id}:${o.product_id || 'ALL'}`);
      return !l || l.id === o.id;
    };

    // Order CS terbaru per nomor + produk. Baris orders yang dibuat dari repeat order
    // (resi diisi di halaman Pelanggan → ikut masuk tabel orders) tidak dihitung.
    const repeatResi = new Set(repeatOrders.map(o => o.nomer_resi).filter(Boolean));
    const latestCsOrder = new Map();
    for (const o of csOrders) {
      if (o.nomer_resi && repeatResi.has(o.nomer_resi)) continue;
      const k = `${normalizePhone(o.nomer_hp)}:${o.product_id || 'ALL'}`;
      const d = String(o.tanggal || o.created_at || '').slice(0, 10);
      if (!latestCsOrder.has(k) || latestCsOrder.get(k) < d) latestCsOrder.set(k, d);
    }
    const sudahBeliLagiLewatCS = (cust, o) => {
      const d = latestCsOrder.get(`${normalizePhone(cust.wa_number)}:${o.product_id || 'ALL'}`);
      return !!(d && d > (roDate(o) || ''));
    };

    // Reminder reorder pending dari siklus lama yang perlu dibatalkan
    const staleReorderIds = new Set();
    function batalkanReorderLama(custId, ruleNama, pid, keepKey) {
      for (const e of existRows) {
        if (e.status !== 'pending') continue;
        if (e.customer_id !== custId || e.rule_nama !== ruleNama || (e.product_id || null) !== (pid || null)) continue;
        if (hasDedupCol && e.dedup_key === keepKey) continue;
        staleReorderIds.add(e.id);
      }
    }

    // 4a. Existing pending untuk auto-skip
    const existPending = await sbAll('followup_schedule_pelanggan',
      `user_id=eq.${user_id}&status=eq.pending&select=id,customer_id,rule_id&order=id.asc`);

    const today = new Date().toISOString().slice(0, 10);
    const toInsert = [];
    const skipReasons = { no_cust: 0, duplicate: 0, prod_mismatch: 0, no_base: 0, not_dikirim: 0, too_old: 0, auto_skip_sampai: 0 };

    // 4b. Auto-skip pending sebelum_deliv untuk repeat orders yang sudah selesai
    const sblmRuleIds = new Set(rules.filter(r => r.tipe === 'sebelum_deliv').map(r => r.id));
    if (sblmRuleIds.size) {
      const sampaiCustIds = new Set(
        repeatOrders.filter(o => o.status === 'selesai').map(o => o.customer_id).filter(Boolean)
      );
      const toSkip = existPending.filter(e => sampaiCustIds.has(e.customer_id) && sblmRuleIds.has(e.rule_id));
      if (toSkip.length) {
        for (let i = 0; i < toSkip.length; i += 50) {
          const ids = toSkip.slice(i, i + 50).map(e => e.id);
          await sb('followup_schedule_pelanggan',
            `or=(${ids.map(id => `id.eq.${id}`).join(',')})`,
            { method: 'PATCH', body: { status: 'skipped' } }
          );
        }
        skipReasons.auto_skip_sampai = toSkip.length;
      }
    }

    // 5. Generate jadwal per rule × per repeat order
    for (const rule of rules) {
      const isSblm        = rule.tipe === 'sebelum_deliv';
      const isReorder     = rule.tipe === 'reorder';
      const isEventOtw    = rule.tipe === 'event_otw';
      const isEventSampai = rule.tipe === 'event_sampai';
      const isEvent       = isEventOtw || isEventSampai;
      const hari = isSblm
        ? (rule.hari_sebelum_deliv ?? rule.hari_setelah_delivered ?? 0)
        : (isReorder || isEvent) ? null
        : (rule.hari_setelah_delivered ?? 1);

      for (const order of repeatOrders) {
        const cust = custMap[order.customer_id];
        if (!cust) { skipReasons.no_cust++; continue; }

        const pid = order.product_id || null;
        const dk  = makeDedupOrder(cust.id, rule.nama, pid, order.id);

        if (sudahAdaJadwal(cust.id, rule.nama, pid, order)) { skipReasons.duplicate++; continue; }

        if (rule.product_id && order.product_id && rule.product_id !== order.product_id) {
          skipReasons.prod_mismatch++; continue;
        }

        let scheduledDate = null;

        if (isSblm) {
          const base = order.created_at ? order.created_at.slice(0, 10) : null;
          if (!base) { skipReasons.no_base++; continue; }
          scheduledDate = addDays(base, hari);
        } else if (isReorder) {
          if (order.status !== 'selesai') { skipReasons.not_dikirim++; continue; }
          if (!isLatestRepeat(order) || sudahBeliLagiLewatCS(cust, order)) { skipReasons.duplicate++; continue; }
          const prod = productMap[order.product_id];
          if (!prod?.konsumsi_hari) { skipReasons.no_base++; continue; }
          const qty = parseInt(order.qty) || 1;
          const buffer = rule.buffer_reorder_hari ?? prod.buffer_reorder_hari ?? 5;
          const base = order.created_at;
          if (!base) { skipReasons.no_base++; continue; }
          const totalDays = (qty * prod.konsumsi_hari) - buffer;
          if (totalDays <= 0) { skipReasons.no_base++; continue; }
          scheduledDate = addDays(base.slice(0, 10), totalDays);
        } else if (isEventOtw) {
          if (order.status !== 'dikirim') { skipReasons.not_dikirim++; continue; }
          scheduledDate = today;
        } else if (isEventSampai) {
          if (order.status !== 'selesai') { skipReasons.not_dikirim++; continue; }
          scheduledDate = order.updated_at ? order.updated_at.slice(0, 10) : today;
        } else {
          if (order.status !== 'selesai') { skipReasons.not_dikirim++; continue; }
          const base = order.updated_at || order.created_at;
          if (!base) { skipReasons.no_base++; continue; }
          scheduledDate = addDays(base.slice(0, 10), hari);
        }

        const diff = (new Date(today) - new Date(scheduledDate)) / 86400000;
        if (diff > 30) { skipReasons.too_old++; continue; }

        const isPast = scheduledDate < today;
        if (isReorder && !isPast) batalkanReorderLama(cust.id, rule.nama, pid, dk);

        const row = {
          user_id,
          customer_id: cust.id,
          product_id: pid,
          rule_id: rule.id,
          rule_nama: rule.nama,
          scheduled_date: scheduledDate,
          status: isPast ? 'skipped' : 'pending',
          send_after: null
        };
        if (hasDedupCol) row.dedup_key = dk;
        if (hasOrderCol) row.order_id = orderIdByResi.get(String(order.nomer_resi || '').trim().toUpperCase()) || null;
        toInsert.push(row);
        existKeys.add(dk);
      }
    }

    // 6. Assign send_after untuk jadwal hari ini
    const todayByProduct = {};
    for (const s of toInsert) {
      if (s.scheduled_date === today && s.status === 'pending') {
        const pid = s.product_id || 'default';
        if (!todayByProduct[pid]) todayByProduct[pid] = [];
        todayByProduct[pid].push(s);
      }
    }
    const now = new Date();
    for (const schedules of Object.values(todayByProduct)) {
      const rate = Math.min(Math.ceil(schedules.length / 10), 3);
      schedules.forEach((s, idx) => {
        const slotIndex = Math.floor(idx / rate) + 1;
        s.send_after = new Date(now.getTime() + slotIndex * 5 * 60 * 1000).toISOString();
      });
    }

    // 7. Insert batch. Cek dobel utama = existKeys (sekarang lengkap, semua halaman).
    // Kalau satu batch ditolak DB (mis. satu baris bentrok UNIQUE), jangan gagalkan semua:
    // coba satu per satu, yang bentrok dilewati.
    let created = 0, insertFailed = 0;
    for (let i = 0; i < toInsert.length; i += 200) {
      const batch = toInsert.slice(i, i + 200);
      try {
        await sb('followup_schedule_pelanggan', '', {
          method: 'POST', prefer: 'return=minimal', body: batch
        });
        created += batch.length;
      } catch (e) {
        console.warn('[generate-schedules-pelanggan] batch insert error:', e.message);
        for (const row of batch) {
          try {
            await sb('followup_schedule_pelanggan', '', { method: 'POST', prefer: 'return=minimal', body: row });
            created++;
          } catch { insertFailed++; }
        }
      }
    }

    // 8. Batalkan reminder reorder pending dari siklus lama
    let staleCancelled = 0;
    const staleIds = [...staleReorderIds];
    for (let i = 0; i < staleIds.length; i += 50) {
      const ids = staleIds.slice(i, i + 50);
      try {
        await sb('followup_schedule_pelanggan',
          `status=eq.pending&or=(${ids.map(id => `id.eq.${id}`).join(',')})`,
          { method: 'PATCH', body: { status: 'skipped' } }
        );
        staleCancelled += ids.length;
      } catch (e) { console.warn('[generate-schedules-pelanggan] cancel stale reorder error:', e.message); }
    }

    const skipped = Object.values(skipReasons).reduce((a, b) => a + b, 0);
    return res.json({
      created, skipped, insert_dilewati: insertFailed, reorder_lama_dibatalkan: staleCancelled,
      repeat_orders_total: repeatOrders.length,
      rules_count: rules.length,
      skip_reasons: skipReasons
    });
  } catch (e) {
    console.error('[generate-schedules-pelanggan]', e);
    return res.status(500).json({ error: e.message });
  }
}
