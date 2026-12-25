/**
 * CRM Komplain → Repeat Order
 * Semua komplain ditangani AI sendiri sampai tuntas, tanpa dioper ke orang.
 *
 * Marker dari AI (dibersihkan sebelum pesan dikirim ke customer):
 *   [KASUS:tipe=rusak|kurang|salah_kirim|telat|lainnya,catatan=...]
 *       → masalah barang/pengiriman dicatat di conversation.state.kasus (dibaca halaman Cases).
 *         Follow-up tetap jalan.
 *   Reaksi badan serius → TIDAK dari marker, tapi dari klasifikasi AI terpisah (klasifikasiReaksi)
 *       yang membaca keluhan awal customer + riwayat chat. Hanya gejala serius yang BARU muncul
 *       SETELAH/SEJAK pakai produk yang dihitung. Keluhan awal (alasan dia beli) atau jawaban soal
 *       perkembangan bukan efek samping. Kalau ragu → bukan reaksi. Kalau terkonfirmasi, tawaran
 *       beli ulang & FU jualan dijeda (conversation.state.jeda_jual_sampai).
 *   [REAKSI_PULIH]
 *       → customer bilang reaksinya sudah hilang/aman → jeda dicabut.
 *
 * Tidak butuh kolom baru: semua disimpan di conversations.state (JSONB yang sudah ada).
 */

const JEDA_JUAL_HARI = 30;

const KASUS_TIPES = new Set(['rusak', 'kurang', 'salah_kirim', 'telat', 'lainnya']);
const KASUS_LABEL = {
  rusak:       'Barang rusak/bocor',
  kurang:      'Isi paket kurang',
  salah_kirim: 'Salah kirim',
  telat:       'Pengiriman telat',
  lainnya:     'Masalah paket',
};

/* ── Saringan awal: pesan menyebut gejala berat? ──
   Hanya untuk memutuskan perlu cek klasifikasi AI atau tidak (hemat panggilan AI).
   Cocok di sini BELUM berarti reaksi — bisa saja itu keluhan awal customer. */
const RE_REAKSI_BERAT = new RegExp([
  'sesak\\s*(napas|nafas)?',
  'susah\\s*(napas|nafas|bernapas|bernafas)',
  'sulit\\s*(napas|nafas|bernapas|bernafas)',
  '(napas|nafas)(nya)?\\s*(sesak|berat|tersengal)',
  'bengkak\\s*(di\\s*)?(muka|wajah|bibir|mata|lidah|tenggorokan|leher)',
  '(muka|wajah|bibir|mata|lidah)(nya|ku|saya)?\\s*(jadi\\s*)?bengkak',
  'pingsan',
  'kejang',
  'muntah\\s*(terus|darah|berkali|ga\\s*berhenti|gak\\s*berhenti|tidak\\s*berhenti)',
  'bab\\s*(berdarah|darah)',
  'berak\\s*darah',
  'kencing\\s*darah',
  'ruam\\s*(di\\s*)?(seluruh|sekujur|semua|menyebar|sebadan)',
  '(gatal|bentol|biduran|kaligata)\\s*(di\\s*)?(seluruh|sekujur|sebadan|satu\\s*badan)',
  'dada\\s*(nyeri|sakit|sesak)',
  'jantung\\s*(berdebar\\s*kencang|ga\\s*karuan)',
  'masuk\\s*(igd|ugd|rumah\\s*sakit|rs)',
  'dirawat\\s*(di\\s*)?(rs|rumah\\s*sakit)',
  'opname',
].join('|'), 'i');

function detectReaksiBerat(msg) {
  if (!msg || msg.length < 4) return false;
  return RE_REAKSI_BERAT.test(msg);
}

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
(contoh: agak mual, perut kurang nyaman, pusing sedikit, gatal ringan, sering BAK/BAB)
→ Tanggapi santai dan menenangkan, seperti komplain biasa.
→ Sarankan kurangi pemakaiannya dulu (misal dosisnya dikurangi / jangan saat perut kosong / minum air putih lebih banyak) sesuai Cara pakai & Product Knowledge, lalu pelan-pelan kembali ke aturan biasa kalau sudah enakan.
→ Follow-up dan ajakan beli lagi tetap jalan seperti biasa. JANGAN pakai marker reaksi.

JANGAN SALAH BACA KELUHAN AWAL
Keluhan/penyakit yang bikin customer beli (lihat "Keluhan/kondisi" di data order & Catatan) BUKAN efek samping.
Kalau customer cerita keluhan itu masih ada, belum berkurang, atau kambuh → itu PERKEMBANGAN, tangani seperti poin 1 (belum ada hasil).
Hanya gejala yang BARU muncul SETELAH/SEJAK pakai produk yang dianggap reaksi. Kalau ragu → anggap perkembangan biasa.

5. TANDA SERIUS SETELAH PAKAI (pengecualian satu-satunya)
Berlaku HANYA kalau ada catatan [SISTEM] di bawah yang bilang reaksi serius baru sudah terkonfirmasi.
→ Balas hangat dan tenang: minta berhenti pakai dulu dan segera cek ke dokter/puskesmas terdekat, kalau berat langsung ke IGD.
→ Di balasan itu JANGAN tawarkan beli lagi, JANGAN bahas harga/promo, JANGAN bilang itu efek biasa.
→ Tetap kamu yang balas & tanyakan kabarnya — tidak dioper ke siapa pun.
→ Kalau nanti customer bilang sudah sembuh/aman dan mau lanjut pakai, tulis [REAKSI_PULIH] di akhir balasan, lalu layani seperti biasa.`;
}

/* ── Klasifikasi AI: gejala serius BARU setelah pakai, atau keluhan awal/perkembangan? ──
   ai = fungsi async (prompt) → teks jawaban model. Gagal / ragu → dianggap BUKAN reaksi. */
async function klasifikasiReaksi({ message, keluhanAwal, catatan, history, namaProduk }, ai) {
  const riwayat = (Array.isArray(history) ? history : [])
    .slice(-10)
    .map(h => `${h.role === 'assistant' ? 'CS' : 'Customer'}: ${String(typeof h.content === 'string' ? h.content : '').slice(0, 300)}`)
    .join('\n');
  const prompt = `Kamu menilai chat WhatsApp customer produk herbal "${namaProduk || 'produk'}".

