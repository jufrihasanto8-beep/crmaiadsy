// api/import.js — server-side Excel import (optional, frontend pakai SheetJS langsung)
// Endpoint ini untuk import dari CS Input Supabase (opsional, kedepannya)

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
// CS Input Supabase (opsional, bisa diisi kalau mau sync)
const CS_SB_URL = process.env.CS_SUPABASE_URL;
const CS_SB_KEY = process.env.CS_SUPABASE_KEY;

async function sb(url, key, table, params = '', opts = {}) {
  const r = await fetch(`${url}/rest/v1/${table}${params ? '?' + params : ''}`, {
    method: opts.method || 'GET',
    headers: {
      apikey: key, Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: opts.prefer || (opts.method === 'POST' ? 'return=minimal' : undefined)
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const text = await r.text();
  if (!r.ok) throw new Error(text);
  try { return JSON.parse(text); } catch { return text; }
}

import { normalizePhone } from './_lib/phone';

const BATAL = new Set(['batal', 'cancel', 'canceled', 'cancelled', 'dibatalkan']);

// Satu sumber data: setiap pembelian = 1 baris di tabel orders.
// Tabel customers hanya buku kontak (1 baris per nomor, format 62xxx).
async function simpanOrdersDanKontak(user_id, rows) {
  // 1. Lewati resi yang sudah ada di CRM (import ulang data yang sama)
  const existResi = new Set();
  for (let page = 0; page < 200; page++) {
    const part = await sb(SB_URL, SB_KEY, 'orders',
      `user_id=eq.${user_id}&nomer_resi=not.is.null&select=nomer_resi&order=id.asc&limit=1000&offset=${page * 1000}`);
    part.forEach(o => existResi.add(String(o.nomer_resi).trim().toUpperCase()));
    if (part.length < 1000) break;
  }
  const seen = new Set();
  const orders = [];
  for (const r of rows) {
    if (!r.nomer_hp || !r.nama_customer) continue;
    const resi = String(r.nomer_resi || '').trim();
    const key = resi ? 'R:' + resi.toUpperCase() : `H:${r.nomer_hp}|${r.tanggal}|${r.produk}`;
    if (seen.has(key) || (resi && existResi.has(resi.toUpperCase()))) continue;
    seen.add(key);
    orders.push({ ...r, user_id, nomer_resi: resi || null });
  }

  // 2. Insert orders per batch (satu baris gagal tidak menggagalkan batch)
  let ordersMasuk = 0, gagal = 0;
  for (let i = 0; i < orders.length; i += 200) {
    const batch = orders.slice(i, i + 200);
    try {
      await sb(SB_URL, SB_KEY, 'orders', '', { method: 'POST', prefer: 'return=minimal', body: batch });
      ordersMasuk += batch.length;
    } catch {
      for (const row of batch) {
        try { await sb(SB_URL, SB_KEY, 'orders', '', { method: 'POST', prefer: 'return=minimal', body: row }); ordersMasuk++; }
        catch { gagal++; }
      }
    }
  }

  // 3. Kontak: 1 per nomor, hanya nomor yang belum ada
  const existHp = new Set();
  for (let page = 0; page < 200; page++) {
    const part = await sb(SB_URL, SB_KEY, 'customers',
      `user_id=eq.${user_id}&select=wa_number&order=id.asc&limit=1000&offset=${page * 1000}`);
    part.forEach(c => existHp.add(normalizePhone(c.wa_number)));
    if (part.length < 1000) break;
  }
  const kontak = new Map();
  for (const o of orders) {
    if (existHp.has(o.nomer_hp)) continue;
    const prev = kontak.get(o.nomer_hp);
    if (!prev || String(o.tanggal || '') >= String(prev.tanggal || '')) kontak.set(o.nomer_hp, o);
  }
  let kontakBaru = 0;
  for (const o of kontak.values()) {
    try {
      await sb(SB_URL, SB_KEY, 'customers', '', {
        method: 'POST', prefer: 'return=minimal',
        body: {
          user_id, wa_number: o.nomer_hp, nama: o.nama_customer,
          // produk/product_id di customers hanya untuk tampilan & filter halaman;
          // jadwal FU dan isi pesan membaca produk dari orders.
          produk: o.produk || '', product_id: o.product_id || null,
          source: 'import', status: 'baru',
          send_minute_slot: Math.floor(Math.random() * 720),
        },
      });
      kontakBaru++;
    } catch { /* nomor sudah ada (UNIQUE) */ }
  }
  return { orders_masuk: ordersMasuk, orders_dilewati: rows.length - orders.length, gagal, kontak_baru: kontakBaru };
}

function tgl(v) {
  if (!v) return null;
  const d = new Date(v);
  if (isNaN(d)) return null;
  // Tanggal dalam WIB (UTC+7), bukan UTC
  return new Date(d.getTime() + 7 * 3600000).toISOString().slice(0, 10);
}

function teksAlamat(a) {
  if (!a) return '';
  if (typeof a === 'string') return a;
  return [a.jalan, a.kelurahan, a.kecamatan, a.kabupaten || a.kota, a.provinsi].filter(Boolean).join(', ');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  const user_id = requireUser(req, res); // user_id dari sesi login, bukan dari body
  if (!user_id) return;
  const { action, rows } = req.body || {};

  try {
    // ---- IMPORT ROWS → tabel orders (+ kontak di customers) ----
    if (action === 'import-rows') {
      if (!rows?.length) return res.status(400).json({ error: 'rows required' });
      const data = rows.map(r => {
        const resi = String(r.resi || r.no_resi || r.nomer_resi || '').trim();
        return {
          nama_customer: String(r.nama || r.nama_customer || '').trim(),
          nomer_hp:      normalizePhone(r.wa || r.hp || r.telepon || r.nomer_hp || ''),
          produk:        r.produk || '',
          product_id:    r.product_id || null,
          jumlah_produk: parseInt(r.qty || r.jumlah_produk) || 1,
          harga_produk:  parseInt(r.harga || r.harga_produk) || 0,
          nomer_resi:    resi,
          ekspedisi:     r.ekspedisi || r.kurir || '',
          tanggal:       tgl(r.tgl_order || r.tanggal),
          tgl_delivered: tgl(r.tgl_delivered),
          alamat:        teksAlamat(r.alamat),
          status_resi:   r.tgl_delivered ? 'SAMPAI' : (resi ? 'DIKIRIM' : 'MENUNGGU_RESI'),
        };
      });
      const hasil = await simpanOrdersDanKontak(user_id, data);
      return res.json({ ok: true, ...hasil });
    }

    // ---- SYNC FROM CS INPUT → tabel orders (+ kontak). Dulu hanya ke customers,
    //      jadi data dari sini tidak pernah dapat jadwal follow-up. ----
    if (action === 'sync-cs-input') {
      if (!CS_SB_URL || !CS_SB_KEY) return res.status(400).json({ error: 'CS Input Supabase tidak di-setup' });

      const csOrders = await sb(CS_SB_URL, CS_SB_KEY, 'orders',
        'status=eq.delivered&select=nama,hp,produk,qty,resi,ekspedisi,tgl_order,tgl_delivered,alamat,status&limit=1000');

      const data = csOrders
        .filter(o => !BATAL.has(String(o.status || '').toLowerCase()))
        .map(o => {
          const resi = String(o.resi || '').trim();
          return {
            nama_customer: String(o.nama || '').trim(),
            nomer_hp:      normalizePhone(o.hp || ''),
            produk:        o.produk || '',
            jumlah_produk: parseInt(o.qty) || 1,
            nomer_resi:    resi,
            ekspedisi:     o.ekspedisi || '',
            tanggal:       tgl(o.tgl_order),
            tgl_delivered: tgl(o.tgl_delivered),
            alamat:        teksAlamat(o.alamat),
            status_resi:   o.tgl_delivered ? 'SAMPAI' : (resi ? 'DIKIRIM' : 'MENUNGGU_RESI'),
          };
        });
      const hasil = await simpanOrdersDanKontak(user_id, data);
      return res.json({ ok: true, synced: data.length, ...hasil });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch(e) {
    return res.status(500).json({ error: e.message });
  }
}
