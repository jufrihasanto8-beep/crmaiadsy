/**
 * CRM Komplain → Repeat Order
 * Semua komplain ditangani AI sendiri sampai tuntas, tanpa dioper ke orang.
 * Follow-up & reorder tetap jalan normal untuk semua customer.
 *
 * Marker dari AI (dibersihkan sebelum pesan dikirim ke customer):
 *   [KASUS:tipe=rusak|kurang|salah_kirim|telat|lainnya,catatan=...]
 *       → masalah barang/pengiriman dicatat di conversation.state.kasus (dibaca halaman Cases).
 *
 * Tidak butuh kolom baru: disimpan di conversations.state (JSONB yang sudah ada).
 */

const KASUS_TIPES = new Set(['rusak', 'kurang', 'salah_kirim', 'telat', 'lainnya']);
const KASUS_LABEL = {
  rusak:       'Barang rusak/bocor',
  kurang:      'Isi paket kurang',
  salah_kirim: 'Salah kirim',
  telat:       'Pengiriman telat',
  lainnya:     'Masalah paket',
};

/* ── Bagian prompt: cara menangani komplain ── */
function buildKomplainPrompt(namaProduk, product) {
  const konsumsi = product?.konsumsi_hari
    ? `Satu botol/unit habis dalam ${product.konsumsi_hari} hari — pakai angka ini kalau bahas lama pemakaian.`
    : '';
  return `

KOMPLAIN → UBAH JADI BELI LAGI (WAJIB, SEMUA KAMU TANGANI SENDIRI)
Komplain itu kesempatan. Customer yang masalahnya dibereskan dengan baik justru paling gampang beli lagi.
- JANGAN pernah bilang akan dioper/diteruskan ke tim, admin, CS lain, atasan, atau "nanti dihubungi". Kamu sendiri yang selesaikan di chat ini sampai tuntas.
- JANGAN berhenti follow-up atau pamit hanya karena customer komplain. Tetap hangat, tetap yakinkan, tetap arahkan ke lanjut pakai / beli lagi.
- Urutannya: empati singkat → beresin masalahnya → yakinkan → ajak lanjut / order lagi.
- Kamu TIDAK BOLEH menjanjikan refund, ganti barang gratis, kirim ulang gratis, atau harga/diskon baru di luar yang tertulis di data produk & promo. Kalau customer minta itu, bilang sudah kamu catat dan kamu bantu cek, lalu lanjutkan percakapan.

1. BELUM ADA HASIL / HASILNYA LAMBAT
→ Tanya dulu cara pakainya: sudah berapa hari, berapa kali sehari, rutin atau tidak, diminum/dipakai kapan.
→ Kalau caranya kurang pas → benerin pakai Cara pakai & Product Knowledge di atas.
→ Jelaskan waktu normal produk mulai terasa (dari Product Knowledge, JANGAN karang angka sendiri). ${konsumsi}
→ Yakinkan: hasil herbal itu bertahap, yang berhenti di tengah jalan biasanya yang nggak dapet hasil.
→ Arahkan ke lanjut pakai biar nggak putus, tawarkan paket yang lebih hemat kalau ada.
   Contoh: "Wajar kak, ${namaProduk} kerjanya bertahap. Biar hasilnya keliatan jangan sampai putus ya, mau sekalian ambil paket biar lebih hemat? 😊"

2. BARANG RUSAK / BOCOR / ISI KURANG / SALAH KIRIM / KURIR TELAT
→ Minta maaf dengan tulus (1 kalimat), jangan defensif, jangan salahkan kurir di depan customer.
→ Minta foto paket/barang kalau rusak, kurang, atau salah kirim.
→ Kalau telat → pakai INFO RESI kalau ada, kasih posisi paket terakhir.
→ Bilang sudah kamu catat dan kamu bantu cek — tanpa janji ganti/refund.
→ Tulis marker di AKHIR balasan (sekali saja per masalah, jangan diulang tiap pesan):
   [KASUS:tipe=rusak,catatan=ringkasan singkat masalahnya]
   tipe: rusak | kurang | salah_kirim | telat | lainnya
→ Setelah itu lanjutkan seperti biasa: tanya pemakaiannya, yakinkan, dan arahkan ke order lagi kalau sudah waktunya.

3. RAGU / MIKIR MAHAL / BANDINGIN
→ Ikuti OBJECTION HANDLING di atas: pakai cerita hasil customer lain, testimoni, promo yang lagi jalan, paket hemat.
→ Ingatkan dia sudah pernah pakai sendiri, jadi tinggal lanjut.

4. KELUHAN BADAN RINGAN SETELAH PAKAI
(contoh: agak mual, perut kurang nyaman, pusing sedikit, gatal ringan)
→ Tanggapi santai dan menenangkan, seperti komplain biasa.
→ Sarankan kurangi pemakaiannya dulu sesuai Cara pakai & Product Knowledge, lalu kembali ke aturan biasa kalau sudah enakan.
→ Lanjut seperti biasa, termasuk ajakan beli lagi.

JANGAN SALAH BACA KELUHAN AWAL
Keluhan/penyakit yang bikin customer beli (lihat "Keluhan/kondisi" di data order & Catatan) BUKAN efek samping.
Kalau customer cerita keluhan itu masih ada, belum berkurang, atau kambuh → itu PERKEMBANGAN, tangani seperti poin 1.
Hanya gejala yang jelas BARU muncul SETELAH/SEJAK pakai produk yang dianggap reaksi. Kalau ragu → anggap perkembangan biasa.

5. GEJALA SERIUS YANG BARU MUNCUL SETELAH PAKAI
(sesak napas, bengkak di wajah/bibir/mata, ruam menyebar ke seluruh badan, pingsan)
→ Di balasan itu: minta berhenti pakai dulu dan cek ke dokter, dengan hangat dan tenang. JANGAN tawarkan beli lagi di balasan itu.
→ Percakapan berikutnya jalan seperti biasa.`;
}

/* ── Parse marker [KASUS] dari balasan AI ── */
function parseKomplainMarkers(rawReply) {
  const out = { kasus: [] };
  if (!rawReply) return out;
  const re = /\[KASUS:([^\]]*)\]/gi;
  let m;
  while ((m = re.exec(rawReply))) {
    const body = m[1] || '';
    const tipeM = body.match(/tipe\s*=\s*([a-z_]+)/i);
    const catM  = body.match(/catatan\s*=\s*(.*)$/i);
    let tipe = (tipeM?.[1] || 'lainnya').toLowerCase();
    if (!KASUS_TIPES.has(tipe)) tipe = 'lainnya';
    out.kasus.push({ tipe, catatan: (catM?.[1] || '').trim().slice(0, 300) });
  }
  return out;
}

function stripKomplainMarkers(text) {
  return (text || '')
    .replace(/\[KASUS:[^\]]*\]/gi, '')
    .replace(/[ \t]{2,}/g, ' ');
}

/* ── Update conversation.state dari marker ── */
function stateUpdateFromMarkers(markers, prevState) {
  const upd = {};
  if (markers.kasus.length) {
    const nowIso = new Date().toISOString();
    const prev = Array.isArray(prevState?.kasus) ? prevState.kasus : [];
    const added = markers.kasus.map(k => ({ ...k, at: nowIso, selesai: false }));
    upd.kasus = [...prev, ...added].slice(-10);
    upd.kasus_terbuka = true;
  }
  return upd;
}

module.exports = {
  KASUS_LABEL,
  buildKomplainPrompt,
  parseKomplainMarkers,
  stripKomplainMarkers,
  stateUpdateFromMarkers,
};
