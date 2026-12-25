/**
 * Wilayah & Ongkir — fungsi terkait wilayah Indonesia, Mengantar API, hitung ongkir
 * Extracted from webhook-baileys.js
 */

const { fetchWithTimeout, sbGet, bulatkan } = require('./helpers');

const VALIDASI_URL = process.env.VALIDASI_SUPABASE_URL;
const VALIDASI_KEY = process.env.VALIDASI_SUPABASE_KEY;

/* ── PROMO & HARGA HELPERS ───────────────────────────────── */
const PROVINSI_JAWA = ['dki jakarta','jawa barat','jawa tengah','di yogyakarta','yogyakarta','jawa timur','banten'];
function isDalamJawa(provinsi) {
  if (!provinsi) return false;
  const p = provinsi.toLowerCase().trim();
  const result = PROVINSI_JAWA.some(j => p === j || p.includes(j));
  console.log(`[PROMO] isDalamJawa("${provinsi}") = ${result}`);
  return result;
}
function getPromoPotongan(promo, provinsi, ongkirAsli = 0) {
  if (!promo) return 0;
  const isPersen = promo.unit === 'persen';
  const calc = (nilai) => isPersen ? Math.round(ongkirAsli * (nilai / 100)) : (nilai || 0);
  if (promo.tipe === 'potong') return calc(promo.nilai);
  if (promo.tipe === 'potong_wilayah') return isDalamJawa(provinsi) ? calc(promo.nilai_jawa) : calc(promo.nilai_luar);
  return 0;
}

// Cari harga bundling untuk qty tertentu. Kalau tidak match → fallback harga satuan × qty
function resolveHargaBundling(product, qty = 1) {
  const satuan = product?.harga || 0;
  const bundling = product?.harga_bundling;
  if (!Array.isArray(bundling) || !bundling.length) return satuan * qty;
  const exact = bundling.find(p => p.qty === qty);
  if (exact) return exact.harga;
  // Tidak ada paket yang cocok → satuan × qty
  return satuan * qty;
}

function formatPromoOngkir(promo) {
  if (!promo || promo.tipe === 'none') return 'tidak ada';
  const isPersen = promo.unit === 'persen';
  const fmt = (v) => isPersen ? `${v}%` : `Rp ${(v||0).toLocaleString('id-ID')}`;
  if (promo.tipe === 'gratis_penuh') return 'GRATIS ongkir';
  if (promo.tipe === 'potong') return `Hemat ${fmt(promo.nilai)} dari ongkir (semua wilayah)`;
  if (promo.tipe === 'potong_wilayah') return `Dalam Jawa hemat ${fmt(promo.nilai_jawa)} · Luar Jawa hemat ${fmt(promo.nilai_luar)}`;
  if (promo.tipe === 'gratis_sd') return `Gratis ongkir s/d Rp ${promo.nilai?.toLocaleString('id-ID')}`;
  return 'ada promo';
}

/* ── NORMALISASI ANGKA → HURUF untuk nama wilayah Indonesia ── */
const ANGKA_MAP = { '1':'Satu','2':'Dua','3':'Tiga','4':'Empat','5':'Lima','6':'Enam','7':'Tujuh','8':'Delapan','9':'Sembilan','10':'Sepuluh',
  '11':'Sebelas','12':'Dua Belas','13':'Tiga Belas','14':'Empat Belas','15':'Lima Belas' };
function normalizeAngkaWilayah(str) {
  if (!str) return str;
  // "Woloan 1 Utara" → "Woloan Satu Utara", "Taratara 2" → "Taratara Dua"
  return str.replace(/\b(\d{1,2})\b/g, (m, num) => ANGKA_MAP[num] || m);
}

