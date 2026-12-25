/**
 * Voucher — detect, validate, apply, redeem spin wheel voucher codes
 */

const { sbGet, sbPatch } = require('./helpers');

const VOUCHER_PATTERN = /\bTA-[A-Z0-9]{6}\b/;
const VOUCHER_EXPIRY_DAYS = 30;

/* ── Detect voucher code in message ── */
function detectVoucher(message) {
  const match = (message || '').match(VOUCHER_PATTERN);
  return match ? match[0] : null;
}

/* ── Validate voucher — check exists, not expired, not redeemed, match customer phone ── */
async function validateVoucher(code, customerPhone) {
  if (!code) return { valid: false, error: 'Kode voucher kosong' };

  const rows = await sbGet('spin_results',
    `?prize_code=eq.${encodeURIComponent(code)}&limit=1`
  ).catch(() => []);

  if (!rows.length) return { valid: false, error: 'Kode voucher tidak ditemukan' };

  const v = rows[0];

  // Check expired (30 days from created_at)
  const expiry = new Date(v.created_at);
  expiry.setDate(expiry.getDate() + VOUCHER_EXPIRY_DAYS);
  if (new Date() > expiry) return { valid: false, error: 'Voucher sudah expired', voucher: v };

  // Check already redeemed
  if (v.redeemed_at) return { valid: false, error: 'Voucher sudah pernah digunakan', voucher: v };

  // Check customer phone match — normalize both
  const normalize = (p) => (p || '').replace(/\D/g, '').replace(/^0/, '62').replace(/^\+/, '');
  if (v.customer_phone && customerPhone) {
    const vPhone = normalize(v.customer_phone);
    const cPhone = normalize(customerPhone);
    if (vPhone && cPhone && !vPhone.endsWith(cPhone.slice(-10)) && !cPhone.endsWith(vPhone.slice(-10))) {
      return { valid: false, error: 'Voucher ini bukan milik kamu kak', voucher: v };
    }
  }

  return { valid: true, voucher: v };
}

/* ── Helper: parse angka dari nama (5rb → 5000, 10.000 → 10000, 50000 → 50000) ── */
function parseNominal(str) {
  if (!str) return 0;
  const rbMatch = str.match(/(\d+)\s*r(?:ibu|b)/i);
  if (rbMatch) return parseInt(rbMatch[1]) * 1000;
  const jtMatch = str.match(/(\d+)\s*j(?:uta|t)/i);
  if (jtMatch) return parseInt(jtMatch[1]) * 1000000;
  const numMatch = str.match(/(\d[\d.]*)/);
  if (numMatch) return parseInt(numMatch[1].replace(/\./g, '')) || 0;
  return 0;
}

/* ── Parse discount from prize name ── */
function parseVoucherDiscount(prizeName) {
  if (!prizeName) return { type: 'none', value: 0 };
  const name = prizeName.toLowerCase();

  // Belum beruntung / coba lagi
  if (/belum beruntung|coba lagi/i.test(name)) return { type: 'none', value: 0 };

  // === ONGKIR ===
  // Gratis ongkir → 100% off ongkir
  if (/gratis\s*ongkir/i.test(name)) return { type: 'gratis_ongkir', value: 0 };

  // Potongan ongkir X% (misal "Potongan Ongkir 20%")
  const potPctMatch = name.match(/potongan\s*ongkir.*?(\d+)\s*%/);
  if (potPctMatch) return { type: 'potongan_ongkir_persen', value: parseInt(potPctMatch[1]) };

  // Potongan ongkir Rp X (misal "Potongan Ongkir 5rb")
  const potRpMatch = name.match(/potongan\s*ongkir/);
  if (potRpMatch) return { type: 'potongan_ongkir', value: parseNominal(name) };

  // === DISKON PRODUK ===
  // Diskon produk X% (misal "Diskon Produk 10%")
  const discProdMatch = name.match(/diskon\s*produk.*?(\d+)\s*%/);
  if (discProdMatch) return { type: 'diskon_produk_persen', value: parseInt(discProdMatch[1]) };

  // Diskon X% (generic — apply ke ongkir untuk backward compat)
  const pctMatch = name.match(/diskon\s*(\d+)\s*%/i);
  if (pctMatch) return { type: 'diskon_persen', value: parseInt(pctMatch[1]) };

  // === HADIAH / VOUCHER MANUAL ===
  // Voucher listrik / token PLN / pulsa → admin kasih manual
  if (/voucher|token|pulsa|listrik|pln|gopay|ovo|dana|e-?money/i.test(name)) {
    return { type: 'voucher_manual', value: parseNominal(name), label: prizeName };
  }

  // Hadiah produk → admin kirim manual (bonus produk gratis)
  if (/hadiah|bonus|gratis\s*(produk|barang|item)/i.test(name)) return { type: 'hadiah_produk', value: 0, label: prizeName };

  return { type: 'unknown', value: 0 };
}