Keluhan awal customer saat beli (alasan dia beli, dicatat CS): ${keluhanAwal || '(tidak tercatat)'}
Catatan customer: ${catatan || '-'}

Riwayat chat terakhir:
${riwayat || '(kosong)'}

Pesan terbaru customer: "${String(message || '').slice(0, 500)}"

Pertanyaan: apakah pesan terbaru melaporkan gejala SERIUS (sesak napas, bengkak wajah/bibir/mata/lidah, ruam/gatal di seluruh badan, pingsan, kejang, muntah terus-menerus, BAB/kencing berdarah, nyeri dada, masuk IGD/dirawat) yang BARU muncul SETELAH atau SEJAK memakai produk ini?

Jawab false kalau:
- gejala itu adalah keluhan awal / penyakit yang membuat dia beli, atau sudah ada sebelum pakai
- dia sedang menjawab pertanyaan soal keluhan/perkembangan (masih ada, belum berkurang, kambuh)
- gejala ringan (mual, pusing, gatal ringan, perut kurang nyaman)
- tidak jelas kaitannya dengan pemakaian produk, atau kamu ragu

Jawab HANYA JSON: {"serius_baru": true/false, "alasan": "singkat"}`;
  try {
    const raw = String(await ai(prompt) || '');
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return { serius_baru: false, alasan: 'tidak terbaca' };
    const j = JSON.parse(m[0]);
    return { serius_baru: j.serius_baru === true, alasan: String(j.alasan || '').slice(0, 200) };
  } catch (e) {
    return { serius_baru: false, alasan: 'gagal klasifikasi: ' + e.message };
  }
}

/* ── Status jeda jual (dibaca dari prompt & follow-up sender) ── */
function jedaAktif(state, now = Date.now()) {
  const s = state?.jeda_jual_sampai;
  if (!s) return false;
  const t = new Date(s).getTime();
  return Number.isFinite(t) && t > now;
}

function buildJedaPrompt(state) {
  return `

⛔ JEDA PENAWARAN (customer ini sebelumnya melaporkan reaksi badan yang serius${state?.jeda_jual_alasan ? `: "${String(state.jeda_jual_alasan).slice(0, 120)}"` : ''}).
- JANGAN tawarkan beli lagi, JANGAN kirim rincian harga/promo, JANGAN dorong repeat order.
- Tanyakan kabarnya dengan hangat, ingatkan berhenti pakai dulu & cek ke dokter kalau belum.
- Kalau customer sendiri yang minta order lagi: tanya dulu apakah sudah aman/sudah cek dokter. Kalau dia bilang sudah sembuh dan aman, tulis [REAKSI_PULIH] di akhir balasan lalu layani order seperti biasa.
- Kalau customer bilang sudah sembuh/aman → tulis [REAKSI_PULIH] di akhir balasan.`;
}

/* ── Parse marker dari balasan AI ── */
function parseKomplainMarkers(rawReply) {
  const out = { kasus: [], reaksiPulih: false };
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
  out.reaksiPulih = /\[REAKSI_PULIH\]/i.test(rawReply);
  return out;
}

function stripKomplainMarkers(text) {
  return (text || '')
    .replace(/\[KASUS:[^\]]*\]/gi, '')
    .replace(/\[REAKSI_BERAT\]/gi, '')
    .replace(/\[REAKSI_PULIH\]/gi, '')
    .replace(/[ \t]{2,}/g, ' ');
}

/* ── Hitung update state dari marker + hasil klasifikasi ──
   reaksiBerat hanya true kalau klasifikasiReaksi bilang serius_baru. */
function stateUpdateFromMarkers(markers, prevState, customerMsg, reaksiBerat = false) {
  const upd = {};
  const nowIso = new Date().toISOString();

  if (markers.kasus.length) {
    const prev = Array.isArray(prevState?.kasus) ? prevState.kasus : [];
    const added = markers.kasus.map(k => ({ ...k, at: nowIso, selesai: false }));
    upd.kasus = [...prev, ...added].slice(-10);
    upd.kasus_terbuka = true;
  }

  if (reaksiBerat) {
    upd.jeda_jual_sampai = new Date(Date.now() + JEDA_JUAL_HARI * 86400000).toISOString();
    upd.jeda_jual_at     = nowIso;
    upd.jeda_jual_alasan = (customerMsg || '').slice(0, 200);
    // Hentikan juga closing FU yang mungkin sedang jalan
    upd.__stop_closing = true;
  } else if (markers.reaksiPulih && prevState?.jeda_jual_sampai) {
    upd.jeda_jual_sampai = null;
    upd.jeda_jual_pulih_at = nowIso;
  }
  return upd;
}

module.exports = {
  JEDA_JUAL_HARI,
  KASUS_LABEL,
  detectReaksiBerat,
  klasifikasiReaksi,
  buildKomplainPrompt,
  buildJedaPrompt,
  jedaAktif,
  parseKomplainMarkers,
  stripKomplainMarkers,
  stateUpdateFromMarkers,
};