/* ── VALIDASI WILAYAH via DB wilayah_id ────────────────────── */
// Terima object dari Haiku extract, validasi & lengkapi dari DB
// Return: { valid: true, row: {kelurahan,kecamatan,kabupaten,provinsi}, missing: [] }
//    atau { valid: false, row: partial|null, missing: ['kelurahan'|'kecamatan'|'kabupaten'], candidates: [...] }
async function validateWilayahDB(lokasi) {
  if (!lokasi) return { valid: false, row: null, missing: ['kelurahan','kecamatan','kabupaten'] };
  // Normalisasi angka → huruf (1→Satu, 2→Dua, dst) karena DB pakai huruf
  const kel = normalizeAngkaWilayah((lokasi.kelurahan || '').trim());
  const kec = normalizeAngkaWilayah((lokasi.kecamatan || '').trim());
  const kab = (lokasi.kabupaten || '').trim(); // kabupaten jarang pakai angka

  // Case 1: ketiga field ada → cek exact match di DB
  if (kel && kec && kab) {
    const exact = await sbGet('wilayah_id',
      `?kelurahan=ilike.${encodeURIComponent(kel)}&kecamatan=ilike.${encodeURIComponent(kec)}&kabupaten=ilike.*${encodeURIComponent(kab)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=1`
    ).catch(() => []);
    if (exact.length) return { valid: true, row: exact[0], missing: [] };
    // Mungkin kelurahan typo → coba kec+kab aja, nanti tanya kelurahan
    const kecKab = await sbGet('wilayah_id',
      `?kecamatan=ilike.${encodeURIComponent(kec)}&kabupaten=ilike.*${encodeURIComponent(kab)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=20`
    ).catch(() => []);
    if (kecKab.length) {
      // kec+kab valid tapi kelurahan ga cocok
      const kelList = [...new Set(kecKab.map(r => r.kelurahan))];
      return { valid: false, row: { kecamatan: kecKab[0].kecamatan, kabupaten: kecKab[0].kabupaten, provinsi: kecKab[0].provinsi }, missing: ['kelurahan'], candidates: kelList };
    }
  }

  // Case 2: kecamatan + kabupaten ada, kelurahan kosong
  if (kec && kab) {
    const rows = await sbGet('wilayah_id',
      `?kecamatan=ilike.${encodeURIComponent(kec)}&kabupaten=ilike.*${encodeURIComponent(kab)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=20`
    ).catch(() => []);
    if (rows.length) {
      const kelList = [...new Set(rows.map(r => r.kelurahan))];
      return { valid: false, row: { kecamatan: rows[0].kecamatan, kabupaten: rows[0].kabupaten, provinsi: rows[0].provinsi }, missing: ['kelurahan'], candidates: kelList };
    }
  }

  // Case 3: kelurahan + kabupaten ada, kecamatan kosong → lookup
  if (kel && kab) {
    const rows = await sbGet('wilayah_id',
      `?kelurahan=ilike.${encodeURIComponent(kel)}&kabupaten=ilike.*${encodeURIComponent(kab)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=20`
    ).catch(() => []);
    const kecUnik = [...new Set(rows.map(r => r.kecamatan))];
    if (kecUnik.length === 1) return { valid: true, row: rows[0], missing: [] };
    if (kecUnik.length > 1) return { valid: false, row: { kelurahan: kel, kabupaten: rows[0].kabupaten, provinsi: rows[0].provinsi }, missing: ['kecamatan'], candidates: kecUnik };
  }

  // Case 4: kelurahan + kecamatan ada, kabupaten kosong → lookup
  if (kel && kec) {
    const rows = await sbGet('wilayah_id',
      `?kelurahan=ilike.${encodeURIComponent(kel)}&kecamatan=ilike.${encodeURIComponent(kec)}&select=kelurahan,kecamatan,kabupaten,provinsi&limit=5`
    ).catch(() => []);
    if (rows.length === 1) return { valid: true, row: rows[0], missing: [] };
    if (rows.length > 1) {
      const kabList = [...new Set(rows.map(r => r.kabupaten))];
      return { valid: false, row: { kelurahan: kel, kecamatan: kec }, missing: ['kabupaten'], candidates: kabList };
    }
  }

  // Case 5: cuma kecamatan → cek berapa kabupaten
  if (kec) {
    const rows = await sbGet('wilayah_id',
      `?kecamatan=ilike.${encodeURIComponent(kec)}&select=kelurahan,kecamatan,kabupaten,provinsi&limit=50`
    ).catch(() => []);
    const kabUnik = [...new Set(rows.map(r => r.kabupaten))];
    if (kabUnik.length === 1) {
      const kelList = [...new Set(rows.map(r => r.kelurahan))];
      return { valid: false, row: { kecamatan: rows[0].kecamatan, kabupaten: rows[0].kabupaten, provinsi: rows[0].provinsi }, missing: ['kelurahan'], candidates: kelList };
    }
    if (kabUnik.length > 1) return { valid: false, row: { kecamatan: kec }, missing: ['kabupaten','kelurahan'], candidates: kabUnik };
  }

  // Case 6: cuma kelurahan → cek berapa kecamatan
  if (kel) {
    const rows = await sbGet('wilayah_id',
      `?kelurahan=ilike.${encodeURIComponent(kel)}&select=kelurahan,kecamatan,kabupaten,provinsi&limit=50`
    ).catch(() => []);
    const kecUnik = [...new Set(rows.map(r => `${r.kecamatan}||${r.kabupaten}`))];
    if (kecUnik.length === 1) return { valid: true, row: rows[0], missing: [] };
    if (kecUnik.length > 1) {
      const candidates = [...new Set(rows.map(r => `${r.kecamatan}, ${r.kabupaten}`))];
      return { valid: false, row: { kelurahan: kel }, missing: ['kecamatan','kabupaten'], candidates };
    }
  }

  // Case 7: cuma kabupaten atau ga ada sama sekali
  return { valid: false, row: kab ? { kabupaten: kab } : null, missing: ['kelurahan','kecamatan','kabupaten'] };
}