/* ── Apply voucher discount to ongkir ── */
function applyVoucherToOngkir(ongkirPromo, prizeName) {
  const disc = parseVoucherDiscount(prizeName);
  switch (disc.type) {
    case 'gratis_ongkir':
      return 0;
    case 'potongan_ongkir':
      return Math.max(0, ongkirPromo - disc.value);
    case 'potongan_ongkir_persen':
      return Math.max(0, Math.round(ongkirPromo * (1 - disc.value / 100)));
    case 'diskon_persen':
      return Math.max(0, Math.round(ongkirPromo * (1 - disc.value / 100)));
    default:
      return ongkirPromo; // no discount
  }
}

/* ── Apply voucher discount to harga produk ── */
function applyVoucherToHarga(hargaProduk, prizeName) {
  const disc = parseVoucherDiscount(prizeName);
  if (disc.type === 'diskon_produk_persen') {
    return Math.max(0, Math.round(hargaProduk * (1 - disc.value / 100)));
  }
  return hargaProduk; // no discount on product price
}

/* ── Cek apakah voucher butuh handling manual oleh admin ── */
function isManualVoucher(prizeName) {
  const disc = parseVoucherDiscount(prizeName);
  return disc.type === 'voucher_manual' || disc.type === 'hadiah_produk';
}

/* ── Redeem voucher — mark as used ── */
async function redeemVoucher(code, orderId) {
  try {
    await sbPatch('spin_results', `?prize_code=eq.${encodeURIComponent(code)}`, {
      redeemed_at: new Date().toISOString(),
      redeemed_order_id: orderId || null,
    });
    console.log(`[voucher] Redeemed ${code} for order ${orderId}`);
    return true;
  } catch (e) {
    console.error(`[voucher] Redeem error: ${e.message}`);
    return false;
  }
}

/* ── Get active (unredeemed) voucher for customer phone ── */
async function getActiveVoucher(customerPhone) {
  if (!customerPhone) return null;
  const normalize = (p) => (p || '').replace(/\D/g, '').replace(/^0/, '62').replace(/^\+/, '');
  const phone = normalize(customerPhone);
  if (!phone) return null;

  // Cari voucher yang belum redeemed & belum expired
  const rows = await sbGet('spin_results',
    `?redeemed_at=is.null&customer_phone=like.*${phone.slice(-10)}*&order=created_at.desc&limit=5`
  ).catch(() => []);

  for (const v of rows) {
    const expiry = new Date(v.created_at);
    expiry.setDate(expiry.getDate() + VOUCHER_EXPIRY_DAYS);
    if (new Date() <= expiry && !/belum beruntung|coba lagi/i.test(v.prize_name)) {
      return v;
    }
  }
  return null;
}

module.exports = {
  VOUCHER_PATTERN,
  detectVoucher,
  validateVoucher,
  parseVoucherDiscount,
  applyVoucherToOngkir,
  applyVoucherToHarga,
  isManualVoucher,
  redeemVoucher,
  getActiveVoucher,
};
