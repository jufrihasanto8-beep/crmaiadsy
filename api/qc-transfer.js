// api/qc-transfer.js — aksi halaman QC Transfer (wajib login, data per user).
//
//   GET  ?action=bukti&id=<repeat_order_id>[&path=<riwayat path>]
//        → { url } link sementara (10 menit) ke foto bukti TF di bucket privat
//   POST ?action=acc    { id, kirim_wa }           → qc_status 'acc'
//   POST ?action=tolak  { id, alasan, kirim_wa }   → qc_status 'ditolak'
//
// kirim_wa = true → kabari customer lewat nomor WA produk (pesan dicatat di chat sebagai CS).

const { requireUser } = require('./_lib/auth');
const { sendWA } = require('./_lib/send');
const { BUCKET } = require('./_lib/bukti-tf');
const { susunRecap } = require('./_lib/repeat-recap');

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const H = () => ({ apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' });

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

const isUuid = (v) => /^[0-9a-f-]{36}$/i.test(String(v || ''));

async function ambilOrder(uid, id) {
  const rows = await sb(`repeat_orders?id=eq.${id}&user_id=eq.${encodeURIComponent(uid)}&select=*&limit=1`);
  return rows?.[0] || null;
}

async function kirimKeCustomer(uid, order, text) {
  if (!order.customer_phone) throw new Error('Nomor customer kosong');
  let session = uid;
  if (order.product_id) {
    const p = await sb(`products?id=eq.${order.product_id}&user_id=eq.${encodeURIComponent(uid)}&select=wa_session_id&limit=1`).catch(() => []);
    session = p?.[0]?.wa_session_id || uid;
  }
  // Balas ke JID yang tersimpan (nomor @lid dll) kalau ada
  let target = order.customer_phone;
  if (order.customer_id) {
    const c = await sb(`customers?id=eq.${order.customer_id}&user_id=eq.${encodeURIComponent(uid)}&select=reply_jid&limit=1`).catch(() => []);
    target = c?.[0]?.reply_jid || target;
  }
  await sendWA(session, target, text, true);
  if (order.conversation_id) {
    await sb('conv_messages', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ conversation_id: order.conversation_id, role: 'cs', isi: text }),
    }).catch(() => {});
  }
}

async function kirimRecapGrup(uid, order) {
  const u = encodeURIComponent(uid);
  const [prods, users, custs] = await Promise.all([
    order.product_id ? sb(`products?id=eq.${order.product_id}&user_id=eq.${u}&select=*&limit=1`).catch(() => []) : [],
    sb(`users?id=eq.${u}&select=group_jid&limit=1`).catch(() => []),
    order.customer_id ? sb(`customers?id=eq.${order.customer_id}&user_id=eq.${u}&select=nama,alamat&limit=1`).catch(() => []) : [],
  ]);
  const product = prods?.[0] || null;
  const groupJid = product?.group_jid || users?.[0]?.group_jid || process.env.WA_GROUP_JID;
  if (!groupJid) return { dikirim: false, error: 'Grup WA belum diatur' };
  const cust = custs?.[0] || {};
  const text = await susunRecap({
    userId: uid, ro: order, product,
    customerNama: cust.nama || order.customer_nama, customerAlamat: cust.alamat || order.alamat,
  });
  await sendWA(product?.wa_session_id || uid, groupJid, text, true);
  return { dikirim: true };
}

module.exports = async function handler(req, res) {
  const uid = requireUser(req, res);
  if (!uid) return;
  if (!SB_URL || !SB_KEY) return res.status(500).json({ error: 'Env Supabase belum diset' });
  res.setHeader('Cache-Control', 'no-store');

  const action = String(req.query?.action || '');
  try {
    if (req.method === 'GET' && action === 'bukti') {
      const id = req.query?.id;
      if (!isUuid(id)) return res.status(400).json({ error: 'id tidak valid' });
      const order = await ambilOrder(uid, id);
      if (!order) return res.status(404).json({ error: 'Order tidak ditemukan' });

      // Path yang boleh dibuka: bukti terbaru atau yang ada di riwayat order ini saja
      const boleh = [order.bukti_path, ...((order.bukti_info?.riwayat || []).map(r => r.path))].filter(Boolean);
      const path = req.query?.path ? String(req.query.path) : order.bukti_path;
      if (!path || !boleh.includes(path)) return res.status(404).json({ error: 'Foto bukti tidak ada' });

      const r = await fetch(`${SB_URL}/storage/v1/object/sign/${BUCKET}/${path.split('/').map(encodeURIComponent).join('/')}`, {
        method: 'POST', headers: H(), body: JSON.stringify({ expiresIn: 600 }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.signedURL) return res.status(502).json({ error: 'Gagal membuat link foto' });
      return res.status(200).json({ url: `${SB_URL}/storage/v1${d.signedURL.startsWith('/') ? '' : '/'}${d.signedURL}` });
    }

    if (req.method === 'POST' && (action === 'acc' || action === 'tolak')) {
      const body = readBody(req);
      if (!isUuid(body.id)) return res.status(400).json({ error: 'id tidak valid' });
      const order = await ambilOrder(uid, body.id);
      if (!order) return res.status(404).json({ error: 'Order tidak ditemukan' });
      if (order.bayar !== 'transfer') return res.status(400).json({ error: 'Order ini bukan bayar transfer' });

      const alasan = String(body.alasan || '').trim().slice(0, 300);
      const now = new Date().toISOString();
      const patch = action === 'acc'
        ? { qc_status: 'acc', qc_at: now, qc_catatan: alasan || null, updated_at: now }
        : { qc_status: 'ditolak', qc_at: now, qc_catatan: alasan || null, updated_at: now };
      await sb(`repeat_orders?id=eq.${order.id}&user_id=eq.${encodeURIComponent(uid)}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(patch),
      });

      // Transfer baru dihitung closing setelah ACC (sama dengan Botwa) → recap ke grup WA sekarang.
      // Hanya sekali: kalau order ini sebelumnya sudah ACC, tidak dikirim ulang.
      let recap = { dikirim: false };
      if (action === 'acc' && order.qc_status !== 'acc') {
        try { recap = await kirimRecapGrup(uid, { ...order, ...patch }); }
        catch (e) { recap = { dikirim: false, error: e.message }; }
      }

      let wa = { dikirim: false };
      if (body.kirim_wa) {
        const text = action === 'acc'
          ? `Pembayaran kakak sudah kami terima ✅ Terima kasih kak, pesanan${order.product_nama ? ` ${order.product_nama}` : ''}${order.qty ? ` ${order.qty} pcs` : ''} segera kami proses ya 🙏`
          : `Mohon maaf kak, bukti transfernya belum bisa kami konfirmasi${alasan ? ` (${alasan})` : ''} 🙏 Boleh dicek lagi dan kirim ulang foto bukti transfernya di sini ya kak.`;
        try { await kirimKeCustomer(uid, order, text); wa = { dikirim: true }; }
        catch (e) { wa = { dikirim: false, error: e.message }; }
      }
      return res.status(200).json({ ok: true, qc_status: patch.qc_status, wa, recap });
    }

    return res.status(400).json({ error: 'Aksi tidak dikenal' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
