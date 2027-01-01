// api/story.js — halaman Story Pelanggan (wajib login, data per toko). Tahap 1: LIHAT saja.
//
//   GET  ?action=list[&hari=7][&product_id=<uuid>][&customer_id=<uuid>]
//        → { stories: [...], belum_aktif?: true }
//          tiap story membawa data pelanggan (nama, produk, status), order terakhir,
//          dan media_link (link sementara 1 jam ke foto/video di bucket privat)
//   POST ?action=dilihat { ids: [<uuid>, ...] } → tandai story sudah dibuka
//
// Tidak ada aksi kirim/balas di sini (itu tahap 2).

const { requireUser } = require('./_lib/auth');
const { BUCKET } = require('./_lib/story');

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const H = () => ({ apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' });
const LINK_DETIK = 3600;
const MAX_STORY = 300;

async function sb(path, opts = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...opts, headers: { ...H(), ...(opts.headers || {}) } });
  const text = await r.text();
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

function readBody(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  if (Buffer.isBuffer(b)) { try { b = JSON.parse(b.toString('utf8')); } catch { b = {}; } }
  return b || {};
}

const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
const chunk = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };

/** Link sementara untuk banyak file sekaligus. Return Map path → url */
async function linkMedia(paths) {
  const hasil = new Map();
  const uniq = [...new Set(paths.filter(Boolean))];
  for (const grup of chunk(uniq, 100)) {
    try {
      const r = await fetch(`${SB_URL}/storage/v1/object/sign/${BUCKET}`, {
        method: 'POST', headers: H(), body: JSON.stringify({ expiresIn: LINK_DETIK, paths: grup }),
      });
      const d = await r.json().catch(() => []);
      if (!r.ok || !Array.isArray(d)) continue;
      for (const it of d) {
        const s = it?.signedURL || it?.signedUrl;
        if (it?.path && s) hasil.set(it.path, `${SB_URL}/storage/v1${s.startsWith('/') ? '' : '/'}${s}`);
      }
    } catch { /* link gagal → media tampil "tidak tersedia" */ }
  }
  return hasil;
}

async function listStory(uid, q) {
  const u = encodeURIComponent(uid);
  const hari = Math.min(Math.max(parseInt(q.hari, 10) || 7, 1), 90);
  const since = new Date(Date.now() - hari * 864e5).toISOString();
  let filter = `user_id=eq.${u}&created_at=gte.${since}`;
  if (isUuid(q.product_id)) filter += `&product_id=eq.${q.product_id}`;
  if (isUuid(q.customer_id)) filter += `&customer_id=eq.${q.customer_id}`;

  let stories;
  try {
    stories = await sb(`story_pelanggan?${filter}&order=created_at.desc&limit=${MAX_STORY}` +
      `&select=id,product_id,customer_id,wa_number,push_name,tipe,caption,media_path,media_mime,posted_at,dilihat_at,created_at`);
  } catch (e) {
    // Tabel belum ada (SQL story belum dijalankan)
    if (/story_pelanggan|42P01|PGRST205/i.test(e.message)) return { stories: [], belum_aktif: true };
    throw e;
  }
  if (!stories?.length) return { stories: [] };

  const custIds = [...new Set(stories.map(s => s.customer_id).filter(isUuid))];
  const prodIds = [...new Set(stories.map(s => s.product_id).filter(isUuid))];

  const custs = [];
  for (const g of chunk(custIds, 100)) {
    const rows = await sb(`customers?user_id=eq.${u}&id=in.(${g.join(',')})` +
      `&select=id,nama,wa_number,produk,qty,status,no_resi,ekspedisi,tgl_order,tgl_delivered,total_repeat,fu_status`).catch(() => []);
    custs.push(...(rows || []));
  }
  const custMap = new Map(custs.map(c => [c.id, c]));

  const prods = prodIds.length
    ? await sb(`products?user_id=eq.${u}&id=in.(${prodIds.join(',')})&select=id,nama`).catch(() => [])
    : [];
  const prodMap = new Map((prods || []).map(p => [p.id, p.nama]));

  // Order terakhir per nomor (tabel orders = satu sumber data order)
  const nomor = [...new Set(custs.map(c => c.wa_number).filter(Boolean))];
  const orderMap = new Map();
  for (const g of chunk(nomor, 80)) {
    const list = g.map(n => `"${String(n).replace(/"/g, '')}"`).join(',');
    const rows = await sb(`orders?user_id=eq.${u}&nomer_hp=in.(${encodeURIComponent(list)})&order=tanggal.desc.nullslast,created_at.desc` +
      `&select=nomer_hp,tanggal,produk,jumlah_produk,status_resi,ekspedisi,nomer_resi,tgl_delivered&limit=1000`).catch(() => []);
    for (const o of rows || []) {
      const cur = orderMap.get(o.nomer_hp);
      if (!cur) orderMap.set(o.nomer_hp, { ...o, jumlah_order: 1 });
      else cur.jumlah_order += 1;
    }
  }

  const links = await linkMedia(stories.map(s => s.media_path));

  return {
    stories: stories.map(s => {
      const c = custMap.get(s.customer_id) || null;
      return {
        ...s,
        media_link: s.media_path ? (links.get(s.media_path) || null) : null,
        product_nama: prodMap.get(s.product_id) || null,
        customer: c,
        order_terakhir: c ? (orderMap.get(c.wa_number) || null) : null,
      };
    }),
  };
}

module.exports = async function handler(req, res) {
  const uid = requireUser(req, res);
  if (!uid) return;
  if (!SB_URL || !SB_KEY) return res.status(500).json({ error: 'Env Supabase belum diset' });
  res.setHeader('Cache-Control', 'no-store');

  const action = String(req.query?.action || '');
  try {
    if (req.method === 'GET' && action === 'list') {
      return res.status(200).json(await listStory(uid, req.query || {}));
    }

    if (req.method === 'POST' && action === 'dilihat') {
      const ids = (readBody(req).ids || []).filter(isUuid).slice(0, 300);
      if (!ids.length) return res.status(200).json({ ok: true, n: 0 });
      await sb(`story_pelanggan?user_id=eq.${encodeURIComponent(uid)}&id=in.(${ids.join(',')})&dilihat_at=is.null`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ dilihat_at: new Date().toISOString() }),
      });
      return res.status(200).json({ ok: true, n: ids.length });
    }

    return res.status(400).json({ error: 'Aksi tidak dikenal' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
