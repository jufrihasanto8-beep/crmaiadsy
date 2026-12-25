/**
 * Kalkulasi harga repeat order + cek ketersediaan COD.
 *
 * Dipakai di 2 tempat supaya angkanya SAMA:
 * 1. Tabel "KALKULASI REPEAT ORDER" yang disuntik ke prompt AI
 * 2. Saat AI menulis [REPEAT_ORDER_CONFIRMED:...] → total dihitung ulang oleh sistem,
 *    angka total dari AI tidak dipakai lagi.
 */

const { resolveHargaBundling } = require('./wilayah');

const FEE_COD_PERSEN = 0.05; // sama dengan rumus lama di webhook-baileys

function getRuleForQty(rules, q) {
  if (!Array.isArray(rules) || !rules.length) return null;
  const sorted = [...rules].sort((a, b) => a.qty - b.qty);
  let match = null;
  for (const r of sorted) { if (r.qty <= q) match = r; }
  return match;
}

function applyDiskon(nilai, tipe, base) {
  if (!nilai || nilai <= 0) return 0;
  return tipe === 'rupiah' ? Math.min(nilai, base) : Math.round(base * nilai / 100);
}

/**
 * Hitung rincian harga repeat order untuk qty tertentu.
 * ongkirAsli: ongkir normal per pengiriman (default: ongkir order terakhir).
 */
function hitungRepeat(product, latestOrder, qty, ongkirAsliOverride = null) {
  const q          = Math.max(1, parseInt(qty) || 1);
  const ongkirAsli = ongkirAsliOverride != null ? Number(ongkirAsliOverride) || 0 : (Number(latestOrder?.ongkir) || 0);
  const rules      = Array.isArray(product?.diskon_repeat_rules) ? product.diskon_repeat_rules : [];
  const hargaQ     = resolveHargaBundling(product, q) || (product?.harga || 0) * q;
  const rule       = getRuleForQty(rules, q);
  const dProdukRp  = applyDiskon(rule?.produk_nilai, rule?.produk_tipe, hargaQ);
  const dOngkirRp  = applyDiskon(rule?.ongkir_nilai, rule?.ongkir_tipe, ongkirAsli);
  const hargaAfter = hargaQ - dProdukRp;
  const ongkirAfter = ongkirAsli - dOngkirRp;
  const totalTF    = hargaAfter + ongkirAfter;
  const feeCOD     = Math.ceil(totalTF * FEE_COD_PERSEN);
  const totalCOD   = totalTF + feeCOD;
  const totalAwal  = (latestOrder?.harga_produk || product?.harga || 0) * q + ongkirAsli;
  const hematRp    = totalAwal - totalTF;
  const hematPct   = totalAwal > 0 ? Math.round(hematRp / totalAwal * 100) : 0;
  return { qty: q, hargaQ, dProdukRp, hargaAfter, ongkirAsli, dOngkirRp, ongkirAfter, totalTF, feeCOD, totalCOD, hematRp, hematPct };
}

function variasiHp(wa) {
  const n = String(wa || '').replace(/\D/g, '');
  if (!n) return [];
  const set = new Set([n]);
  if (n.startsWith('62')) set.add('0' + n.slice(2));
  if (n.startsWith('0')) set.add('62' + n.slice(1));
  return [...set];
}

function wilayahDariAlamat(alamat) {
  if (!alamat || typeof alamat !== 'object') return null;
  const parts = [alamat.kelurahan, alamat.kecamatan, alamat.kabupaten || alamat.kota, alamat.provinsi].filter(Boolean);
  // Minimal kecamatan / kabupaten supaya pencarian wilayah masuk akal
  if (!alamat.kecamatan && !(alamat.kabupaten || alamat.kota)) return null;
  return parts.join(', ');
}

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Cek apakah COD boleh ditawarkan untuk repeat order ini.
 * COD hanya diblok kalau ADA bukti:
 *  - nomor ini pernah retur (status_resi RETUR di tabel orders)
 *  - kurir untuk wilayah customer tidak mendukung COD (data tarif Mengantar)
 * Kalau tidak ada data untuk memastikan → COD tetap boleh (perilaku lama).
 *
 * deps: { sbGet, hitungOngkir } — dioper dari webhook supaya tidak circular import.
 * Hasil: { ok: boolean, alasan: string, eksp: string|null, at: iso }
 */
async function cekCodRepeat({ userId, waNumber, customer, latestOrder, product, ekspedisi }, deps) {
  const at = new Date().toISOString();
  const eksp = ekspedisi || latestOrder?.ekspedisi || null;

  // 1. Pernah retur → tidak ditawari COD
  try {
    const hps = variasiHp(waNumber);
    if (hps.length && deps?.sbGet) {
      const retur = await deps.sbGet('orders',
        `?user_id=eq.${userId}&nomer_hp=in.(${hps.map(encodeURIComponent).join(',')})&status_resi=eq.RETUR&select=id&limit=1`
      ).catch(() => []);
      if (retur.length) return { ok: false, alasan: 'pernah_retur', eksp, at };
    }
  } catch (_) {}

  // 2. Cek dukungan COD kurir ke wilayah customer
  try {
    const wilayah = wilayahDariAlamat(customer?.alamat);
    if (wilayah && deps?.hitungOngkir) {
      const hasil = await deps.hitungOngkir(wilayah, product, 1, null);
      const rates = Array.isArray(hasil?.allRates) ? hasil.allRates.filter(r => typeof r.cod_supported === 'boolean') : [];
      if (rates.length) {
        const rate = eksp ? rates.find(r => norm(r.nama).includes(norm(eksp)) || norm(eksp).includes(norm(r.nama))) : null;
        if (rate) return { ok: rate.cod_supported, alasan: rate.cod_supported ? 'kurir_cod' : 'wilayah_tanpa_cod', eksp, at };
        const adaCod = rates.some(r => r.cod_supported);
        return { ok: adaCod, alasan: adaCod ? 'ada_kurir_cod' : 'wilayah_tanpa_cod', eksp, at };
      }
    }
  } catch (_) {}

  // 3. Tidak ada data → perilaku lama (COD boleh)
  const pernahCod = Number(latestOrder?.jumlah_cod) > 0 || /cod/i.test(String(latestOrder?.payment || ''));
  return { ok: true, alasan: pernahCod ? 'pernah_cod' : 'tidak_terverifikasi', eksp, at };
}

module.exports = { hitungRepeat, cekCodRepeat, getRuleForQty, applyDiskon, FEE_COD_PERSEN };
