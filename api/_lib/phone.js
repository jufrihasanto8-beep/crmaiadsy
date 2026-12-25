/**
 * Satu aturan nomor HP untuk semua jalur: format 62xxxxxxxx (hanya angka).
 * Dipakai saat SIMPAN (orders.nomer_hp, customers.wa_number) dan saat CARI.
 * Nomor LID WhatsApp (bukan nomor HP, > 13 digit) dibiarkan apa adanya.
 */
function normalizePhone(p) {
  if (p == null) return '';
  const raw = String(p).split('@')[0];
  let n = raw.replace(/\D/g, '');
  if (!n) return '';
  if (n.startsWith('00')) n = n.slice(2);
  if (n.startsWith('0')) n = '62' + n.slice(1);
  if (!n.startsWith('62')) n = '62' + n;
  if (n.length > 14) return raw.replace(/\D/g, ''); // LID WhatsApp, bukan nomor HP
  return n;
}

/** Variasi format untuk mencari data lama yang belum dirapikan: 62xxx, 0xxx */
function phoneVariants(p) {
  const n = normalizePhone(p);
  if (!n) return [];
  const set = new Set([n]);
  if (n.startsWith('62')) set.add('0' + n.slice(2));
  const rawDigits = String(p || '').split('@')[0].replace(/\D/g, '');
  if (rawDigits) set.add(rawDigits);
  return [...set];
}

/** Filter PostgREST: kolom=in.(62xxx,0xxx) */
function phoneInFilter(column, p) {
  const v = phoneVariants(p);
  if (!v.length) return `${column}=eq.__kosong__`;
  return `${column}=in.(${v.map(x => encodeURIComponent(x)).join(',')})`;
}

module.exports = { normalizePhone, phoneVariants, phoneInFilter };
