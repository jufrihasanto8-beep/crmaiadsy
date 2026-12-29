/**
 * QC Transfer (CRM) — bukti transfer untuk repeat order yang bayar Transfer.
 *
 * Alur:
 *  1. Repeat order Transfer dibuat → repeat_orders.qc_status = 'menunggu_bukti'
 *  2. Customer kirim foto bukti TF di WA → webhook memanggil simpanBuktiTF():
 *     foto di-upload ke bucket PRIVAT "bukti-tf" (path: <user_id>/<repeat_order_id>_<ts>.<ext>),
 *     qc_status → 'perlu_cek', nominal/bank yang terbaca AI disimpan di bukti_info.
 *  3. Admin cek di halaman QC Transfer → ACC ('acc') atau Tolak ('ditolak').
 *     Bukti setelah ditolak → masuk lagi sebagai 'perlu_cek'.
 *
 * Kolom ada di sql/2026-12-29-qc-transfer.sql. Kalau SQL belum dijalankan, semua
 * fungsi di sini gagal diam-diam (tidak mengganggu balasan AI / penyimpanan order).
 */
const { SUPABASE_URL, SUPABASE_SERVICE_KEY, sbGet, sbPatch } = require('./helpers');

const BUCKET = 'bukti-tf';
const WINDOW_DAYS = 14;              // bukti hanya dicocokkan ke repeat order 14 hari terakhir
const MAX_RIWAYAT = 10;
const QC_TERBUKA = ['menunggu_bukti', 'perlu_cek', 'ditolak'];

/** Repeat order Transfer milik customer ini yang masih menunggu / perlu bukti (terbaru) */
async function cariOrderTungguBukti(userId, customerId) {
  if (!userId || !customerId) return null;
  const since = new Date(Date.now() - WINDOW_DAYS * 864e5).toISOString();
  const rows = await sbGet('repeat_orders',
    `?user_id=eq.${userId}&customer_id=eq.${customerId}&bayar=eq.transfer` +
    `&qc_status=in.(${QC_TERBUKA.join(',')})&created_at=gte.${since}` +
    `&order=created_at.desc&limit=1&select=id,qc_status,total_harga,bukti_path,bukti_info,bukti_at,product_nama,qty`
  ).catch(() => []);
  return rows[0] || null;
}

/** Upload data URL gambar ke bucket privat. Return path, atau null kalau gagal. */
async function uploadBukti(userId, orderId, mediaUrl) {
  if (!mediaUrl || !mediaUrl.startsWith('data:image')) return null;
  const m = mediaUrl.match(/^data:image\/([a-z0-9]+);base64,/i);
  const ext = (m?.[1] || 'jpeg').toLowerCase();
  const buf = Buffer.from(mediaUrl.replace(/^data:image\/[a-z0-9]+;base64,/i, ''), 'base64');
  const path = `${userId}/${orderId}_${Date.now()}.${ext}`;
  try {
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        apikey: SUPABASE_SERVICE_KEY,
        'Content-Type': `image/${ext}`,
        'x-upsert': 'true',
      },
      body: buf,
    });
    if (!r.ok) {
      console.error(`[qc-tf] Upload gagal (${r.status})`);
      return null;
    }
    return path;
  } catch (e) {
    console.error('[qc-tf] Upload error:', e.message);
    return null;
  }
}

/**
 * Dipanggil webhook untuk setiap gambar dari customer.
 * Hanya bertindak kalau ada repeat order Transfer yang menunggu bukti, dan gambarnya
 * terbaca sebagai bukti TF (atau gagal dibaca sama sekali → tetap dicatat supaya admin cek).
 * @returns {Promise<null | {order: object, path: string|null, nominal: number|null, cocok: boolean|null}>}
 */
async function simpanBuktiTF({ userId, customer, imageAnalysis, mediaUrl }) {
  try {
    const tipe = imageAnalysis?.tipe || null;
    // Foto produk / KTP / lainnya bukan bukti TF. Gambar yang gagal dianalisa (null) tetap
    // dianggap calon bukti kalau memang ada order yang menunggu bukti.
    if (imageAnalysis && tipe !== 'bukti_tf') return null;

    const order = await cariOrderTungguBukti(userId, customer?.id);
    if (!order) return null;

    const path = await uploadBukti(userId, order.id, mediaUrl);
    const nominal = parseInt(String(imageAnalysis?.nominal ?? '').replace(/\D/g, ''), 10) || null;
    const total = Number(order.total_harga) || null;
    const cocok = nominal && total ? nominal === total : null;

    const infoLama = order.bukti_info || {};
    const riwayat = Array.isArray(infoLama.riwayat) ? infoLama.riwayat : [];
    if (order.bukti_path) {
      riwayat.push({
        path: order.bukti_path,
        nominal: infoLama.nominal ?? null,
        bank: infoLama.bank ?? null,
        at: order.bukti_at || null,
        status_saat_itu: order.qc_status,
      });
    }

    await sbPatch('repeat_orders', `?id=eq.${order.id}&user_id=eq.${userId}`, {
      qc_status: 'perlu_cek',
      bukti_path: path || order.bukti_path || null,
      bukti_at: new Date().toISOString(),
      bukti_info: {
        nominal,
        bank: imageAnalysis?.bank || null,
        tanggal_tf: imageAnalysis?.tanggal || null,
        nama_pengirim: imageAnalysis?.nama_pengirim || null,
        terbaca_ai: !!imageAnalysis,
        upload_gagal: !path,
        nominal_cocok: cocok,
        riwayat: riwayat.slice(-MAX_RIWAYAT),
      },
      updated_at: new Date().toISOString(),
    });
    console.log(`[qc-tf] Bukti TF masuk QC: repeat_order ${order.id} (nominal ${nominal ?? '?'} vs total ${total ?? '?'})`);
    return { order, path, nominal, cocok };
  } catch (e) {
    console.error('[qc-tf] Gagal simpan bukti TF:', e.message);
    return null;
  }
}

/** Tandai repeat order Transfer baru sebagai menunggu bukti. Gagal diam-diam. */
async function tandaiMenungguBukti(orderId, userId) {
  if (!orderId) return;
  await sbPatch('repeat_orders', `?id=eq.${orderId}&user_id=eq.${userId}`, { qc_status: 'menunggu_bukti' })
    .catch(e => console.error('[qc-tf] Gagal set menunggu_bukti:', e.message));
}

module.exports = { simpanBuktiTF, tandaiMenungguBukti, cariOrderTungguBukti, BUCKET };