/* ── SEARCH WILAYAH LOKAL (tabel wilayah_id di Supabase) ─── */
const _wilayahCache = new Map();
async function cariWilayah(keyword, limit = 50) {
  const cacheKey = `${keyword}::${limit}`;
  if (_wilayahCache.has(cacheKey)) return _wilayahCache.get(cacheKey);
  try {
    const cleanPart = s => s.trim().toLowerCase()
      .replace(/\bkota\b/gi, '').replace(/\bkabupaten\b/gi, '').replace(/\bkab\b/gi, '')
      .replace(/\bprovinsi\b/gi, '').replace(/\bprov\b/gi, '').trim();

    // Kalau input comma-separated (misal: "Medan Timur, Medan" atau "Kranggan, Galur, Kulonprogo")
    const parts = keyword.split(',').map(cleanPart).filter(s => s.length >= 2);
    if (parts.length >= 2) {
      const [part1, part2, part3] = parts;

      // Coba: part1=kecamatan, part2=kabupaten
      const byKecKab = await sbGet('wilayah_id',
        `?kecamatan=ilike.*${encodeURIComponent(part1)}*&kabupaten=ilike.*${encodeURIComponent(part2)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`
      ).catch(() => []);
      if (byKecKab.length > 0) { _wilayahCache.set(cacheKey, byKecKab); return byKecKab; }

      // Coba: part1=kelurahan, part2=kecamatan
      const byKelKec = await sbGet('wilayah_id',
        `?kelurahan=ilike.*${encodeURIComponent(part1)}*&kecamatan=ilike.*${encodeURIComponent(part2)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`
      ).catch(() => []);
      if (byKelKec.length > 0) { _wilayahCache.set(cacheKey, byKelKec); return byKelKec; }

      // Coba dengan part3 kalau ada (kelurahan, kecamatan, kabupaten)
      if (part3) {
        const byAll = await sbGet('wilayah_id',
          `?kecamatan=ilike.*${encodeURIComponent(part2)}*&kabupaten=ilike.*${encodeURIComponent(part3)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`
        ).catch(() => []);
        if (byAll.length > 0) { _wilayahCache.set(cacheKey, byAll); return byAll; }
      }
    }

    const kw = cleanPart(keyword);
    if (kw.length < 2) return [];

    // Cari di semua level dengan limit tinggi untuk kabupaten/provinsi
    const [byKec, byKab, byKel, byProv] = await Promise.all([
      sbGet('wilayah_id', `?kecamatan=ilike.*${encodeURIComponent(kw)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`).catch(() => []),
      sbGet('wilayah_id', `?kabupaten=ilike.*${encodeURIComponent(kw)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=100`).catch(() => []), // limit tinggi untuk kab
      sbGet('wilayah_id', `?kelurahan=ilike.*${encodeURIComponent(kw)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`).catch(() => []),
      sbGet('wilayah_id', `?provinsi=ilike.*${encodeURIComponent(kw)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=100`).catch(() => []), // limit tinggi untuk prov
    ]);

    // Gabung & deduplikasi berdasarkan kecamatan+kabupaten
    const seen = new Set();
    const merged = [];
    // Prioritas: kecamatan > kelurahan > kabupaten > provinsi (dari spesifik ke umum)
    for (const row of [...byKec, ...byKel, ...byKab, ...byProv]) {
      const key = `${row.kecamatan}||${row.kabupaten}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(row);
      }
    }
    _wilayahCache.set(cacheKey, merged);
    return merged;
  } catch(e) {
    console.error('cariWilayah error:', e.message);
    return [];
  }
}

// Cek apakah alamat jalan sudah cukup detail (ada RT/RW ATAU > 10 karakter)
// Mencegah RTS karena alamat cuma kelurahan/kecamatan tanpa detail jalan
function isAlamatLengkap(alamatObj, alamatStr) {
  // Cek dari customers.alamat.jalan (object)
  const jalan = (alamatObj?.jalan || '').trim();
  if (jalan.length > 10) return true;
  if (/\b(RT|RW)\b/i.test(jalan)) return true;

  // Cek dari convState.alamat / ORDER_DATA alamat (string)
  const str = (alamatStr || '').trim();
  if (/\b(RT|RW)\b/i.test(str)) return true;
  // Kalau string punya detail di luar wilayah admin (Jl, No, Gang, Blok, Dusun, Perum, dsb)
  if (/\b(Jl\.?|Jln\.?|Jalan|No\.?|Gang|Gg\.?|Lorong|Lr\.?|Blok|Perum|Dusun|Dsn\.?|Kampung|Kp\.?|Komplek|Komp\.?)\b/i.test(str)) return true;

  return false;
}

// Format wilayah untuk tampil ke Claude/customer (kecamatan + kabupaten + provinsi)
function formatWilayah(row) {
  return [row.kecamatan, row.kabupaten, row.provinsi].filter(Boolean).join(', ');
}

// Format wilayah untuk query ke Mengantar — strip prefix Kabupaten/Kota agar Mengantar bisa match
function formatWilayahMengantar(row) {
  const stripKab = s => (s || '').replace(/^(kabupaten|kota|kab\.?)\s*/i, '').trim();
  return [row.kelurahan, row.kecamatan, stripKab(row.kabupaten), row.provinsi].filter(Boolean).join(', ');
}

// Ambil semua kelurahan di satu kecamatan (untuk ditawarkan ke customer sebagai pilihan)
async function getKelurahanByKecamatan(kecamatan, kabupaten) {
  try {
    const rows = await sbGet('wilayah_id',
      `?kecamatan=ilike.${encodeURIComponent(kecamatan)}&kabupaten=ilike.${encodeURIComponent(kabupaten)}&select=kelurahan&order=kelurahan.asc&limit=20`
    );
    // Deduplikasi
    return [...new Set(rows.map(r => r.kelurahan))];
  } catch(e) {
    console.error('getKelurahanByKecamatan error:', e.message);
    return [];
  }
}

// Bersihkan kata sopan/filler dari pesan sebelum search wilayah
// Contoh: "sewon kak" → "sewon", "pendowoharjo ya" → "pendowoharjo"
function cleanKelInput(msg) {
  return msg.trim().toLowerCase()
    .replace(/\b(kelurahannya|kelurahan|desanya|desa|kecamatannya|kecamatan|kabupatennya|kabupaten|kotanya|kota|provinsinya|provinsi|alamatnya|alamat|daerah|daerahnya|wilayah|wilayahnya|di\s+daerah|dari)\b/gi, '')
    .replace(/\b(kak|bang|pak|bu|mbak|mas|kang|mba|ya|iya|ok|oke|siap|dong|deh|lah|nih|sih|gan|bro|sis|sudah|sdh|udah|betul|bener|benar|yep|yup|boleh|lanjut|yoi|ini)\b/g, '')
    .replace(/\s+/g, ' ').trim();
}

// Deteksi apakah pesan customer adalah konfirmasi singkat
function isConfirmation(msg) {
  const lower = msg.toLowerCase().trim().replace(/[.!,]+$/, '');
  // Support variasi sapaan: kak, bu, pak, mas, mbak, bang, dll
  const sapaan = '(kak|bu|pak|mas|mbak|bang|mba|sis|bro|gan|ka)';
  const kata   = '(iya|ya|yakin|bener|betul|ok|oke|okey|yep|yup|iyah|bnar|benar|yes|confirm|bisa|boleh|lanjut|siap|yoi|iyaa|yaa|udah|sudah)';
  // "iya", "iya kak", "benar bu", "iya benar kak", "ya udah lanjut", dll
  return new RegExp(`^${kata}(\\s+${kata})?(\\s+${sapaan})?$`).test(lower);
}

// Cek apakah pesan MENGANDUNG kata konfirmasi (tidak harus seluruh pesan)
// Untuk kasus campuran seperti "Kel.Dr. Sutomo.Sby.ini sdh benar"
function containsConfirmation(msg) {
  const lower = msg.toLowerCase().replace(/[.,!?]+/g, ' ').trim();
  const konfirmasiWords = /\b(iya|ya|yakin|bener|betul|ok|oke|okey|yep|yup|iyah|benar|yes|confirm|bisa|boleh|lanjut|siap|yoi|udah|sudah|sdh)\b/;
  return konfirmasiWords.test(lower);
}

/* ── MENGANTAR PUBLIC API ─────────────────────────────────── */
const MENGANTAR_ORIGIN_ID = process.env.MENGANTAR_ORIGIN_ID || '5fc63315f8f44b34aa4c44c7';
const MENGANTAR_HEADERS = {
  'User-Agent': 'Mozilla/5.0',
  'Accept': 'application/json',
};

async function mengantarFetch(path, timeoutMs = 20000) {
  try {
    const res = await fetchWithTimeout(`https://app.mengantar.com/api/${path}`, { headers: MENGANTAR_HEADERS }, timeoutMs);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`[mengantarFetch] HTTP ${res.status} — ${body.slice(0, 200)}`);
      return null;
    }
    const text = await res.text();
    try { return JSON.parse(text); } catch(e) {
      console.error(`[mengantarFetch] JSON parse error — ${text.slice(0, 200)}`);
      return null;
    }
  } catch(e) {
    console.error(`[mengantarFetch] ${path.split('?')[0]} — ${e.message}`);
    return null;
  }
}

