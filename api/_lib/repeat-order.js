/**
 * CRM Repeat Order Helpers
 * - getOrderNumber: daily order counter for closing recap
 * - buildClosingMessage: structured group recap (for internal WA group)
 * - buildCustomerConfirmMsg: customer-facing order confirmation
 */

const { sbGet } = require('./helpers');

/* ── NOMOR URUT ORDER HARIAN ──────────────────────────────── */
async function getOrderNumber(userId) {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const rows = await sbGet('conversations',
    `?user_id=eq.${userId}&status=eq.selesai&last_msg_at=gte.${today}T00:00:00Z&select=id`
  ).catch(() => []);
  return rows.length + 1; // +1 karena yang sekarang baru mau di-close
}

/* ── BUILD CLOSING RECAP MESSAGE (untuk grup internal) ───── */
function buildClosingMessage({ nomorUrut, customer, alamat, ongkir, product, keluhan, metode, qty, csNama }) {
  const h          = ongkir?.harga      || 0;
  const ongkirAsli = ongkir?.ongkirAsli || 0;
  const ongkirPromo= ongkir?.ongkirPromo|| 0;
  const potongan   = ongkirAsli - ongkirPromo;
  const feeCOD     = ongkir?.feeCOD    || 0;
  const diskon     = 0;
  const ekspLabel  = (ongkir?.ekspedisi || 'KURIR').toUpperCase();
  const area       = ongkir?.area || {};
  const isCOD      = (metode || '').toLowerCase() !== 'transfer';
  const total      = isCOD ? (h + ongkirPromo + feeCOD) : (h + ongkirPromo);
  const no         = String(nomorUrut).padStart(2, '0');
  const cs         = (csNama || 'CS').toUpperCase();

  const formula = isCOD
    ? `${h}+${ongkirPromo}+${feeCOD}=${total}`
    : `${h}+${ongkirPromo}=${total}`;

  return `No. ${no}. ${ekspLabel}-MENG

Nama   : ${(customer?.nama || '').toUpperCase()}
No. Hp : ${customer?.wa_number || ''}
Alamat : ${(alamat || '-').toUpperCase()}|Pengirim CS ${cs}|${ongkirAsli}|${potongan}|${feeCOD}|${diskon}|${h}

${(area.kelurahan || '').toUpperCase()}
${(area.kecamatan || '').toUpperCase()}
${(area.kota      || '').toUpperCase()}
${(area.provinsi  || '').toUpperCase()}
${area.kodePos    || ''}

Jumlah pesanan: ${qty} ${(product?.nama || 'PRODUK').toUpperCase()}
Pembayaran: ${isCOD ? `COD ${ekspLabel}-MENG` : 'TRANSFER'}
Total pembayaran: ${formula}

${(product?.nama || 'PRODUK').toUpperCase()} ${qty} CS ${cs}

KELUHAN: ${keluhan || 'tidak disebutkan'}`.trim();
}

/* ── BUILD CUSTOMER CONFIRMATION MESSAGE ─────────────────── */
function buildCustomerConfirmMsg({ customer, alamat, area, qty, productNama, satuan, isCOD, ekspLabel, harga, ongkirAsli, ongkirPromo, feeCOD }) {
  const satuanLabel = satuan || 'pcs';
  const h  = harga       || 0;
  const op = ongkirPromo || 0;
  const oa = ongkirAsli  || op;
  const fc = isCOD ? (feeCOD || 0) : 0;
  const total = h + op + fc;

  const parts    = isCOD && fc > 0 ? [h, op, fc] : [h, op];
  const totalStr = `${parts.join('+')}=${total}`;

  return `✅ *Konfirmasi Order ${productNama || 'Produk'}*

*Nama:* ${customer?.nama || '-'}
*No. HP:* ${customer?.wa_number || '-'}
*Alamat:* ${alamat || '-'}

*Kelurahan/Desa:* ${area?.kelurahan || '-'}
*Kecamatan:* ${area?.kecamatan || '-'}
*Kabupaten:* ${area?.kota || '-'}
*Provinsi:* ${area?.provinsi || '-'}
*Kode Pos:* ${area?.kodePos || '-'}

*Jumlah Pesanan:* ${qty} ${satuanLabel} ${productNama || '-'}
*Pembayaran:* ${isCOD ? 'COD' : 'Transfer'} ${ekspLabel}
*Total Pembayaran:* ${totalStr}

Sudah bener kak? 😊`;
}

module.exports = {
  getOrderNumber,
  buildClosingMessage,
  buildCustomerConfirmMsg,
};
