/**
 * Recap repeat order ke grup WA — format sama dengan recap closing Botwa
 * (buildClosingMessage di ./repeat-order).
 *
 * Kapan dikirim (sama dengan Botwa: transfer baru closing setelah di-ACC):
 *  - COD      → saat pelanggan konfirmasi order (webhook)
 *  - Transfer → saat bukti TF di-ACC di halaman QC Transfer (api/qc-transfer.js)
 *
 * Rincian harga & alamat disimpan di repeat_orders.rincian saat konfirmasi
 * (sql/2026-12-29-ro-rincian.sql), supaya recap saat ACC memakai angka yang sama
 * dengan yang dikonfirmasi pelanggan. Kalau kolom belum ada → dihitung ulang dari
 * order terakhir pelanggan.
 */
const { sbGet } = require('./helpers');
const { buildClosingMessage } = require('./repeat-order');
const { hitungRepeat } = require('./repeat-calc');
const { phoneInFilter } = require('./phone');

/** Rincian untuk recap, dari data saat konfirmasi order */
function buatRincian({ hitung, total, bayar, ekspedisi, customerAlamat, lastOrder, keluhan }) {
  const al = (customerAlamat && typeof customerAlamat === 'object') ? customerAlamat : {};
  const lo = lastOrder || {};
  const isCOD = bayar !== 'transfer';
  return {
    harga:       hitung ? hitung.hargaAfter : (Number(total) || 0),
    ongkirAsli:  hitung ? hitung.ongkirAsli : 0,
    ongkirPromo: hitung ? hitung.ongkirAfter : 0,
    feeCOD:      hitung && isCOD ? hitung.feeCOD : 0,
    ekspedisi:   ekspedisi || '',
    jalan:       al.jalan || lo.alamat || '',
    area: {
      kelurahan: al.kelurahan || lo.kelurahan || '',
      kecamatan: al.kecamatan || lo.kecamatan || '',
      kota:      al.kabupaten || al.kota || lo.kabupaten || '',
      provinsi:  al.provinsi || lo.provinsi || '',
      kodePos:   al.kodepos || al.kodePos || al.kode_pos || '',
    },
    keluhan: keluhan || lo.keluhan || '',
  };
}

/** Awal hari ini (WIB) sebagai ISO */
function awalHariWIB() {
  return new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10) + 'T00:00:00+07:00';
}

/**
 * Nomor urut closing repeat order hari ini (WIB) untuk toko ini:
 * COD yang dikonfirmasi hari ini + transfer yang di-ACC hari ini.
 * Dipanggil SETELAH order ini tercatat (insert COD / patch ACC), jadi sudah termasuk.
 */
async function nomorUrutHariIni(userId) {
  const start = encodeURIComponent(awalHariWIB());
  const [cod, tf] = await Promise.all([
    sbGet('repeat_orders', `?user_id=eq.${userId}&created_at=gte.${start}&or=(bayar.is.null,bayar.neq.transfer)&select=id`).catch(() => []),
    sbGet('repeat_orders', `?user_id=eq.${userId}&bayar=eq.transfer&qc_status=eq.acc&qc_at=gte.${start}&select=id`).catch(() => []),
  ]);
  return Math.max(1, cod.length + tf.length);
}

/** Order terakhir pelanggan (tabel orders), utamakan produk yang sama */
async function orderTerakhir(userId, phone, productId) {
  const hp = phoneInFilter('nomer_hp', phone);
  const sel = `&order=tanggal.desc.nullslast,created_at.desc&limit=1`;
  let rows = [];
  if (productId) rows = await sbGet('orders', `?user_id=eq.${userId}&${hp}&product_id=eq.${productId}${sel}`).catch(() => []);
  if (!rows.length) rows = await sbGet('orders', `?user_id=eq.${userId}&${hp}${sel}`).catch(() => []);
  return rows[0] || null;
}

/**
 * Susun teks recap grup untuk satu repeat order.
 * @param ro       baris repeat_orders (qty, bayar, total_harga, ekspedisi, alamat, rincian?, customer_*)
 * @param product  baris products (nama, persona_cs_nama, harga, harga_bundling, diskon_repeat_rules)
 * @param rincian  opsional; default ro.rincian, atau dihitung ulang dari order terakhir
 */
async function susunRecap({ userId, ro, product, rincian, customerNama, customerAlamat, keluhan }) {
  let r = rincian || ro.rincian || null;
  if (!r) {
    const lo = await orderTerakhir(userId, ro.customer_phone, ro.product_id);
    const hitung = lo && product ? hitungRepeat(product, lo, ro.qty || 1, null) : null;
    // Total yang tersimpan (yang dikonfirmasi pelanggan) tetap jadi pegangan
    const cocok = hitung && Number(ro.total_harga) === (ro.bayar === 'transfer' ? hitung.totalTF : hitung.totalCOD);
    r = buatRincian({
      hitung: cocok ? hitung : null, total: ro.total_harga, bayar: ro.bayar,
      ekspedisi: ro.ekspedisi, customerAlamat: customerAlamat || ro.alamat, lastOrder: lo, keluhan,
    });
  }
  const nomorUrut = await nomorUrutHariIni(userId);
  return buildClosingMessage({
    nomorUrut,
    customer: { nama: customerNama || ro.customer_nama || '', wa_number: ro.customer_phone || '' },
    alamat:   r.jalan || '-',
    ongkir:   { harga: r.harga, ongkirAsli: r.ongkirAsli, ongkirPromo: r.ongkirPromo, feeCOD: r.feeCOD, ekspedisi: r.ekspedisi, area: r.area || {} },
    product:  product || { nama: ro.product_nama },
    keluhan:  r.keluhan || '-',
    metode:   ro.bayar === 'transfer' ? 'Transfer' : 'COD',
    qty:      ro.qty || 1,
    csNama:   product?.persona_cs_nama || 'CS',
  });
}

/** Repeat order ini sudah dihitung closing? COD langsung; transfer hanya setelah ACC. */
function isClosing(ro) {
  if (!ro) return false;
  if (ro.bayar !== 'transfer') return true;
  return ro.qc_status === 'acc' || (ro.qc_status == null && ro.status !== 'pending');
}

module.exports = { buatRincian, susunRecap, nomorUrutHariIni, orderTerakhir, isClosing };