/* ── HITUNG ONGKIR via Mengantar public API ───────────────── */
// Request-level cache: hindari lookup Mengantar berulang untuk wilayah yang sama (termasuk null/gagal)
const _ongkirCache = new Map(); // key → { result, ts }
const ONGKIR_CACHE_TTL = 60_000; // 60 detik — cukup untuk 1 request + retry

// Terima object {kelurahan, kecamatan, kabupaten, provinsi} ATAU string (backward compat)
async function hitungOngkir(wilayahInput, product, qty = 1, userMngOriginId = null) {
  // ── Cache check ──
  const cacheKey = typeof wilayahInput === 'object'
    ? `${(wilayahInput.kelurahan||'').toLowerCase()}|${(wilayahInput.kecamatan||'').toLowerCase()}|${qty}`
    : `${String(wilayahInput||'').toLowerCase()}|${qty}`;
  const cached = _ongkirCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts < ONGKIR_CACHE_TTL)) {
    console.log(`[hitungOngkir] CACHE HIT "${cacheKey}" → ${cached.result ? 'ada ongkir' : 'null (gagal sebelumnya)'}`);
    return cached.result;
  }
  const stripKab = s => (s || '').replace(/^(kabupaten|kota|kab\.?)\s*/i, '').trim();
  let lokal = null;

  // ── Normalisasi input: object (preferred) vs string (legacy) ──
  if (typeof wilayahInput === 'object' && wilayahInput !== null && (wilayahInput.kecamatan || wilayahInput.kelurahan)) {
    // Object dari wilayah_data — sudah bersih, langsung pakai
    lokal = wilayahInput;
    console.log(`[hitungOngkir] START object: kel="${lokal.kelurahan}" kec="${lokal.kecamatan}" kab="${lokal.kabupaten}" qty=${qty}`);
  } else {
    // String legacy — strip prefix & cari di DB lokal
    let wilayah = String(wilayahInput || '');
    // Guard: skip kalau jelas bukan wilayah (terlalu panjang atau kata-kata non-lokasi)
    // Safety net: skip kalau terlalu panjang atau terlalu banyak kata (bukan wilayah)
    const wordCount = wilayah.trim().split(/\s+/).length;
    if (wilayah.length > 80 || wordCount > 6) {
      console.log(`[hitungOngkir] SKIP — input terlalu panjang (${wordCount} kata, ${wilayah.length} chars): "${wilayah.slice(0, 60)}"`);
      return null;
    }
    wilayah = wilayah.replace(/\b(kelurahannya|kelurahan|kel\.?|desanya|desa|ds\.?|kecamatannya|kecamatan|kec\.?|kabupatennya|kabupaten|kab\.?|kotanya|kota|provinsinya|provinsi|prov\.?|alamatnya|alamat|daerahnya|daerah|wilayahnya|wilayah)\b/gi, '').replace(/\s+/g, ' ').trim();
    console.log(`[hitungOngkir] START string="${wilayah}" qty=${qty} originId=${userMngOriginId || MENGANTAR_ORIGIN_ID}`);

    const lokalMatch = await cariWilayah(wilayah, 3);
    lokal = lokalMatch[0] || null;
    if (lokalMatch.length > 1) {
      const kw = wilayah.toLowerCase();
      const scored = lokalMatch.map(r => {
        let score = 0;
        if (r.kelurahan.toLowerCase() === kw) score += 50;
        else if (r.kelurahan.toLowerCase().includes(kw)) score += 30;
        if (r.kecamatan.toLowerCase() === kw) score += 40;
        else if (r.kecamatan.toLowerCase().includes(kw)) score += 20;
        if (r.kabupaten.toLowerCase().includes(kw)) score += 10;
        return { row: r, score };
      });
      scored.sort((a, b) => b.score - a.score);
      lokal = scored[0].row;
    }
  }

  try {
    // ── Bangun query Mengantar ──
    // Paling akurat: "kelurahan kecamatan" — 1 result tepat
    const queryFallbacks = lokal ? [
      lokal.kelurahan && lokal.kecamatan ? `${lokal.kelurahan} ${lokal.kecamatan}` : null,
      lokal.kelurahan,
      lokal.kecamatan,
      lokal.kecamatan && lokal.kabupaten ? `${lokal.kecamatan} ${stripKab(lokal.kabupaten)}` : null,
    ].filter(Boolean) : (() => {
      // lokal null — split comma-separated dan coba tiap bagian ke Mengantar
      // Contoh: "Kadolokatapi, Wolio, Baubau, Sulawesi Tenggara"
      //   → "Kadolokatapi Wolio", "Wolio Baubau", "Kadolokatapi", "Wolio", "Baubau"
      const raw = String(wilayahInput || '');
      const parts = raw.split(',').map(s => s.trim().replace(/^(kota|kabupaten|kab\.?|provinsi|prov\.?)\s*/i, '').trim()).filter(s => s.length >= 2);
      if (parts.length >= 2) {
        return [
          `${parts[0]} ${parts[1]}`,
          parts.length > 2 ? `${parts[1]} ${parts[2]}` : null,
          ...parts.slice(0, 3),
        ].filter(Boolean);
      }
      return [raw];
    })();

    let queryDisplay = lokal ? formatWilayah(lokal) : String(wilayahInput || '');
    if (lokal) console.log(`[hitungOngkir] lokal: "${lokal.kelurahan}, ${lokal.kecamatan}, ${lokal.kabupaten}" → queries: ${queryFallbacks.join(' | ')}`);

    // Kirim semua query fallback secara parallel
    const searchResults = await Promise.all(
      queryFallbacks.map(q =>
        mengantarFetch(`address/autofill?keyword=${encodeURIComponent(q)}`, 10000)
          .then(json => {
            const res = Array.isArray(json) ? json : (json?.data || []);
            console.log(`[hitungOngkir] search "${q}" → ${res.length} results`);
            return res;
          })
          .catch(() => [])
      )
    );
    const seenIds = new Set();
    const allAreas = searchResults.flat().filter(a => {
      const id = a._id || a.id;
      if (!id || seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });

    if (!allAreas.length) {
      console.error(`[hitungOngkir] Semua search fallback gagal untuk "${queryDisplay}"`);
      _ongkirCache.set(cacheKey, { result: null, ts: Date.now() });
      return null;
    }

    // ── Pilih area terbaik — scoring ──
    const normStr = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const aSubdistrict = a => a.SUBDISTRICT_NAME || a.subdistrict || '';
    const aDistrict    = a => a.DISTRICT_NAME    || a.district    || '';
    const aCity        = a => a.CITY_NAME        || a.city        || a.regency || '';
    const aProvince    = a => a.PROVINCE_NAME    || a.province    || '';

    let bestArea = allAreas[0], bestScore = -1;
    for (const a of allAreas) {
      let score = 0;
      if (lokal) {
        if (normStr(aSubdistrict(a)) === normStr(lokal.kelurahan)) score += 50;
        else if (lokal.kelurahan && aSubdistrict(a).toLowerCase().includes(lokal.kelurahan.toLowerCase())) score += 30;
        if (normStr(aDistrict(a)) === normStr(lokal.kecamatan)) score += 30;
        else if (lokal.kecamatan && aDistrict(a).toLowerCase().includes(lokal.kecamatan.toLowerCase())) score += 15;
        if (normStr(aCity(a)) === normStr(lokal.kabupaten)) score += 20;
        if (normStr(aProvince(a)) === normStr(lokal.provinsi)) score += 10;
      } else {
        const parts = String(wilayahInput || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
        for (const part of parts) {
          if (normStr(aSubdistrict(a)) === normStr(part)) score += 50;
          else if (aSubdistrict(a).toLowerCase().includes(part)) score += 25;
          if (normStr(aDistrict(a)) === normStr(part)) score += 30;
          else if (aDistrict(a).toLowerCase().includes(part)) score += 15;
          if (normStr(aCity(a)) === normStr(part)) score += 20;
          else if (aCity(a).toLowerCase().includes(part)) score += 10;
          if (normStr(aProvince(a)) === normStr(part)) score += 10;
        }
      }
      if (score > bestScore) { bestScore = score; bestArea = a; }
    }
    const areas = allAreas;

    const areaId  = bestArea._id || bestArea.id;
    const areaNama = aSubdistrict(bestArea) || bestArea.name || wilayah;
    console.log(`[hitungOngkir] best area: "${areaNama}" id=${areaId} score=${bestScore}`);
    if (!areaId) { console.error('[hitungOngkir] areaId null'); return null; }

    // Step 3c: Ambil estimasi tarif
    const weight = ((product?.berat_gram || 1000) / 1000) * qty;
    const originId = userMngOriginId || MENGANTAR_ORIGIN_ID;
    const ratesJson = await mengantarFetch(
      `order/allEstimatePublic?origin_id=${originId}&destination_id=${areaId}&weight=${weight}`,
      15000
    );
    if (!ratesJson) { console.error(`[hitungOngkir] allEstimatePublic null`); return null; }
    console.log(`[hitungOngkir] rates success=${ratesJson.success}`);
    if (!ratesJson.success) {
      console.error(`[hitungOngkir] allEstimatePublic gagal: ${JSON.stringify(ratesJson).slice(0,200)}`);
      return null;
    }

    const rawData = ratesJson.data || {};
    let rates = Object.entries(rawData)
      .filter(([name, info]) => !name.toLowerCase().includes('cargo') && !info.unsupported && (info.price || 0) > 0)
      .map(([name, info]) => ({ courier_name: name, price: info.price, cod_supported: !info.unsupported_cod }));
    if (!rates.length) return null;

    // Step 4: Filter whitelist
    let whitelist = [];
    if (product?.user_id) {
      whitelist = await sbGet('courier_whitelist',
        `?user_id=eq.${product.user_id}&aktif=eq.true`
      ).catch(e => { console.log(`[hitungOngkir] whitelist fetch error: ${e.message}`); return []; });
    } else {
      console.log(`[hitungOngkir] WARN: product.user_id kosong, skip whitelist filter`);
    }
    console.log(`[hitungOngkir] whitelist=${whitelist.map(w=>w.nama).join(',')} user_id=${product?.user_id || 'EMPTY'} rates=${rates.map(r=>`${r.courier_name}:${r.price}`).join(',')}`);
    if (whitelist.length) {
      const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      const filtered = rates.filter(r => {
        const rn = norm(r.courier_name);
        return whitelist.some(w => { const wn = norm(w.nama); return rn === wn || rn.startsWith(wn) || wn.startsWith(rn); });
      });
      if (filtered.length) {
        rates = filtered;
      } else {
        // Whitelist ada tapi ga ada kurir yg match → JANGAN fallback ke semua kurir
        console.log(`[hitungOngkir] ⚠️ Whitelist ${whitelist.map(w=>w.nama).join(',')} tapi ga ada match di rates — return null`);
        return null;
      }
    }

    // Step 5: Pilih termurah (Transfer) + termurah COD-capable
    rates.sort((a, b) => a.price - b.price);
    const best       = rates[0]; // termurah overall (untuk Transfer)
    const ekspedisi  = best.courier_name;
    const ongkirAsli = best.price;

    // Cari kurir termurah yang bisa COD (bisa beda dari best)
    const codRates   = rates.filter(r => r.cod_supported).sort((a, b) => a.price - b.price);
    const bestCod    = codRates[0] || null;
    const codAvailable = !!bestCod;
    // Kalau kurir termurah COD beda dari termurah overall, pakai ongkir COD-nya sendiri
    const codEkspedisi  = bestCod?.courier_name || ekspedisi;
    const codOngkirAsli = bestCod?.price || ongkirAsli;

    // Step 6: Diskon ongkir per qty (format: [{qty, diskon, tipe:'persen'|'rupiah'}])
    const diskonQtyItem = Array.isArray(product?.diskon_ongkir_per_qty)
      ? product.diskon_ongkir_per_qty.find(d => d.qty === qty)
      : null;

    function applyDiskon(ongkirRaw) {
      if (!diskonQtyItem) return ongkirRaw;
      const val = diskonQtyItem.diskon || 0;
      if (val <= 0) return ongkirRaw;
      if (diskonQtyItem.tipe === 'rupiah') return Math.max(0, ongkirRaw - val);
      // default persen (backward compat: kalau tipe belum diisi, anggap persen)
      if (val >= 100) return 0;
      return Math.round(ongkirRaw * (1 - val / 100));
    }

    let ongkirPromo = applyDiskon(ongkirAsli);

    // Hitung ongkir promo untuk kurir COD (bisa beda kalau kurir beda)
    const codOngkirPromo = codOngkirAsli !== ongkirAsli ? applyDiskon(codOngkirAsli) : ongkirPromo;

    const harga = resolveHargaBundling(product, qty);

    // Step 7: Hitung total — Transfer pakai kurir termurah, COD pakai kurir termurah yang bisa COD
    const totalTransferBulat = bulatkan(harga + ongkirPromo);
    const codFeeCOD          = codAvailable ? Math.ceil((harga + codOngkirPromo) * 0.03) : 0;
    const totalCODBulat      = codAvailable ? bulatkan(harga + codOngkirPromo + codFeeCOD) : 0;
    const feeCODBulat        = codAvailable ? totalCODBulat - harga - codOngkirPromo : 0;

    if (codAvailable && codEkspedisi !== ekspedisi) {
      console.log(`[hitungOngkir] Transfer: ${ekspedisi} Rp${ongkirAsli} | COD: ${codEkspedisi} Rp${codOngkirAsli} (kurir beda)`);
    }

    const allRates = rates.map(r => {
      const rPromo  = applyDiskon(r.price);
      const rFeeCOD = Math.ceil((harga + rPromo) * 0.03);
      return { nama: r.courier_name, ongkir: r.price, ongkirPromo: rPromo, totalTF: bulatkan(harga + rPromo), totalCOD: bulatkan(harga + rPromo + rFeeCOD), cod_supported: r.cod_supported };
    });

    const result = {
      ekspedisi, ongkirAsli, ongkirPromo,
      codEkspedisi, codOngkirAsli, codOngkirPromo,
      totalTransfer: totalTransferBulat,
      totalCOD: totalCODBulat,
      feeCOD: feeCODBulat,
      harga, allRates,
      _ongkirQty: qty,
      cod_available: codAvailable,
      area: {
        kelurahan: lokal?.kelurahan || bestArea.SUBDISTRICT_NAME || bestArea.subdistrict || '',
        kecamatan: lokal?.kecamatan || bestArea.DISTRICT_NAME    || bestArea.district    || '',
        kota:      lokal?.kabupaten || bestArea.CITY_NAME        || bestArea.city        || bestArea.regency || '',
        provinsi:  lokal?.provinsi  || bestArea.PROVINCE_NAME    || bestArea.province    || '',
        kodePos:   bestArea.ZIP_CODE || bestArea.postal_code || bestArea.posCode || '',
      },
    };
    _ongkirCache.set(cacheKey, { result, ts: Date.now() });
    return result;
  } catch(e) {
    console.error('[hitungOngkir] error:', e.message);
    _ongkirCache.set(cacheKey, { result: null, ts: Date.now() });
    return null;
  }
}

/* ── GOOGLE MAPS URL → KOORDINAT ─────────────────────────── */
function extractGoogleMapsCoords(text) {
  // Format: /@-7.9316498,110.2715208, (paling umum)
  const m1 = text.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (m1) return { lat: parseFloat(m1[1]), lng: parseFloat(m1[2]) };
  // Format: ?q=-7.93,110.27
  const m2 = text.match(/[?&]q=(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (m2) return { lat: parseFloat(m2[1]), lng: parseFloat(m2[2]) };
  return null;
}

async function resolveGoogleMapsUrl(text) {
  // Cari URL Maps di teks (termasuk goo.gl shortlink)
  const urlMatch = text.match(/https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl|maps\.google\.com|www\.google\.com\/maps)[^\s]*/);
  if (!urlMatch) return null;

  let url = urlMatch[0];

  // Kalau shortlink → resolve redirect untuk dapat URL panjang
  if (url.includes('goo.gl')) {
    try {
      const res = await fetchWithTimeout(url, { method: 'HEAD', redirect: 'follow' }, 8000);
      url = res.url; // URL final setelah redirect
      console.log(`Resolved goo.gl → ${url.slice(0, 100)}`);
    } catch(e) {
      console.error('Resolve goo.gl error:', e.message);
      return null;
    }
  }

  return extractGoogleMapsCoords(url);
}

async function reverseGeocode(lat, lng) {
  try {
    const res = await fetchWithTimeout(
      `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&accept-language=id`,
      { headers: { 'User-Agent': 'BotWA-CS/1.0 (contact@adsy.id)' } },
      8000
    );
    const data = await res.json();
    const a = data.address || {};
    return {
      kelurahan: a.village || a.suburb || '',
      kecamatan: a.city_district || a.county || a.suburb || '',
      kota:      a.city || a.town || a.county || '',
      provinsi:  a.state || '',
    };
  } catch(e) {
    console.error('Nominatim error:', e.message);
    return null;
  }
}

/* ── CEK WILAYAH RISK dari kodepos_stats (Validasiorder) ─── */
async function cekWilayahRisk(kodepos) {
  if (!kodepos || !VALIDASI_URL || !VALIDASI_KEY) return null;
  try {
    const res = await fetch(
      `${VALIDASI_URL}/rest/v1/kodepos_stats?kodepos=eq.${encodeURIComponent(kodepos)}&limit=1`,
      { headers: { 'apikey': VALIDASI_KEY, 'Authorization': `Bearer ${VALIDASI_KEY}` } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.length) return null;
    const r = data[0];
    const pct   = r.pct ?? Math.round((r.retur / r.total) * 100);
    const level = pct >= 30 ? 'rawan' : pct >= 15 ? 'perhatian' : 'aman';
    const label = pct >= 30 ? `Rawan Tinggi (${pct}% RTS)` : pct >= 15 ? `Perlu Diperhatikan (${pct}% RTS)` : `Relatif Aman (${pct}% RTS)`;
    return { kodepos: String(kodepos), total: r.total, retur: r.retur, pct, level, label };
  } catch(e) {
    console.error('[cekWilayahRisk] error:', e.message);
    return null;
  }
}

/* ── EXPORTS ─────────────────────────────────────────────── */
module.exports = {
  // Promo & harga
  isDalamJawa,
  getPromoPotongan,
  resolveHargaBundling,
  formatPromoOngkir,
  // Normalisasi & validasi wilayah
  normalizeAngkaWilayah,
  validateWilayahDB,
  cariWilayah,
  isAlamatLengkap,
  formatWilayah,
  formatWilayahMengantar,
  getKelurahanByKecamatan,
  cleanKelInput,
  // Konfirmasi
  isConfirmation,
  containsConfirmation,
  // Mengantar API & ongkir
  MENGANTAR_ORIGIN_ID,
  mengantarFetch,
  hitungOngkir,
  // Google Maps & geocoding
  extractGoogleMapsCoords,
  resolveGoogleMapsUrl,
  reverseGeocode,
  // Risk
  cekWilayahRisk,
};
