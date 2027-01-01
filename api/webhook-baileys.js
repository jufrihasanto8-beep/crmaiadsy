/**
 * Vercel Serverless — Webhook dari Baileys (CRM)
 * Terima pesan → routing CTWA/form/inbound → Claude template prompt → balas via Baileys
 */

/* ── IMPORTS dari _lib/ ──────────────────────────────────── */
const { fetchWithTimeout, sbGet, sbPost, sbPatch, normalizeWA, bulatkan } = require('./_lib/helpers');
const { sendWA }          = require('./_lib/send');
const { resolveAI, callClaude, extractLokasiHaiku, updateRingkasan, panggilAI, teksPertama } = require('./_lib/ai');
const { resolveProduct, getContextMessages, saveMessage, updateConvState } = require('./_lib/customer');
const { buildTemplatePrompt }   = require('./_lib/prompt-builder-crm');
const { detectCloseIntent, detectObjeksi, loadClosingInsights, learnResponseTime } = require('./_lib/closing');
const { getOrderNumber, buildClosingMessage, buildCustomerConfirmMsg } = require('./_lib/repeat-order');
const { hitungRepeat, cekCodRepeat } = require('./_lib/repeat-calc');
const { parseKomplainMarkers, stripKomplainMarkers, stateUpdateFromMarkers } = require('./_lib/komplain');
const { safeEqual } = require('./_lib/auth');
const { phoneInFilter } = require('./_lib/phone');
const { simpanBuktiTF, tandaiMenungguBukti } = require('./_lib/bukti-tf');
const { buatRincian, susunRecap } = require('./_lib/repeat-recap');
const { isStoryPayload, simpanStory } = require('./_lib/story');

/* ── ENV VARS (CRM-specific, tidak di-share ke _lib) ─────── */
const ANTHROPIC_KEY      = process.env.ANTHROPIC_KEY;
const BAILEYS_URL        = process.env.BAILEYS_URL;
const WEBHOOK_SECRET     = process.env.WEBHOOK_SECRET;
const GROQ_API_KEY       = process.env.GROQ_API_KEY;
const WA_GROUP_JID       = process.env.WA_GROUP_JID;

/* detectCloseIntent, detectObjeksi → imported from ./_lib/closing */

/* ── FIND / CREATE CONVERSATION (CRM-specific: prioritas, is_form_lead) ── */
async function findOrCreateConversation(userId, customerId, sumber, productId) {
  // Kalau ada productId, cari conversation spesifik untuk produk itu dulu
  // Ini penting agar chat Notelli & Jawara tidak tercampur di inbox
  let existing = [];
  if (productId) {
    existing = await sbGet('conversations',
      `?user_id=eq.${userId}&customer_id=eq.${customerId}&product_id=eq.${productId}&order=created_at.desc&limit=1`
    ).catch(() => []);
  }
  // Fallback: cari conversation terbaru apapun produknya (backward compat / tanpa produk)
  if (!existing.length) {
    existing = await sbGet('conversations',
      `?user_id=eq.${userId}&customer_id=eq.${customerId}&product_id=is.null&order=created_at.desc&limit=1`
    ).catch(() => []);
    // Kalau ketemu dan kita tahu produknya → update product_id supaya tidak campur di inbox
    if (existing.length && productId) {
      await sbPatch('conversations', `?id=eq.${existing[0].id}`, { product_id: productId }).catch(() => {});
      existing[0].product_id = productId;
    }
  }

  if (existing.length) {
    const conv = existing[0];
    // Kalau sudah di-closing → tetap di Closing, tandai has_new_message
    if (conv.status === 'selesai') {
      console.log(`Re-open conversation ${conv.id} — tetap di Closing, set has_new_message`);
      const reopenedAt = new Date().toISOString();
      const prevState = conv.state || {};
      const newState = {
        tahap: 'sambut',
        produk_locked: !!prevState.produk_locked,
        reopened_at: reopenedAt,
        has_new_message: true, // tampil badge "Pelanggan Baru" di tab Closing
        // Simpan wilayah lama sebagai referensi → Claude konfirmasi ke customer dulu sebelum pakai
        // Tidak langsung auto-hitung (customer mungkin ganti alamat), tapi tidak tanya dari nol
        prev_wilayah: prevState.wilayah || null,
        wilayah:      null,  // clear — diisi ulang setelah customer konfirmasi
        ongkir:       null,
        keluhan:      null,
        alamat:       null,
        metode_bayar: null,
        qty:          null,
        // Clear state transient
        proposed_wilayah:       null,
        pending_kecamatan:      null,
        followed_up:            false,
        followed_up_days:       [],
        order_placed:           false, // reset — bisa order lagi
        awaiting_order_confirm: false,
        awaiting_order_correction: false,
        foto_terkirim:          false,
      };
      const updated = await sbPatch('conversations', `?id=eq.${conv.id}`, {
        status: 'selesai', // tetap di tab Closing
        last_msg_at: reopenedAt,
        ringkasan: null,
        state: newState,
      });
      return updated[0] || { ...conv, status: 'selesai', state: newState };
    }
    return conv;
  }

  // Customer baru sama sekali → buat conversation baru
  // Form lead = prioritas high, inbound/ctwa = low
  const prioritas = sumber === 'form' ? 'high' : 'low';
  const rows = await sbPost('conversations', {
    user_id: userId,
    customer_id: customerId,
    sumber,
    product_id: productId || null,
    status: 'baru',
    prioritas,
    last_msg_at: new Date().toISOString(),
    state: { tahap: 'sambut', produk_locked: !!productId, is_form_lead: sumber === 'form' },
  });
  return rows[0];
}

/* buildTemplatePrompt → imported from ./_lib/prompt-builder-crm */
/* REMOVED: ~225 lines moved to _lib/prompt-builder-crm.js */
/* (function body removed — now in _lib/prompt-builder-crm.js) */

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

/* ── TRANSCRIBE VOICE NOTE via Groq Whisper ──────────────────── */
async function transcribeAudio(base64Audio) {
  if (!GROQ_API_KEY) return null;
  try {
    const buffer = Buffer.from(base64Audio.replace('data:audio/ogg;base64,', ''), 'base64');
    const formData = new FormData();
    formData.append('file', new Blob([buffer], { type: 'audio/ogg' }), 'audio.ogg');
    formData.append('model', 'whisper-large-v3-turbo');
    formData.append('language', 'id');
    formData.append('response_format', 'json');

    const res = await fetchWithTimeout('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${GROQ_API_KEY}` },
      body: formData,
    }, 15000); // 15 detik untuk transcribe audio
    const data = await res.json();
    return data.text || null;
  } catch(e) {
    console.error('Groq transcribe error:', e.message);
    return null;
  }
}

/* ── DETEKSI KONFIRMASI WILAYAH (webhook-level, tidak bergantung Claude) ── */

// Filter dasar untuk kata yang PASTI bukan wilayah (validasi utama tetap via Supabase)
const BUKAN_WILAYAH = /^(ya|oke|siap|baik|iya|tidak|gak|ga|mau)\s/i;

// Ekstrak wilayah yang AI sedang konfirmasikan — pertanyaan ("Sumba NTT ya kak?")
function extractProposedWilayah(aiMsg) {
  const lines = aiMsg.split(/[.\n]/).map(s => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];

    // Pattern 1: "ke X ya kak?" / "jadi X ya kak?"
    let m = line.match(/(?:jadi\s+ke\s+|jadi\s+|ke\s+)([A-Za-z][A-Za-z\s,]{2,60}?)\s+ya\s+kak[?😊🙏\s]/i);

    // Pattern 2: "Berarti X ya kak?" / "Berarti X ya?"
    if (!m) m = line.match(/berarti\s+([A-Za-z][A-Za-z\s,]{2,60}?)\s+ya[\s?😊🙏]/i);

    // Pattern 3: "X ya kak?" di akhir (tanda tanya = pertanyaan)
    if (!m) m = line.match(/([A-Za-z][A-Za-z\s,]{5,60}?)\s+ya\s+kak\s*\?/i);

    // Pattern 4: "X ya 😊" — bot konfirmasi wilayah tanpa kata "kak" (misal: "Bangunjiwo, Kasihan, Bantul ya 😊")
    // Harus ada koma (agar tidak terlalu agresif menangkap kalimat biasa)
    if (!m) m = line.match(/([A-Za-z][A-Za-zÀ-ÿ\s,\.]{5,60}?,\s*[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ\s,\.]{2,40}?)\s+ya\s*[😊🙏😄🙂✅]/u);

    if (m) {
      let candidate = m[1].trim().replace(/[,?!]+$/, '');
      // Kalau candidate diawali kata bukan-wilayah (misal "Baik kak, Sewon, Bantul") → strip prefix sebelum koma pertama
      if (BUKAN_WILAYAH.test(candidate)) {
        const firstComma = candidate.indexOf(',');
        if (firstComma > 0) candidate = candidate.slice(firstComma + 1).trim();
      }
      const wordCount = candidate.split(/\s+/).length;
      // Filter dasar saja, validasi utama via Supabase
      if (candidate.length >= 3 && wordCount <= 8 && !BUKAN_WILAYAH.test(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

// extractConfirmedWilayah dihapus — pakai [WILAYAH_OK:] marker saja

/* ── SEARCH WILAYAH LOKAL (tabel wilayah_id di Supabase) ─── */
async function cariWilayah(keyword, limit = 50) {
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
      if (byKecKab.length > 0) return byKecKab;

      // Coba: part1=kelurahan, part2=kecamatan
      const byKelKec = await sbGet('wilayah_id',
        `?kelurahan=ilike.*${encodeURIComponent(part1)}*&kecamatan=ilike.*${encodeURIComponent(part2)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`
      ).catch(() => []);
      if (byKelKec.length > 0) return byKelKec;

      // Coba dengan part3 kalau ada (kelurahan, kecamatan, kabupaten)
      if (part3) {
        const byAll = await sbGet('wilayah_id',
          `?kecamatan=ilike.*${encodeURIComponent(part2)}*&kabupaten=ilike.*${encodeURIComponent(part3)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`
        ).catch(() => []);
        if (byAll.length > 0) return byAll;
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
    return merged;
  } catch(e) {
    console.error('cariWilayah error:', e.message);
    return [];
  }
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
    .replace(/\b(kak|bang|pak|bu|mbak|mas|kang|mba|ya|iya|ok|oke|siap|dong|deh|lah|nih|sih|gan|bro|sis)\b/g, '')
    .replace(/\s+/g, ' ').trim();
}

// Deteksi apakah pesan customer adalah konfirmasi singkat
function isConfirmation(msg) {
  const lower = msg.toLowerCase().trim().replace(/[.!]+$/, '');
  return /^(iya|ya|yakin|bener|betul|ok|oke|okey|yep|yup|iyah|bnar|benar|yes|confirm|bisa|boleh|lanjut)(\s+kak)?$/.test(lower);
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
async function hitungOngkir(wilayah, product, qty = 1, userMngOriginId = null) {
  console.log(`[hitungOngkir] START wilayah="${wilayah}" qty=${qty} originId=${userMngOriginId || MENGANTAR_ORIGIN_ID}`);
  try {
    // Step 1: Cari di tabel lokal wilayah_id
    const lokalMatch = await cariWilayah(wilayah, 3);
    let lokal = lokalMatch[0] || null;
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

    // Step 2: Bangun query Mengantar
    const stripKab = s => (s || '').replace(/^(kabupaten|kota|kab\.?)\s*/i, '').trim();
    let queryMengantar = wilayah;
    let queryDisplay   = wilayah;
    if (lokal) {
      queryMengantar = formatWilayahMengantar(lokal);
      queryDisplay   = formatWilayah(lokal);
      console.log(`[hitungOngkir] lokal: "${lokal.kelurahan}, ${lokal.kecamatan}, ${lokal.kabupaten}" → query: "${queryMengantar}"`);
    }

    // Step 3: Cari destination_id — dengan fallback query bertahap
    // API baru lebih cocok dengan keyword tunggal (satu kata/frasa) daripada comma-separated
    // Pecah wilayah string jadi bagian-bagian (format: kelurahan, kecamatan, kabupaten, provinsi)
    const wParts = wilayah.split(',').map(s => s.trim()).filter(Boolean);
    const [wKel = '', wKec = '', wKab = '', wProv = ''] = wParts;

    const queryFallbacks = lokal ? [
      // Pakai data lokal yang sudah terstruktur
      lokal.kelurahan,
      [lokal.kelurahan, lokal.kecamatan].filter(Boolean).join(' '),
      lokal.kecamatan,
      [lokal.kecamatan, stripKab(lokal.kabupaten)].filter(Boolean).join(' '),
    ] : [
      // Tidak ada di DB lokal — gunakan parts dari wilayah string
      // Prioritas: kelurahan+kecamatan dulu (paling spesifik), baru satu per satu
      wKel && wKec ? `${wKel} ${wKec}` : null,
      wKec && wKab ? `${wKec} ${stripKab(wKab)}` : null,
      wKel,
      wKec,
    ].filter(Boolean);

    // Kirim semua query fallback secara parallel, gabung SEMUA hasil untuk scoring
    const searchResults = await Promise.all(
      queryFallbacks.map(q =>
        mengantarFetch(`address/autofill?keyword=${encodeURIComponent(q)}`, 15000)
          .then(json => {
            const res = Array.isArray(json) ? json : (json?.data || []);
            console.log(`[hitungOngkir] search "${q}" → ${res.length} results`);
            return res;
          })
          .catch(() => [])
      )
    );
    // Gabung semua hasil (deduplikasi by _id) untuk scoring komprehensif
    const seenIds = new Set();
    const allAreas = searchResults.flat().filter(a => {
      const id = a._id || a.id;
      if (!id || seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });

    if (!allAreas.length) {
      console.error(`[hitungOngkir] Semua search fallback gagal untuk "${queryMengantar}"`);
      return null;
    }

    // Step 3b: Pilih area terbaik — scoring dari SEMUA hasil semua keyword
    const normStr = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const aSubdistrict = a => a.SUBDISTRICT_NAME || a.subdistrict || '';
    const aDistrict    = a => a.DISTRICT_NAME    || a.district    || '';
    const aCity        = a => a.CITY_NAME        || a.city        || a.regency || '';
    const aProvince    = a => a.PROVINCE_NAME    || a.province    || '';
    // Pecah wilayah penuh jadi parts untuk scoring (kelurahan, kecamatan, kabupaten, provinsi)
    const wilayahParts = wilayah.toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
    let bestArea = allAreas[0], bestScore = -1;
    for (const a of allAreas) {
      let score = 0;
      if (lokal) {
        if (normStr(aSubdistrict(a)) === normStr(lokal.kelurahan)) score += 50;
        else if (aSubdistrict(a).toLowerCase().includes(lokal.kelurahan.toLowerCase())) score += 30;
        if (normStr(aDistrict(a)) === normStr(lokal.kecamatan)) score += 30;
        else if (aDistrict(a).toLowerCase().includes(lokal.kecamatan.toLowerCase())) score += 15;
        if (normStr(aCity(a)) === normStr(lokal.kabupaten)) score += 20;
        if (normStr(aProvince(a)) === normStr(lokal.provinsi)) score += 10;
      } else {
        const aFull = [aSubdistrict(a), aDistrict(a), aCity(a), aProvince(a)].filter(Boolean).join(' ').toLowerCase();
        for (const part of wilayahParts) {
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
    const areas = allAreas; // untuk kompatibilitas log di bawah

    const areaId  = bestArea._id || bestArea.id;
    const areaNama = aSubdistrict(bestArea) || bestArea.name || wilayah;
    console.log(`[hitungOngkir] best area: "${areaNama}" id=${areaId} score=${bestScore}`);
    if (!areaId) { console.error('[hitungOngkir] areaId null'); return null; }

    // Step 3c: Ambil estimasi tarif
    const weight = ((product?.berat_gram || 1000) / 1000) * qty;
    const originId = userMngOriginId || MENGANTAR_ORIGIN_ID;
    const ratesJson = await mengantarFetch(
      `order/allEstimatePublic?origin_id=${originId}&destination_id=${areaId}&weight=${weight}`,
      30000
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
    const whitelist = await sbGet('courier_whitelist',
      `?user_id=eq.${product?.user_id || ''}&aktif=eq.true`
    ).catch(() => []);
    console.log(`[hitungOngkir] whitelist=${whitelist.map(w=>w.nama).join(',')} rates=${rates.map(r=>`${r.courier_name}:${r.price}`).join(',')}`);
    if (whitelist.length) {
      const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      const filtered = rates.filter(r => {
        const rn = norm(r.courier_name);
        return whitelist.some(w => { const wn = norm(w.nama); return rn === wn || rn.startsWith(wn) || wn.startsWith(rn); });
      });
      if (filtered.length) rates = filtered;
    }

    // Step 5: Pilih termurah
    rates.sort((a, b) => a.price - b.price);
    const best       = rates[0];
    const ekspedisi  = best.courier_name;
    const ongkirAsli = best.price;

    // Step 6: Promo ongkir
    const promo    = product?.promo_ongkir;
    const provinsi = lokal?.provinsi || bestArea.province || '';
    let ongkirPromo = ongkirAsli;
    if (promo?.tipe === 'gratis_penuh')        ongkirPromo = 0;
    else if (promo?.tipe === 'potong')         ongkirPromo = Math.max(0, ongkirAsli - getPromoPotongan(promo, null, ongkirAsli));
    else if (promo?.tipe === 'potong_wilayah') ongkirPromo = Math.max(0, ongkirAsli - getPromoPotongan(promo, provinsi, ongkirAsli));
    else if (promo?.tipe === 'gratis_sd')      ongkirPromo = Math.max(0, ongkirAsli - (promo.nilai || 0));

    const harga = resolveHargaBundling(product, qty);

    // Step 7: Hitung total
    const feeCOD             = Math.ceil((harga + ongkirPromo) * 0.05);
    const totalTransferBulat = bulatkan(harga + ongkirPromo);
    const totalCODBulat      = bulatkan(harga + ongkirPromo + feeCOD);
    const feeCODBulat        = totalCODBulat - harga - ongkirPromo;

    const allRates = rates.map(r => {
      let rPromo = r.price;
      if (promo?.tipe === 'gratis_penuh')        rPromo = 0;
      else if (promo?.tipe === 'potong')         rPromo = Math.max(0, r.price - getPromoPotongan(promo, null, r.price));
      else if (promo?.tipe === 'potong_wilayah') rPromo = Math.max(0, r.price - getPromoPotongan(promo, provinsi, r.price));
      else if (promo?.tipe === 'gratis_sd')      rPromo = Math.max(0, r.price - (promo.nilai || 0));
      const rFeeCOD = Math.ceil((harga + rPromo) * 0.05);
      return { nama: r.courier_name, ongkir: r.price, ongkirPromo: rPromo, totalTF: bulatkan(harga + rPromo), totalCOD: bulatkan(harga + rPromo + rFeeCOD), cod_supported: r.cod_supported };
    });

    return {
      ekspedisi, ongkirAsli, ongkirPromo,
      totalTransfer: totalTransferBulat,
      totalCOD: totalCODBulat,
      feeCOD: feeCODBulat,
      harga, allRates,
      area: {
        kelurahan: lokal?.kelurahan || bestArea.SUBDISTRICT_NAME || bestArea.subdistrict || '',
        kecamatan: lokal?.kecamatan || bestArea.DISTRICT_NAME    || bestArea.district    || '',
        kota:      lokal?.kabupaten || bestArea.CITY_NAME        || bestArea.city        || bestArea.regency || '',
        provinsi:  lokal?.provinsi  || bestArea.PROVINCE_NAME    || bestArea.province    || '',
        kodePos:   bestArea.ZIP_CODE || bestArea.postal_code || bestArea.posCode || '',
      },
    };
  } catch(e) {
    console.error('[hitungOngkir] error:', e.message);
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

/* loadClosingInsights, learnResponseTime → imported from ./_lib/closing */
/* cekWilayahRisk → removed (VALIDASI_URL not used in CRM) */


/* ── BUILD INJEKSI ONGKIR untuk Claude ───────────────────── */
function buildOngkirInjeksi(hasil, product, konteks = '') {
  const fmt = (n) => `Rp ${n.toLocaleString('id-ID')}`;
  const ongkirAsli  = hasil.ongkirAsli;
  const ongkirPromo = hasil.ongkirPromo;
  const ongkirDisplay = ongkirAsli !== ongkirPromo
    ? `~${fmt(ongkirAsli)}~ ${fmt(ongkirPromo)}`
    : fmt(ongkirPromo);

  const areaFull = hasil.area
    ? [hasil.area.kecamatan, hasil.area.kota, hasil.area.provinsi].filter(Boolean).join(', ')
    : '';

  // Tabel semua kurir yang tersedia
  const tabelKurir = (hasil.allRates || []).map(r => {
    const potongan = r.ongkir !== r.ongkirPromo ? ` (hemat ${fmt(r.ongkir - r.ongkirPromo)})` : '';
    return `- ${r.nama}: ongkir ${fmt(r.ongkir)}${potongan} → TF total ${fmt(r.totalTF)} | COD total ${fmt(r.totalCOD)}`;
  }).join('\n');

  const hasBundling = Array.isArray(product?.harga_bundling) && product.harga_bundling.length > 0;
  const paketPrioritas = hasBundling ? product.harga_bundling.find(p => p.prioritas) : null;

  let hargaSection;

  if (hasBundling) {
    const defaultPaket  = paketPrioritas || product.harga_bundling[0];
    const defaultHarga  = defaultPaket.harga;
    const defaultFeeCOD = Math.ceil((defaultHarga + ongkirPromo) * 0.05);
    const defaultTotalTF  = defaultHarga + ongkirPromo;
    const defaultTotalCOD = defaultHarga + ongkirPromo + defaultFeeCOD;

    // Tabel semua paket (hanya ditampilkan ke Claude, TIDAK ke customer kecuali ditanya)
    const tabelSemuaPaket = product.harga_bundling.map(p => {
      const hp     = p.harga;
      const fee    = Math.ceil((hp + ongkirPromo) * 0.05);
      const tTF    = hp + ongkirPromo;
      const tCOD   = hp + ongkirPromo + fee;
      return `- Paket ${p.qty} box${p.prioritas ? ' ⭐' : ''}: TF total ${fmt(tTF)} | COD total ${fmt(tCOD)}`;
    }).join('\n');

    hargaSection = `Tampilkan HANYA paket PRIORITAS ini ke customer (jangan ubah angka):

Paket ${defaultPaket.qty} box ${product?.nama || 'Produk'}:
💳 Transfer: ${fmt(defaultHarga)} + ongkir ${ongkirDisplay} = TOTAL ${fmt(defaultTotalTF)}
📦 COD: ${fmt(defaultHarga)} + ongkir ${ongkirDisplay} + admin ${fmt(defaultFeeCOD)} = TOTAL ${fmt(defaultTotalCOD)}

Via ${hasil.ekspedisi} ya kak 🚗

Setelah tampilkan harga, tanya metode bayar: "Kakak enaknya COD atau Transfer? 😊"

PAKET LAIN (jangan sebut ke customer kecuali customer nanya ada paket/harga lain):
${tabelSemuaPaket}`;

  } else {
    // Produk tanpa bundling — tampilkan harga satuan normal
    hargaSection = `Tampilkan PERSIS ini ke customer (jangan ubah angka):

${product?.nama || 'Produk'} ${fmt(hasil.harga)}

💳 Transfer
${product?.nama || 'Produk'} ${fmt(hasil.harga)} + ongkir ${ongkirDisplay} = TOTAL ${fmt(hasil.totalTransfer)}

📦 COD
${product?.nama || 'Produk'} ${fmt(hasil.harga)} + ongkir ${ongkirDisplay} + admin ${fmt(hasil.feeCOD)} = TOTAL ${fmt(hasil.totalCOD)}

Via ${hasil.ekspedisi} ya kak 🚗

SETELAH tampilkan harga di atas, tanya dengan santai: "Biasanya kakak lebih suka pakai kurir apa kak? Bisa aku cekkan juga 😊"`;
  }

  return `[SISTEM] ${konteks}Ongkir sudah dihitung. Rekomendasi termurah: ${hasil.ekspedisi}.
${areaFull ? `Area yang dicocokkan sistem: ${areaFull}. Sebutkan nama area ini ke customer saat konfirmasi, contoh: "Oke kak, ongkir ke ${areaFull} ya 😊"` : ''}

${hargaSection}

DATA SEMUA KURIR TERSEDIA (untuk jawab kalau customer tanya kurir lain — jangan sebut ke customer kecuali ditanya):
${tabelKurir}

Kalau customer tanya harga kurir lain (misal "kalau JNE berapa?"), jawab langsung dari data di atas. Jangan bilang "sistem pilih otomatis".
Kalau customer MINTA kurir tertentu (misal "JNE aja", "pakai sicepat dong") → konfirmasi dan tampilkan total baru pakai kurir itu, lalu tulis marker [GANTI_KURIR:nama_kurir] di akhir pesan.
Contoh: "Oke kak, pakai JNE ya! Total Transfer Rp X / COD Rp Y 😊 [GANTI_KURIR:JNE]"`;
}

/* getOrderNumber, buildClosingMessage, buildCustomerConfirmMsg → imported from ./_lib/repeat-order */


/* ── IN-MEMORY DEDUP (anti-double dari 2 session sama nomor) ─ */
const _wamidSeen = new Map();
function _markWamid(id) {
  _wamidSeen.set(id, Date.now());
  setTimeout(() => _wamidSeen.delete(id), 60000);
}

/* ── MAIN HANDLER ─────────────────────────────────────────── */
module.exports = async function handler(req, res) {
  // Vercel body size config
  if (req.method === 'POST' && !req.body) {
    return res.status(400).json({ ok: false, reason: 'no_body' });
  }
  if (req.method === 'GET') return res.status(200).send('Webhook Baileys aktif ✅');
  if (req.method !== 'POST') return res.status(405).end();

  try {
    const body = req.body || {};

    // Verifikasi secret
    if (!WEBHOOK_SECRET || typeof body.secret !== 'string' || !safeEqual(body.secret, WEBHOOK_SECRET)) {
      console.warn('Secret tidak valid — tidak cocok');
      return res.status(200).json({ ok: false, reason: 'invalid_secret' });
    }

    // ── Story WA pelanggan (status@broadcast): simpan saja, tidak dibalas, lalu selesai ──
    if (isStoryPayload(body)) {
      const hasil = await simpanStory(body);
      return res.status(200).json({ ok: true, story: true, ...hasil });
    }

    const reply_jid   = body.reply_jid || normalizeWA(body.wa_number || ''); // untuk kirim WA (LID atau normal)
    const wa_number   = normalizeWA(body.wa_number || '');                  // nomor asli untuk disimpan ke customer
    const pushName    = body.push_name || wa_number;
    const msgId       = body.msg_id || null;  // WA message ID dari Baileys
    let message       = String(body.message || '').trim();
    const messageType = body.message_type || 'text';
    const mediaUrl    = body.media_url || null;
    const referral    = body.referral || null; // dari CTWA

    // ── Idempotency check: skip kalau msg_id sudah pernah diproses ──
    if (msgId) {
      // 1) In-memory check (cegah race condition 2 session sama nomor)
      if (_wamidSeen.has(msgId)) {
        console.log(`[dedup] msg_id ${msgId} sudah di in-memory, skip`);
        return res.status(200).json({ ok: true, skipped: 'duplicate_inmem' });
      }
      _markWamid(msgId); // tandai sekarang, sebelum proses apapun

      // 2) DB check (kalau Vercel spawn instance berbeda)
      const alreadyProcessed = await sbGet('conv_messages', `?wamid=eq.${encodeURIComponent(msgId)}&limit=1`).catch(() => []);
      if (alreadyProcessed.length) {
        console.log(`[dedup] msg_id ${msgId} sudah di DB, skip`);
        return res.status(200).json({ ok: true, skipped: 'duplicate_msgid' });
      }
    }

    console.log(`wa_number="${wa_number}" reply_jid="${reply_jid}" message="${message}" type="${messageType}"`);
    if (!reply_jid || (!message && messageType === 'text')) {
      console.warn('wa_number atau message kosong');
      return res.status(200).json({ ok: false, reason: 'empty_message' });
    }

    console.log(`Pesan dari ${pushName} (${wa_number}): ${message.slice(0, 80)}`);

    // ── FROM_ME: pesan dari HP CS — simpan ke DB, skip AI ──────
    if (body.from_me) {
      console.log(`[from_me] Pesan keluar dari HP: ${wa_number} — simpan sebagai CS`);
      const sessionId = body.session_id;
      // Resolve product + userId dari session_id
      let fmUserId, fmProduct;
      const fmProd = await sbGet('products',
        `?wa_session_id=eq.${encodeURIComponent(sessionId)}&aktif=eq.true&limit=1`
      ).catch(() => []);
      if (fmProd.length) {
        fmProduct = fmProd[0];
        fmUserId  = fmProduct.user_id;
      } else {
        fmUserId = sessionId;
      }
      // Cari customer
      const normalizedFm = normalizeWA(wa_number);
      let fmCust = await sbGet('customers',
        `?user_id=eq.${fmUserId}&wa_number=eq.${encodeURIComponent(normalizedFm)}&limit=1`
      ).catch(() => []);
      if (!fmCust.length && reply_jid) {
        fmCust = await sbGet('customers',
          `?user_id=eq.${fmUserId}&reply_jid=eq.${encodeURIComponent(reply_jid)}&limit=1`
        ).catch(() => []);
      }
      if (!fmCust.length) {
        console.log(`[from_me] Customer ${wa_number} tidak ditemukan — skip`);
        return res.status(200).json({ ok: true, skipped: 'from_me_no_customer' });
      }
      // Cari conversation (termasuk selesai — CS bisa chat ke siapapun dari HP)
      let fmConvs = await sbGet('conversations',
        `?user_id=eq.${fmUserId}&customer_id=eq.${fmCust[0].id}&status=neq.selesai&order=created_at.desc&limit=1`
      ).catch(() => []);
      // Fallback: cari conversation selesai juga
      if (!fmConvs.length) {
        fmConvs = await sbGet('conversations',
          `?user_id=eq.${fmUserId}&customer_id=eq.${fmCust[0].id}&order=created_at.desc&limit=1`
        ).catch(() => []);
      }
      if (!fmConvs.length) {
        console.log(`[from_me] Tidak ada conversation untuk ${wa_number} — skip`);
        return res.status(200).json({ ok: true, skipped: 'from_me_no_conv' });
      }
      const fmConv = fmConvs[0];
      // Simpan pesan sebagai CS + update last_msg_at + reopen kalau selesai
      const fmNow = new Date().toISOString();
      const convPatch = { last_msg_at: fmNow };
      if (fmConv.status === 'selesai') {
        convPatch.status = 'diproses';
        console.log(`[from_me] Reopen conv ${fmConv.id} dari selesai → diproses`);
      }
      await Promise.all([
        sbPost('conv_messages', {
          conversation_id: fmConv.id,
          role: 'cs',
          isi: message,
          wamid: msgId || null,
        }),
        sbPatch('conversations', `?id=eq.${fmConv.id}`, convPatch)
          .catch(e => console.warn(`[from_me] conv update gagal:`, e.message)),
      ]);
      console.log(`[from_me] Tersimpan di conv ${fmConv.id} sebagai CS`);
      return res.status(200).json({ ok: true, from_me: true, saved: true });
    }

    // ── Resolve userId + product dari session_id ──────────────
    // Multi-WA: coba cari produk langsung via wa_session_id (1 WA = 1 produk)
    // Fallback: session_id = user_id (backward compat, produk pertama)
    const sessionId = body.session_id;
    if (!sessionId) {
      console.warn('session_id kosong');
      return res.status(200).json({ ok: false, reason: 'no_session_id' });
    }
    let userId, product, sumber;
    const prodBySession = await sbGet('products',
      `?wa_session_id=eq.${encodeURIComponent(sessionId)}&aktif=eq.true&limit=1`
    ).catch(() => []);
    if (prodBySession.length) {
      product = prodBySession[0];
      userId  = product.user_id;
      sumber  = 'inbound';
      // Deteksi CTWA
      if (referral?.ad_id || referral?.headline) {
        const identifier = referral.ad_id || referral.headline;
        const mapping = await sbGet('ad_mapping',
          `?user_id=eq.${userId}&identifier=eq.${encodeURIComponent(identifier)}&aktif=eq.true&limit=1`
        ).catch(() => []);
        if (mapping.length) sumber = 'ctwa';
      }
      console.log(`[multi-wa] produk "${product.nama}" via wa_session_id`);
    } else {
      // Fallback lama: session_id = user_id
      userId = sessionId;
      const resolved = await resolveProduct(userId, referral, message);
      product = resolved.product;
      sumber  = resolved.sumber;
    }

    // session WA yang dipakai untuk kirim balas (wa_session_id produk, fallback ke userId)
    const waSession = product?.wa_session_id || userId;

    // ── Ambil rekening dari users table ───────────────────────
    const userRows = await sbGet('users', `?id=eq.${userId}&select=rekening,anthropic_key,ai_api_key,ai_provider,ai_global_override,group_jid,default_sumber&limit=1`).catch(() => []);
    const userRekening      = userRows[0]?.rekening      || null;
    const userAnthropicKey  = userRows[0]?.ai_api_key || userRows[0]?.anthropic_key || ANTHROPIC_KEY;
    const { key: aiKey, base: aiBase, fallback: aiFallback } = resolveAI(product, userAnthropicKey);
    const userGroupJid      = product?.group_jid || userRows[0]?.group_jid || WA_GROUP_JID;
    const userDefaultSumber = userRows[0]?.default_sumber || null;
    console.log(`Produk: ${product?.nama || 'tidak diketahui'} (${sumber})`);

    // Model AI: Haiku 5.5 untuk semua sumber (sama dengan BotWA)
    const MODEL_HAIKU = 'claude-haiku-5-5';
    const chatModel = MODEL_HAIKU;

    // ── Deteksi leads dari form web (pesan mengandung "isi form" + nama) ───
    let sumberFinal = sumber;
    const isFormLead = /isi form|sudah isi|formulir|form pemesanan|form order/i.test(message);
    let namaFromForm = null;
    if (isFormLead) {
      sumberFinal = 'form';
      // Extract nama: "atas nama X", "nama saya X", "nama: X"
      const namaMatch = message.match(/atas nama\s+([A-Za-z\s]+?)(?:[,.\n]|$)/i)
        || message.match(/nama saya\s+([A-Za-z\s]+?)(?:[,.\n]|$)/i)
        || message.match(/nama\s*[:=]\s*([A-Za-z\s]+?)(?:[,.\n]|$)/i);
      if (namaMatch) namaFromForm = namaMatch[1].trim();
      console.log(`[form lead] detected — nama: ${namaFromForm || '(tidak terdeteksi)'}`);
    }

    // ── Guard: CRM hanya balas kalau customer SUDAH ADA di tabel customers ──
    // Customer masuk via import order / generate-schedules, bukan dari chat masuk
    const normalizedGuard = normalizeWA(wa_number);
    let existingCustomer = await sbGet('customers',
      `?user_id=eq.${userId}&wa_number=eq.${encodeURIComponent(normalizedGuard)}&limit=1`
    ).catch(() => []);
    // Fallback: cek by reply_jid (handle LID)
    if (!existingCustomer.length && reply_jid) {
      existingCustomer = await sbGet('customers',
        `?user_id=eq.${userId}&reply_jid=eq.${encodeURIComponent(reply_jid)}&limit=1`
      ).catch(() => []);
    }
    if (!existingCustomer.length) {
      console.log(`[CRM] Customer ${wa_number} belum ada di tabel customers — skip, AI diam`);
      return res.status(200).json({ ok: true, skipped: 'not_crm_customer' });
    }

    const customer = existingCustomer[0];

    // Update reply_jid kalau belum ada
    if (reply_jid && !customer.reply_jid) {
      await sbPatch('customers', `?id=eq.${customer.id}`, { reply_jid }).catch(() => {});
      customer.reply_jid = reply_jid;
    }

    // Update nama dari form kalau lebih lengkap dari push_name
    if (namaFromForm && namaFromForm !== customer.nama) {
      await sbPatch('customers', `?id=eq.${customer.id}`, { nama: namaFromForm }).catch(() => {});
      customer.nama = namaFromForm;
      console.log(`[form lead] Update nama customer: ${namaFromForm}`);
    }

    // Simpan reply_jid (bisa berupa LID format seperti 224029940129807@lid)
    // supaya CS dari dashboard bisa kirim ke JID yang benar
    if (reply_jid && reply_jid !== customer.reply_jid) {
      await sbPatch('customers', `?id=eq.${customer.id}`, { reply_jid }).catch(() => {});
      customer.reply_jid = reply_jid;
    }

    // Tag product_id ke customer kalau belum ada — pakai produk dari session WA yang masuk
    if (product?.id && !customer.product_id) {
      await sbPatch('customers', `?id=eq.${customer.id}`, { product_id: product.id }).catch(() => {});
      customer.product_id = product.id;
      console.log(`[customer] Auto-tag product_id "${product.nama}" ke customer ${customer.id}`);
    }

    const conversation = await findOrCreateConversation(userId, customer.id, sumberFinal, product?.id);

    // Update produk ke conversation jika baru ketemu
    if (product?.id && !conversation.product_id) {
      await sbPatch('conversations', `?id=eq.${conversation.id}`, { product_id: product.id });
    }

    // ── Transcribe voice note jika ada (Groq Whisper) ─────────
    if (messageType === 'audio' && mediaUrl) {
      const transkripsi = await transcribeAudio(mediaUrl);
      // Cek apakah hasil transkripsi bermakna (bukan noise)
      // Noise = tidak ada huruf/angka sama sekali, ATAU terlalu banyak huruf berulang (5+ kali, >5 kemunculan)
      const isNoise = !transkripsi || transkripsi.trim().length < 3
        || /^[^a-zA-Z0-9\u00C0-\u024F\u4E00-\u9FFF\u0600-\u06FF]*$/.test(transkripsi)
        || (transkripsi.match(/([a-zA-Z])\1{4,}/g) || []).length > 5; // huruf berulang 5+ kali, >5 kemunculan

      if (transkripsi && !isNoise) {
        console.log(`VN transcribed: ${transkripsi.slice(0, 80)}`);
        message = `[SISTEM: Customer kirim voice note, isi: "${transkripsi}". Balas sesuai isi voice note tersebut, jangan bilang tidak bisa dengar VN.]`;
      } else {
        console.log(`VN noise/gagal: ${transkripsi}`);
        message = `[SISTEM: Customer kirim voice note tapi isinya tidak jelas/noise. Minta customer kirim ulang VN-nya atau ketik pesannya.]`;
      }
    }

    // ── Handle sticker, video, dokumen, dan media lain ─────────
    if (messageType === 'sticker') {
      message = `[SISTEM: Customer kirim sticker. Balas dengan ramah dan lanjutkan percakapan, jangan bilang tidak bisa lihat sticker.]`;
    } else if (messageType === 'video') {
      message = `[SISTEM: Customer kirim video. Tanya dengan ramah apa isi videonya atau minta jelaskan dalam bentuk teks/foto.]`;
    } else if (messageType === 'document') {
      message = `[SISTEM: Customer kirim dokumen/file. Tanya dengan ramah isi dokumennya apa, karena sistem tidak bisa baca dokumen.]`;
    } else if (messageType === 'location') {
      // Location biasanya sudah di-handle via Google Maps URL, tapi kalau native location:
      if (!message || message === '[location]') {
        message = `[SISTEM: Customer kirim lokasi. Konfirmasi nama kota/kecamatannya untuk cek ongkir.]`;
      }
    }

    // ── Analisa gambar jika ada (Claude Vision) ────────────────
    let imageAnalysis = null;
    if (messageType === 'image' && mediaUrl && mediaUrl.startsWith('data:image')) {
      try {
        // Deteksi media type dari data URL (jpeg, png, webp, gif) — case-insensitive
        const mediaTypeMatch = mediaUrl.match(/^data:image\/([a-z0-9]+);base64,/i);
        const imageFormat = (mediaTypeMatch?.[1] || 'jpeg').toLowerCase();
        const mediaType = `image/${imageFormat}`;
        const base64Data = mediaUrl.replace(/^data:image\/[a-z0-9]+;base64,/i, '');

        const visionRes = await fetchWithTimeout(`${aiBase}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': aiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: 'claude-haiku-5-5',
            max_tokens: 300,
            messages: [{
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: { type: 'base64', media_type: mediaType, data: base64Data },
                },
                {
                  type: 'text',
                  text: `Analisa gambar ini. Kemungkinan tipenya:
1. KTP (Kartu Tanda Penduduk) Indonesia
2. Bukti transfer / bukti pembayaran (struk ATM, screenshot m-banking, e-wallet, QRIS berhasil)
3. Gambar produk / foto unboxing / testimoni
4. Lainnya

Jawab dalam format JSON:
{
  "tipe": "ktp" atau "bukti_tf" atau "foto_produk" atau "lainnya",
  "keterangan": "penjelasan singkat isi gambar",
  "ktp": {
    "nama": "nama lengkap di KTP",
    "kota": "kota atau kabupaten"
  },
  "nominal": angka nominal transfer tanpa titik/Rp (mis. 185000),
  "bank": "bank / e-wallet pengirim",
  "tanggal": "tanggal transfer seperti tertulis",
  "nama_pengirim": "nama pengirim kalau terlihat"
}

Field "ktp" hanya diisi jika tipe = "ktp", selainnya null.
Field "nominal", "bank", "tanggal", "nama_pengirim" hanya diisi jika tipe = "bukti_tf", selainnya null.`,
                },
              ],
            }],
          }),
        }, 20000); // 20 detik untuk vision analysis
        const visionData = await visionRes.json();
        const raw = visionData.content?.[0]?.text || '';
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        if (jsonMatch) imageAnalysis = JSON.parse(jsonMatch[0]);
        console.log('Image analysis:', JSON.stringify(imageAnalysis));
      } catch(e) {
        console.error('Vision error:', e.message);
      }
    }

    // ── Simpan pesan masuk ─────────────────────────────────────
    const msgText = message || (imageAnalysis
      ? imageAnalysis.tipe === 'ktp'
        ? `[KTP terkirim — ${imageAnalysis.ktp?.nama || 'nama tidak terbaca'}]`
        : imageAnalysis.tipe === 'bukti_tf'
        ? `[Gambar terkirim — Bukti TF${imageAnalysis.nominal ? ` Rp ${Number(String(imageAnalysis.nominal).replace(/\D/g, '') || 0).toLocaleString('id-ID')}` : ''}${imageAnalysis.bank ? ` · ${imageAnalysis.bank}` : ''}]`
        : `[Gambar terkirim — ${imageAnalysis.keterangan || messageType}]`
      : `[${messageType}]`);
    const savedMsg = await saveMessage(conversation.id, 'customer', msgText, msgId);
    const savedMsgId = savedMsg?.[0]?.id;
    // Pesan yang sama sudah disimpan request lain (webhook dikirim ulang / 2 instance) →
    // request itu yang membalas. Dulu tetap lanjut ke AI → pelanggan dapat 2 balasan.
    if (msgId && !savedMsgId) {
      console.log(`[dedup] msg_id ${msgId} sudah disimpan request lain, skip balas`);
      return res.status(200).json({ ok: true, skipped: 'duplicate_msgid_race' });
    }

    // ── QC Transfer: bukti TF untuk repeat order Transfer ─────────
    // Dijalankan SEBELUM debounce/eskalasi: kalau customer kirim bukti lalu langsung "done",
    // request gambar ini bisa di-skip debounce — bukti tetap harus tercatat.
    let buktiQC = null;
    if (messageType === 'image' && mediaUrl) {
      buktiQC = await simpanBuktiTF({ userId, customer, imageAnalysis, mediaUrl });
      if (buktiQC && userGroupJid) {
        const o = buktiQC.order;
        const fmt = v => `Rp ${Math.round(Number(v) || 0).toLocaleString('id-ID')}`;
        const cek = buktiQC.cocok === true ? 'cocok ✅' : buktiQC.cocok === false ? 'BEDA ⚠️' : 'belum terbaca ❓';
        const notifQC = `🧾 *BUKTI TRANSFER MASUK*\n\n👤 ${customer.nama || wa_number}\n📦 ${o.product_nama || product?.nama || '-'} × ${o.qty || 1}\n💰 Total order: ${o.total_harga ? fmt(o.total_harga) : '-'}\n💳 Nominal di bukti: ${buktiQC.nominal ? fmt(buktiQC.nominal) : '?'} (${cek})\n📞 ${wa_number}\n\nCek & ACC di halaman QC Transfer CRM.`;
        sendWA(waSession, userGroupJid, notifQC, true).catch(e => console.error('[qc-tf] Notif grup gagal:', e.message));
      }
    }

    // Log objeksi closing — hanya kalau customer sudah pernah tunjukkan intent beli (close_intent_at set)
    // Supaya pesan casual yang kebetulan match pattern tidak ikut terhitung
    const objTipe = detectObjeksi(message);
    if (objTipe && conversation.close_intent_at) {
      sbPost('closing_objections', {
        user_id:         userId,
        product_id:      product?.id || null,
        customer_id:     customer?.id || null,
        conversation_id: conversation?.id || null,
        tipe:            objTipe,
        pesan:           (message || '').slice(0, 300),
      }).catch(() => {});
    }

    // ── Fetch order terakhir customer (untuk close-intent check & system prompt) ──
    let latestOrder = null;
    try {
      // Order terbaru nomor ini (format 62xxx maupun 0xxx). Utamakan order untuk produk
      // nomor WA yang dichat ini — customer bisa punya order beberapa produk.
      const hp = phoneInFilter('nomer_hp', wa_number);
      const sel = `&order=tanggal.desc.nullslast,created_at.desc&limit=1`;
      let orderRows = [];
      if (product?.id) {
        orderRows = await sbGet('orders', `?user_id=eq.${userId}&${hp}&product_id=eq.${product.id}${sel}`).catch(() => []);
      }
      if (!orderRows.length) {
        orderRows = await sbGet('orders', `?user_id=eq.${userId}&${hp}${sel}`).catch(() => []);
      }
      if (orderRows.length) latestOrder = orderRows[0];
      console.log(`[order] found=${!!latestOrder} resi=${latestOrder?.nomer_resi}`);
    } catch(e) { console.log('[order] fetch error', e.message); }

    // ── Deteksi sinyal kuat intent beli → flag close_intent_at ──
    // Aktif untuk 2 scenario:
    // 1. New/prospect customer (belum ada order SAMPAI) → langsung flag
    // 2. Existing customer yang sudah pernah beli → cek threshold produk hampir habis
    const isCloseIntent = detectCloseIntent(message);
    if (isCloseIntent) {
      const hasDelivered = latestOrder?.status_resi === 'SAMPAI';
      let shouldFlag = false;

      if (!hasDelivered) {
        // Prospect / new customer yang nanya harga/ongkir → langsung flag
        shouldFlag = true;
        console.log(`[close-intent] New/prospect customer nanya harga/ongkir: "${message.slice(0,60)}" → flag`);
      } else {
        // Existing customer yang sudah pernah beli → cek apakah produk sudah hampir habis
        const konsumsiHari = product?.konsumsi_hari || null;
        if (konsumsiHari) {
          const bufferReorder = product?.buffer_reorder_hari ?? 3;
          const qtyBeli       = latestOrder?.jumlah_produk || 1;
          const threshold     = (qtyBeli * konsumsiHari) - bufferReorder;
          const baseDate      = latestOrder?.tgl_delivered || latestOrder?.created_at;
          const daysSince     = baseDate ? (Date.now() - new Date(baseDate).getTime()) / (1000 * 60 * 60 * 24) : 0;
          shouldFlag = daysSince >= threshold;
          console.log(`[close-intent] Repeat customer: daysSince=${Math.round(daysSince)} threshold=${threshold} (${qtyBeli}×${konsumsiHari}-${bufferReorder}) flag=${shouldFlag}`);
        } else {
          // Produk tidak punya konsumsi_hari → flag saja
          shouldFlag = true;
        }
      }

      if (shouldFlag) {
        sbPatch('conversations', `?id=eq.${conversation.id}`, {
          close_intent_at: new Date().toISOString(),
          close_fu_count: 0,
        }).catch(() => {});
        console.log(`[close-intent] Sinyal kuat terdeteksi: "${message.slice(0,60)}" → flag di-set`);
      }
    }
    // Reset close_intent jika customer sudah jawab/aktif kembali (bukan sinyal beli)
    // Supaya tidak double FU kalau customer sudah dilayani
    if (!isCloseIntent && conversation.close_intent_at) {
      sbPatch('conversations', `?id=eq.${conversation.id}`, {
        close_intent_at: null,
        close_fu_count: 0,
      }).catch(() => {});
    }

    // Update last_msg_at saat pesan customer masuk agar inbox langsung refresh
    await sbPatch('conversations', `?id=eq.${conversation.id}`, {
      last_msg_at: new Date().toISOString(),
    }).catch(() => {});

    // ── Smart timing: pelajari jam response customer ──
    // Kalau conv sumber FU → catat jam customer balas → update optimal_send_hour
    learnResponseTime(conversation, customer.id).catch(() => {});


    // ── Debounce: kalau customer kirim 2+ pesan cepat, proses hanya yang terakhir ──
    // 2500ms cukup untuk menangkap ketikan cepat berturut-turut
    await new Promise(r => setTimeout(r, 2500));
    if (savedMsgId) {
      const latestMsg = await sbGet('conv_messages',
        `?conversation_id=eq.${conversation.id}&role=eq.customer&order=created_at.desc&limit=1`
      );
      if (latestMsg[0]?.id && latestMsg[0].id !== savedMsgId) {
        console.log(`Debounce: ada pesan lebih baru (${latestMsg[0].id}), skip`);
        return res.status(200).json({ ok: true, skipped: 'debounced' });
      }
    }

    // ── Cek apakah sudah eskalasi → AI diam, CS manusia yang balas ──
    if (conversation.status === 'eskalasi') {
      console.log(`Conversation ${conversation.id} status eskalasi — AI skip, tunggu CS manusia`);
      // Tetap update last_msg_at agar inbox sort benar
      await sbPatch('conversations', `?id=eq.${conversation.id}`, {
        last_msg_at: new Date().toISOString(),
      }).catch(() => {});
      return res.status(200).json({ ok: true, skipped: 'eskalasi' });
    }

    // ── State conversation ────────────────────────────────────
    const convState = conversation.state || {};

    // ── Real-time tracking: inject kalau customer tanya soal resi/paket ──
    let realtimeTracking = null;
    if (latestOrder?.nomer_resi && latestOrder?.ekspedisi) {
      const tanyaResi = /sampai mana|mana paket|paket(nya|ku|saya)|pesanan(nya|ku|saya)|kiriman|tracking|cek resi|lacak|nomor resi|no resi|nomer resi|kapan (sampai|nyampe|tiba)|estimasi|sudah (dikirim|dimana|ada dimana|sampai)|belum (sampai|diterima)|kenapa belum|lama banget|lama nih/i.test(message);
      if (tanyaResi) {
        try {
          const courierMap = {
            'JNE':'JNE','JNT':'JT','J&T':'JT','SICEPAT':'SiCepat','SICE':'SiCepat',
            'ANTERAJA':'anteraja','ANTER':'anteraja','NINJA':'Ninja','SAP':'SAP',
            'LION':'lion','LIONPARCEL':'lion','TIKI':'tiki','IDEXPRESS':'iDexpress','IDEX':'iDexpress',
            'REX':'rex','GRAB':'grab','GOJEK':'gojek','GOSEND':'gojek',
          };
          const courierKey = (latestOrder.ekspedisi || '').toUpperCase().replace(/[^A-Z0-9&]/g,'');
          const courierNorm = courierMap[courierKey] || latestOrder.ekspedisi;
          const trackUrl = `order/getPublic?tracking_number=${encodeURIComponent(latestOrder.nomer_resi)}&courier=${encodeURIComponent(courierNorm)}`;
          const trackData = await mengantarFetch(trackUrl, 10000);
          if (trackData?.success && trackData?.data) {
            const d = trackData.data;
            const history = Array.isArray(d.history) ? d.history : [];
            const recent = history.slice(-5); // 5 event terbaru
            const lines = recent.map(h => {
              const ts = h.date ? new Date(h.date).toLocaleDateString('id-ID',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}) : '';
              return `- ${ts ? ts + ': ' : ''}${h.desc || h.code || ''}`;
            });
            realtimeTracking = [
              `Resi: ${latestOrder.nomer_resi} (${latestOrder.ekspedisi})`,
              `Status: ${d.statusCategory || d.status || latestOrder.status_resi || '-'}`,
              `Update terbaru:`,
              ...lines,
            ].join('\n');
            console.log(`[tracking] live data injected for ${latestOrder.nomer_resi}`);
          }
        } catch(e) {
          console.log('[tracking] fetch gagal:', e.message);
        }
      }
    }

    // Hasil cek COD untuk repeat order (diisi saat bikin tabel kalkulasi)
    let codRepeat = null;

    // ── Build system prompt + inject ringkasan ────────────────
    let systemPrompt = buildTemplatePrompt(product, customer, conversation, sumber, userRekening);

    // Inject data customer + order ke system prompt
    {
      const fmtRp = (v) => v ? `Rp ${Number(v).toLocaleString('id-ID')}` : null;
      const fmtTgl = (v) => v ? new Date(v).toLocaleDateString('id-ID', { day:'numeric', month:'long', year:'numeric' }) : null;

      let ctx = '\n\nDATA CUSTOMER & ORDER TERAKHIR:';
      ctx += `\n- No HP/WA: ${wa_number}`;
      if (customer?.nama && customer.nama !== wa_number) ctx += `\n- Nama: ${customer.nama}`;

      if (latestOrder) {
        ctx += `\n\nDATA ORDER TERAKHIR (sudah dibeli & dikirim):`;
        ctx += `\n- Nama customer: ${latestOrder.nama_customer || customer?.nama || '-'}`;
        ctx += `\n- Produk       : ${latestOrder.produk || product?.nama || '-'}`;
        if (latestOrder.jumlah_produk)  ctx += `\n- Jumlah       : ${latestOrder.jumlah_produk} pcs`;
        if (latestOrder.keluhan)        ctx += `\n- Keluhan/kondisi: ${latestOrder.keluhan}`;
        if (latestOrder.tanggal)        ctx += `\n- Tgl order    : ${fmtTgl(latestOrder.tanggal)}`;
        if (latestOrder.cs)             ctx += `\n- CS yang handle: ${latestOrder.cs}`;
        if (latestOrder.payment)        ctx += `\n- Metode bayar : ${latestOrder.payment}`;
        if (latestOrder.promo)          ctx += `\n- Promo        : ${latestOrder.promo}`;
        if (latestOrder.ekspedisi)      ctx += `\n- Ekspedisi    : ${latestOrder.ekspedisi}`;
        if (latestOrder.nomer_resi)     ctx += `\n- No. Resi     : ${latestOrder.nomer_resi}`;
        if (latestOrder.status_resi)    ctx += `\n- Status resi  : ${latestOrder.status_resi}`;
        if (latestOrder.tgl_delivered || customer?.tgl_delivered) {
          ctx += `\n- Tgl delivered: ${fmtTgl(latestOrder.tgl_delivered || customer.tgl_delivered)}`;
        }
        if (latestOrder.harga_produk)   ctx += `\n- Harga produk : ${fmtRp(latestOrder.harga_produk)}`;
        if (latestOrder.ongkir)         ctx += `\n- Ongkos kirim : ${fmtRp(latestOrder.ongkir)}`;
        if (latestOrder.potongan_ongkir > 0) ctx += `\n- Pot. ongkir  : ${fmtRp(latestOrder.potongan_ongkir)}`;
        if (latestOrder.admin > 0)      ctx += `\n- Biaya admin  : ${fmtRp(latestOrder.admin)}`;
        if (latestOrder.potongan_admin > 0) ctx += `\n- Pot. admin   : ${fmtRp(latestOrder.potongan_admin)}`;
        if (latestOrder.jumlah_cod)     ctx += `\n- Total COD    : ${fmtRp(latestOrder.jumlah_cod)}`;
        if (latestOrder.alamat)         ctx += `\n- Alamat kirim : ${latestOrder.alamat}`;
        ctx += `\n\nGunakan semua data di atas saat customer bertanya. JANGAN pura-pura tidak tahu kalau datanya ada di sini.`;

        // Guard: paket belum sampai → instruksi khusus
        const statusResi = latestOrder.status_resi;
        if (statusResi && statusResi !== 'SAMPAI') {
          ctx += `\n\n⚠️ PENTING: Paket BELUM SAMPAI (status saat ini: ${statusResi}). JANGAN tanya pengalaman memakai produk, JANGAN tanya "udah dicoba?", JANGAN minta feedback/testimoni. Fokus hanya pada update pengiriman dan bantu kalau customer ada pertanyaan soal paket.`;
          if (latestOrder.jumlah_cod) {
            ctx += `\n\n💡 JIKA CUSTOMER TANYA HARGA: Ini bukan order baru — paket sudah dikirim dan belum dibayar (COD). Jawab bahwa total yang harus dibayar ke kurir adalah Rp ${Math.round(latestOrder.jumlah_cod).toLocaleString('id-ID')}. JANGAN tampilkan harga produk untuk beli baru.`;
          }
        }

        if (realtimeTracking) {
          ctx += `\n\nINFO RESI REAL-TIME (baru dicek barusan):\n${realtimeTracking}\nGunakan info ini untuk jawab pertanyaan customer soal posisi/status paket. Sampaikan dengan bahasa natural dan ramah.`;
        }

        // Kalkulasi repeat order otomatis — angka dari api/_lib/repeat-calc.js
        // (rumus yang sama dipakai lagi saat konfirmasi, jadi total tidak bergantung ke AI)
        {
          const fmt = v => `Rp ${Math.round(v || 0).toLocaleString('id-ID')}`;
          // Kalau customer sempat ganti kurir ([CEK_ONGKIR]) → pakai kurir & ongkir pilihannya
          const ongkirAsli    = convState.repeat_ongkir_asli != null ? convState.repeat_ongkir_asli : (latestOrder.ongkir || 0);
          const ekspedisiLama = convState.repeat_ekspedisi || latestOrder.ekspedisi || '?';
          const rules         = Array.isArray(product?.diskon_repeat_rules) ? product.diskon_repeat_rules : [];

          // Cek COD (pernah retur / wilayah tanpa COD). Disimpan di state 24 jam supaya tidak cek tiap pesan.
          const cached = convState.cod_check;
          const cacheFresh = cached && cached.at && (Date.now() - new Date(cached.at).getTime() < 24 * 3600 * 1000)
            && (cached.eksp || null) === (convState.repeat_ekspedisi || latestOrder.ekspedisi || null);
          codRepeat = cacheFresh ? cached : await cekCodRepeat({
            userId, waNumber: wa_number, customer, latestOrder, product,
            ekspedisi: convState.repeat_ekspedisi || latestOrder.ekspedisi,
          }, { sbGet, hitungOngkir }).catch(() => null);
          if (codRepeat && !cacheFresh) {
            updateConvState(conversation.id, { cod_check: codRepeat }).catch(() => {});
          }
          const codOk = !codRepeat || codRepeat.ok !== false;

          // Buat tabel per qty (semua qty yang ada di bundling + rules, plus 1-3)
          const bundlingList = Array.isArray(product?.harga_bundling) ? product.harga_bundling : [];
          const ruleQtys     = rules.map(r => r.qty);
          const qtyList      = [...new Set([1, 2, 3, ...bundlingList.map(b => b.qty), ...ruleQtys])].sort((a,b) => a-b);

          let tabelQty = '';
          for (const q of qtyList) {
            const c = hitungRepeat(product, latestOrder, q, ongkirAsli);
            let diskonDesc = '';
            if (c.dProdukRp > 0) diskonDesc += ` | diskon produk ${fmt(c.dProdukRp)}`;
            if (c.dOngkirRp > 0) diskonDesc += ` | diskon ongkir ${fmt(c.dOngkirRp)}`;
            tabelQty += `\nQty ${q}: produk normal ${fmt(c.hargaQ)} → setelah diskon ${fmt(c.hargaAfter)} | ongkir normal ${fmt(c.ongkirAsli)} → setelah diskon ${fmt(c.ongkirAfter)} | TF: ${fmt(c.totalTF)}${codOk ? ` | COD: ${fmt(c.totalCOD)}` : ''}${c.hematRp > 0 ? ` | Hemat ${fmt(c.hematRp)} (${c.hematPct}%)` : ''}${diskonDesc}`;
          }

          if (!codOk) {
            ctx += `\n\n⛔ COD TIDAK TERSEDIA untuk customer ini (${codRepeat.alasan === 'pernah_retur' ? 'riwayat paket retur' : 'kurir ke wilayahnya tidak melayani COD'}).
- Tawarkan TRANSFER saja. JANGAN tulis baris "Total COD", JANGAN tanya "Transfer atau COD".
- Kalau customer minta COD → jelaskan dengan sopan COD belum bisa untuk pengiriman ke alamatnya, ajak transfer.
- Marker konfirmasi WAJIB bayar=transfer.`;
          }

          ctx += `\n\nKALKULASI REPEAT ORDER (ongkir tetap per pengiriman):
Ekspedisi sebelumnya: ${ekspedisiLama}${tabelQty ? `\n${tabelQty}` : '\n(tidak ada diskon repeat order)'}

WAJIB: Pakai angka dari tabel di atas sesuai qty. JANGAN hitung ulang sendiri.
Alamat sebelumnya: ${latestOrder.alamat || customer?.alamat || '-'}
Konfirmasi alamat ini langsung, JANGAN tanya dari nol.
Kalau customer minta ganti ekspedisi → output [CEK_ONGKIR:ekspedisi=NAMA] di akhir balasan.`;
        }
      } else {
        if (customer?.produk) ctx += `\n- Produk dibeli: ${customer.produk}`;
        if (customer?.tgl_delivered) ctx += `\n- Tgl delivered: ${fmtTgl(customer.tgl_delivered)}`;
      }

      if (customer?.catatan) ctx += `\n- Catatan: ${customer.catatan}`;
      if (convState.repeat_order) {
        const roQty = convState.repeat_qty || '';
        const roAt  = convState.repeat_at ? new Date(convState.repeat_at).toLocaleDateString('id-ID', { day:'numeric', month:'long', year:'numeric', hour:'2-digit', minute:'2-digit' }) : '';
        ctx += `\n\n🔁 PELANGGAN INI SUDAH REPEAT ORDER (beli lagi)${roQty ? ` — ${roQty} pcs` : ''}${roAt ? ` pada ${roAt}` : ''}.`;
        ctx += `\nINSTRUKSI WAJIB PELANGGAN REPEAT:`;
        ctx += `\n- Dia BARU SAJA order lagi. Pesanannya sedang diproses.`;
        ctx += `\n- JANGAN tawarkan produk lagi, JANGAN tanya stok, JANGAN tanya mau beli berapa.`;
        ctx += `\n- JANGAN ulangi alur repeat order — pesanan sudah tercatat.`;
        ctx += `\n- Perlakukan sebagai PELANGGAN SETIA: ucapkan terima kasih, tanya kabar, bantu kalau ada pertanyaan tentang pesanannya.`;
        ctx += `\n- Kalau customer tanya status pesanan repeat → bilang pesanan sedang diproses oleh tim.`;
        ctx += `\n- Kalau customer mau order LAGI (tambah lagi) → baru ikuti alur REPEAT ORDER.`;
      }
      systemPrompt += ctx;
    }

    // ── Inject FU context kalau conversation ini dari follow-up otomatis ──
    if (conversation.sumber === 'fu' || convState.fu_rule_nama) {
      const fuNama  = convState.fu_rule_nama || 'follow-up otomatis';
      const fuTipe  = convState.fu_tipe || 'setelah_deliv';
      const fuHari  = convState.fu_hari != null ? convState.fu_hari : null;

      const tipeLabel = fuTipe === 'sebelum_deliv'
        ? `sebelum paket diterima${fuHari != null ? ` (H+${fuHari} dari order)` : ''}`
        : fuTipe === 'reorder'
        ? `reminder reorder (estimasi produk mau habis)`
        : `setelah paket diterima${fuHari != null ? ` (D+${fuHari})` : ''}`;

      const fuFokus = fuTipe === 'sebelum_deliv'
        ? `Fokus: update status pengiriman, pastikan customer tahu paket sedang dalam perjalanan, bantu kalau ada kendala.`
        : fuTipe === 'reorder'
        ? `Fokus: tanya bagaimana pengalaman pakai produk, apakah stok mau habis, arahkan ke repeat order secara natural.`
        : fuHari != null && fuHari <= 3
        ? `Fokus: sambut customer yang baru terima paket, tanya apakah produk sudah dicoba, pastikan tidak ada masalah unboxing.`
        : fuHari != null && fuHari <= 7
        ? `Fokus: tanya perkembangan setelah pakai beberapa hari, minta feedback/testimoni kalau customer puas, bantu kalau ada kendala.`
        : `Fokus: gali pengalaman panjang pemakaian, dorong testimoni & review, tawarkan repeat order kalau puas.`;

      systemPrompt += `\n\nKONTEKS FOLLOW-UP AKTIF
Customer ini sedang merespons pesan follow-up otomatis yang kami kirim: "${fuNama}" — ${tipeLabel}.
${fuFokus}
Lanjutkan percakapan dari konteks FU ini. JANGAN mulai topik baru dari nol. JANGAN tanya ulang hal yang sudah ada di history chat.`;
    }

    if (conversation.ringkasan) {
      systemPrompt += `\n\nKONTEKS PERCAKAPAN SEBELUMNYA (ringkasan otomatis)\n${conversation.ringkasan}\n\nLanjutkan percakapan dari konteks ini. Jangan ulangi salam dari awal.`;
    }

    // ── Inject closing insights (pola objeksi + sinyal closing yang dipelajari) ──
    {
      const closingCtx = await loadClosingInsights(userId).catch(() => null);
      if (closingCtx) systemPrompt += closingCtx;
    }

    // ── Ambil pesan terakhir ──────────────────────────────────
    const historyLimit = conversation.ringkasan ? 10 : 20;
    const history = await getContextMessages(conversation.id, null, historyLimit);

    // ── Inject hasil analisa gambar ke history ────────────────
    if (imageAnalysis || buktiQC) {
      let notif;
      if (buktiQC) {
        notif = `[SISTEM] Customer kirim bukti transfer untuk repeat order${buktiQC.nominal ? ` (nominal terbaca Rp ${buktiQC.nominal.toLocaleString('id-ID')})` : ''}. Bukti sudah dicatat dan sedang dicek tim. Ucapkan terima kasih, bilang bukti sedang dicek dan pesanan diproses setelah pembayaran dikonfirmasi. JANGAN bilang pembayaran sudah diterima/lunas.`;
      } else if (imageAnalysis.tipe === 'ktp') {
        const ktp = imageAnalysis.ktp || {};
        notif = `[SISTEM] Customer kirim foto KTP.\nNama: ${ktp.nama || '?'} | Kota: ${ktp.kota || '?'}\nSampaikan bahwa data sudah tercatat dan lanjutkan percakapan dengan natural.`;
        if (ktp.nama && ktp.nama !== customer.nama) {
          await sbPatch('customers', `?id=eq.${customer.id}`, { nama: ktp.nama });
        }
      } else {
        notif = `[SISTEM] Customer kirim gambar. ${imageAnalysis.keterangan ? `Keterangan: ${imageAnalysis.keterangan}.` : ''} Tanggapi dengan natural.`;
      }
      history.push({ role: 'user', content: notif });
    }

    // Safety: pastikan history tidak berakhir dengan assistant sebelum call Claude
    if (!history.length || history[history.length - 1].role === 'assistant') {
      history.push({ role: 'user', content: message || '[pesan customer]' });
    }

    const rawReply = await callClaude(systemPrompt, history, chatModel, aiKey, aiBase, aiFallback);
    if (!rawReply) return res.status(200).json({ ok: true, skipped: 'no_reply' });

    // ── Komplain: catat masalah paket (rusak/kurang/salah kirim/telat) untuk tim ──
    // Tidak ada yang dioper ke orang dan follow-up tetap jalan.
    try {
      const km = parseKomplainMarkers(rawReply);
      const upd = stateUpdateFromMarkers(km, convState);
      if (Object.keys(upd).length) {
        await updateConvState(conversation.id, upd);
        Object.assign(convState, upd);
        console.log(`[komplain] kasus dicatat conv=${conversation.id}: ${km.kasus.map(k => k.tipe).join(',')}`);
      }
    } catch (e) {
      console.error('[komplain] gagal simpan kasus:', e.message);
    }

    // ── Handle [REPEAT_ORDER_CONFIRMED:qty=N,bayar=X,total=Y] ─────────────────
    // Balasan pengganti kalau konfirmasi ditolak sistem (mis. minta COD padahal COD tidak tersedia)
    let replyOverride = null;
    const repeatMatch = rawReply.match(/\[REPEAT_ORDER_CONFIRMED:qty=(\d+)(?:,bayar=(transfer|cod))?(?:,total=(\d+))?\]/i);
    if (repeatMatch) {
      const qty   = parseInt(repeatMatch[1]) || 1;
      const bayar = (repeatMatch[2] || '').toLowerCase() || null;
      const totalAI = repeatMatch[3] ? parseInt(repeatMatch[3]) : null;
      // Total dihitung SISTEM (rumus sama dengan tabel kalkulasi), bukan angka tulisan AI
      let total = totalAI;
      let hitung = null;
      if (latestOrder) {
        const ongkirAsliRO = convState.repeat_ongkir_asli != null ? convState.repeat_ongkir_asli : (latestOrder.ongkir || 0);
        hitung = hitungRepeat(product, latestOrder, qty, ongkirAsliRO);
        const totalSistem = bayar === 'cod' ? hitung.totalCOD : bayar === 'transfer' ? hitung.totalTF : null;
        if (totalSistem != null) {
          if (totalAI != null && totalAI !== totalSistem) {
            console.warn(`[REPEAT_ORDER] Total AI ${totalAI} beda dengan hitungan sistem ${totalSistem} (${customer.nama}, qty ${qty}, ${bayar}) → pakai sistem`);
          }
          total = totalSistem;
        }
      } else {
        console.warn(`[REPEAT_ORDER] Tidak ada order terakhir untuk ${customer.nama} → total tidak bisa dihitung sistem, pakai angka AI`);
      }
      const codDitolak = bayar === 'cod' && codRepeat && codRepeat.ok === false;
      if (codDitolak) {
        const fmtTot = v => `Rp ${Math.round(v || 0).toLocaleString('id-ID')}`;
        replyOverride = `Mohon maaf kak, untuk pengiriman ke alamat kakak belum bisa pakai COD 🙏` +
          (hitung ? ` Bisa pakai transfer ya kak, totalnya ${fmtTot(hitung.totalTF)}.` : ' Bisa pakai transfer ya kak.') +
          ` Mau lanjut pakai transfer kak? 😊`;
        console.log(`[REPEAT_ORDER] COD ditolak untuk ${customer.nama} (${codRepeat.alasan}) → tidak disimpan, minta transfer`);
      }
      if (!codDitolak) try {
        // Dedup: cek apakah sudah ada repeat_order pending untuk customer+produk ini dalam 24 jam
        const existRepeat = await sbGet('repeat_orders',
          `?customer_id=eq.${customer.id}&product_id=eq.${product?.id || ''}&status=eq.pending&order=created_at.desc&limit=1`
        ).catch(() => []);
        if (existRepeat.length) {
          const lastCreated = new Date(existRepeat[0].created_at).getTime();
          const hoursSince = (Date.now() - lastCreated) / (1000 * 60 * 60);
          if (hoursSince < 24) {
            console.log(`[REPEAT_ORDER] Dedup: sudah ada pending repeat_order untuk ${customer.nama} (${hoursSince.toFixed(1)}h lalu), skip`);
            // Tetap lanjut ke kirim rekap dll, tapi skip insert
          }
        }

        // Ambil data order terakhir untuk alamat + ekspedisi
        const lastOrder = latestOrder || {};
        const alamatDB    = lastOrder.alamat || '';
        // Kalau customer ganti kurir di percakapan ini → pakai kurir pilihannya
        const ekspedisiDB = convState.repeat_ekspedisi || lastOrder.ekspedisi || '';

        // Alamat: pakai dari customer object (structured) atau dari orders (string)
        const alamatObj = customer.alamat || {};
        const alamatStr = alamatObj.jalan
          ? [alamatObj.jalan, alamatObj.kelurahan, alamatObj.kecamatan, alamatObj.kabupaten, alamatObj.provinsi].filter(Boolean).join(', ')
          : alamatDB;

        // Dedup: skip semua (insert + rekap + notif) kalau sudah ada pending dalam 24 jam
        const skipDup = existRepeat.length && ((Date.now() - new Date(existRepeat[0].created_at).getTime()) / 3600000) < 24;
        if (skipDup) {
          console.log(`[REPEAT_ORDER] Skip semua (insert+rekap+notif): duplikat dalam 24 jam untuk ${customer.nama}`);
        } else {
          const insertedRO = await sbPost('repeat_orders', {
            user_id:         userId,
            customer_id:     customer.id,
            conversation_id: conversation.id,
            product_id:      product?.id || null,
            qty,
            bayar:           bayar || null,
            total_harga:     total || null,
            alamat:          customer.alamat || null,
            status:          'pending',
            customer_nama:   customer.nama  || '',
            customer_phone:  wa_number,
            product_nama:    product?.nama  || '',
            ekspedisi:       ekspedisiDB || null,
          });
          await updateConvState(conversation.id, {
            repeat_order: true,
            repeat_qty:   qty,
            repeat_at:    new Date().toISOString(),
            // Kurir pilihan sudah dipakai untuk order ini → reset untuk siklus berikutnya
            repeat_ekspedisi:   null,
            repeat_ongkir_asli: null,
          });
          console.log(`[REPEAT_ORDER] Saved: ${customer.nama} × ${qty}`);
          // Transfer → masuk antrian QC Transfer (menunggu foto bukti dari customer).
          // Di-update terpisah supaya insert order tetap jalan walau SQL QC belum dijalankan.
          if (bayar === 'transfer') await tandaiMenungguBukti(insertedRO?.[0]?.id, userId);

          // ── Kirim rekap pesanan ke customer ──
          const bayarLabel = bayar === 'cod' ? `COD via ${ekspedisiDB || '-'}` : bayar === 'transfer' ? 'Transfer' : '-';
          const totalStr   = total ? `Rp ${total.toLocaleString('id-ID')}` : '-';
          const rekap = `*Nama:* ${customer.nama || wa_number}\n*No HP:* ${wa_number}\n*Alamat Lengkap:* ${alamatStr || '-'}\n\n*Produk:* ${product?.nama || '-'}\n*Jumlah Pesanan:* ${qty} pcs\n*Pembayaran:* ${bayarLabel}\n*Total Pembayaran:* ${totalStr}\n\nTerima kasih kak sudah berbelanja lagi 😊🙏\n` +
            (bayar === 'transfer'
              ? (userRekening ? `\nSilakan transfer ke:\n${userRekening}\n` : '') +
                `\nSetelah transfer, kirim foto bukti transfernya di sini ya kak. Pesanan kami proses setelah pembayaran dicek 🙏`
              : `Pesanan akan segera kami proses ya kak!`);

          const rekapTerkirim = await sendWA(waSession, reply_jid || wa_number, rekap, true).then(() => true).catch(e => {
            console.error('[REPEAT_ORDER] Gagal kirim rekap:', e.message); return false;
          });

          // Log rekap ke conv_messages
          if (rekapTerkirim) await sbPost('conv_messages', {
            conversation_id: conversation.id,
            isi: rekap,
            role: 'ai',
          }).catch(() => {});

          // Recap ke grup WA — format sama dengan recap closing Botwa.
          // COD = closing saat konfirmasi → recap sekarang.
          // Transfer = baru closing setelah bukti TF di-ACC → recap dikirim dari halaman QC Transfer.
          const rincianRO = buatRincian({
            hitung, total, bayar, ekspedisi: ekspedisiDB,
            customerAlamat: customer.alamat, lastOrder, keluhan: convState.keluhan,
          });
          const roId = insertedRO?.[0]?.id;
          if (roId) {
            // Kolom rincian (sql/2026-12-29-ro-rincian.sql) — gagal diam-diam kalau belum ada
            await sbPatch('repeat_orders', `?id=eq.${roId}&user_id=eq.${userId}`, { rincian: rincianRO })
              .catch(e => console.error('[REPEAT_ORDER] Gagal simpan rincian:', e.message));
          }
          if (userGroupJid && bayar !== 'transfer') {
            try {
              const recap = await susunRecap({
                userId, product, rincian: rincianRO, customerNama: customer.nama,
                ro: { qty, bayar, total_harga: total, ekspedisi: ekspedisiDB, customer_phone: wa_number, customer_nama: customer.nama, product_id: product?.id, product_nama: product?.nama },
              });
              await sendWA(waSession, userGroupJid, recap, true).catch(() => {});
            } catch (e) {
              console.error('[REPEAT_ORDER] Gagal kirim recap grup:', e.message);
            }
          }
        }
      } catch(e) {
        console.error('[REPEAT_ORDER] Error:', e.message);
      }
    }

    // ── Handle [CEK_ONGKIR:ekspedisi=XXX] — customer minta ganti kurir ──
    const cekOngkirMatch = rawReply.match(/\[CEK_ONGKIR:ekspedisi=([^\]]+)\]/i);
    if (cekOngkirMatch) {
      const ekspedisiDiminta = cekOngkirMatch[1].trim();
      console.log(`[CEK_ONGKIR] Customer minta ganti ke: ${ekspedisiDiminta}`);
      try {
        const wilayahCustomer = customer.alamat
          ? [customer.alamat.kelurahan, customer.alamat.kecamatan, customer.alamat.kabupaten, customer.alamat.provinsi].filter(Boolean).join(', ')
          : null;
        if (wilayahCustomer) {
          const hasilOngkir = await hitungOngkir(wilayahCustomer, product, 1, null);
          if (hasilOngkir?.allRates?.length) {
            const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
            const match = hasilOngkir.allRates.find(r => norm(r.nama).includes(norm(ekspedisiDiminta)) || norm(ekspedisiDiminta).includes(norm(r.nama)));
            const fmtRp = v => `Rp ${Math.round(v||0).toLocaleString('id-ID')}`;
            const repeatRules = Array.isArray(product?.diskon_repeat_rules) ? product.diskon_repeat_rules : [];
            function getRuleForQtyCek(q) {
              const sorted = [...repeatRules].sort((a,b) => a.qty - b.qty);
              let m = null; for (const r of sorted) { if (r.qty <= q) m = r; } return m;
            }
            function applyDiskonCek(nilai, tipe, base) {
              if (!nilai || nilai <= 0) return 0;
              return tipe === 'rupiah' ? Math.min(nilai, base) : Math.round(base * nilai / 100);
            }

            let pesanGantiKurir;
            if (match) {
              const ongkirBaru  = match.ongkir;
              const hargaSatuan = resolveHargaBundling(product, 1) || product?.harga || 0;
              const rule        = getRuleForQtyCek(1);
              const dProdukRp   = applyDiskonCek(rule?.produk_nilai, rule?.produk_tipe, hargaSatuan);
              const dOngkirRp   = applyDiskonCek(rule?.ongkir_nilai, rule?.ongkir_tipe, ongkirBaru);
              const hargaDiskon = hargaSatuan - dProdukRp;
              const ongkirDiskon= ongkirBaru - dOngkirRp;
              const totalTF     = hargaDiskon + ongkirDiskon;
              const feeCOD      = Math.ceil(totalTF * 0.05);
              const totalCOD    = totalTF + feeCOD;
              // COD hanya kalau kurir ini melayani COD ke wilayah customer & customer tidak pernah retur
              const codKurirOk  = match.cod_supported !== false && !(codRepeat && codRepeat.alasan === 'pernah_retur');
              // Simpan kurir pilihan → dipakai tabel kalkulasi & konfirmasi berikutnya
              await updateConvState(conversation.id, {
                repeat_ekspedisi:   match.nama,
                repeat_ongkir_asli: ongkirBaru,
                cod_check: { ok: codKurirOk, alasan: codKurirOk ? 'kurir_cod' : (codRepeat?.alasan === 'pernah_retur' ? 'pernah_retur' : 'wilayah_tanpa_cod'), eksp: match.nama, at: new Date().toISOString() },
              }).catch(() => {});
              const produkLine  = dProdukRp > 0 ? `~${fmtRp(hargaSatuan)}~ ${fmtRp(hargaDiskon)}` : fmtRp(hargaSatuan);
              const ongkirLine  = dOngkirRp > 0 ? `~${fmtRp(ongkirBaru)}~ ${fmtRp(ongkirDiskon)}` : fmtRp(ongkirDiskon);
              pesanGantiKurir = `Cek ongkir via ${match.nama} ya kak 😊\n\n🛍️ Produk: ${produkLine}\n🚚 Ongkir ${match.nama}: ${ongkirLine}\n💳 Total Transfer: ${fmtRp(totalTF)}${codKurirOk ? `\n📦 Total COD: ${fmtRp(totalCOD)}` : `\n(Kurir ini belum bisa COD ke alamat kakak, pembayaran via transfer ya kak)`}\n\nMau lanjut pakai ${match.nama} kak? 😊`;
            } else {
              // Tampilkan semua kurir tersedia
              const listKurir = hasilOngkir.allRates.slice(0, 5).map(r => `- ${r.nama}: ${fmtRp(r.ongkir)}`).join('\n');
              pesanGantiKurir = `Kurir "${ekspedisiDiminta}" tidak tersedia ke alamat kak. Ini pilihan yang ada:\n\n${listKurir}\n\nMau pakai yang mana kak? 😊`;
            }
            await new Promise(r => setTimeout(r, 800));
            const kirimOngkir = await sendWA(waSession, reply_jid, pesanGantiKurir).catch(e => {
              console.error('[CEK_ONGKIR] Gagal kirim:', e.message); return null;
            });
            if (kirimOngkir) await saveMessage(conversation.id, 'ai', pesanGantiKurir, kirimOngkir.wamid);
          }
        }
      } catch(e) {
        console.error('[CEK_ONGKIR] Error:', e.message);
      }
    }

    // Bersihkan marker dari reply
    const reply = stripKomplainMarkers(replyOverride || rawReply)
      .replace(/\[REPEAT_ORDER_CONFIRMED:[^\]]*\]/gi, '')
      .replace(/\[CEK_ONGKIR:[^\]]*\]/gi, '')
      .replace(/\[SISTEM[^\]]*\]/g, '')
      .trim();

    if (!reply) return res.status(200).json({ ok: true, skipped: 'empty_reply' });

    console.log(`Reply untuk ${wa_number}: ${reply.slice(0, 80)}`);

    // ── Simpan & kirim balasan ────────────────────────────────
    // Cek testimoni DULU supaya tidak overlap dengan tanyaFoto
    // Tanpa \b di akhir supaya match "testimoninya", "testinya", dll
    const tanyaTestimoni = /(testimoni|testi(?=nya|nya\b|\b)|bukti|review|hasil pakai|ada hasilnya|foto hasil|foto bukti|sebelum sesudah|before after|ada reviewnya|yang udah pakai|yang sudah pakai)/i.test(message);
    // tanyaFoto hanya trigger kalau BUKAN pertanyaan testimoni/bukti/review
    const tanyaFoto = !tanyaTestimoni && /\b(foto produk|gambar produk|foto(nya)?|gambar(nya)?|pic|photo|tampilan|bentuk|wujud|lihat produk|kirim dong|kirimnya|mana fotonya|mana gambarnya|belum terkirim|belum muncul|kirim ulang|kirim lagi)\b/i.test(message);
    const adaGambarProduk = product?.gambar_url;
    const sudahKirimFoto  = convState.foto_terkirim;

    if (tanyaFoto) console.log(`[FOTO] adaGambar=${!!adaGambarProduk} url=${adaGambarProduk||'null'}`);

    // Kirim teks reply dulu — capture wamid untuk fitur edit/hapus
    let wamid_reply = null;
    try {
      ({ wamid: wamid_reply } = await sendWA(waSession, reply_jid, reply) || {});
    } catch (e) {
      // Jangan dicatat sebagai pesan terkirim: inbox tetap menunjukkan pesan customer belum dibalas
      console.error(`[send] Gagal kirim balasan ke ${wa_number}:`, e.message);
      await sbPatch('conversations', `?id=eq.${conversation.id}`, { last_msg_at: new Date().toISOString() }).catch(() => {});
      return res.status(200).json({ ok: false, error: 'send_failed' });
    }
    await saveMessage(conversation.id, 'ai', reply, wamid_reply);

    // Update last_msg_at agar inbox refresh & sort benar
    await sbPatch('conversations', `?id=eq.${conversation.id}`, {
      last_msg_at: new Date().toISOString(),
      status: conversation.status === 'selesai' ? 'baru' : conversation.status,
    }).catch(() => {});

    // Kalau customer tanya foto dan ada gambar produk → selalu kirim (tidak peduli sudah pernah)
    if (tanyaFoto && adaGambarProduk) {
      await new Promise(r => setTimeout(r, 800));
      try {
        const manfaat = (() => {
          // Prioritas 1: keluhan_cocok array
          if (Array.isArray(product.keluhan_cocok) && product.keluhan_cocok.length)
            return product.keluhan_cocok.slice(0, 3).join(' • ');
          // Prioritas 2: cari baris manfaat/kegunaan di product_knowledge
          if (product.product_knowledge) {
            const lines = product.product_knowledge.split('\n').map(l => l.trim()).filter(Boolean);
            // Cari section manfaat/kegunaan/khasiat
            let inManfaat = false;
            const bullets = [];
            for (const line of lines) {
              if (/manfaat|kegunaan|khasiat|fungsi|benefit/i.test(line)) { inManfaat = true; continue; }
              if (inManfaat && /^[-•✅*\d]/.test(line)) {
                bullets.push(line.replace(/^[-•✅*\d.)\s]+/, '').slice(0, 50));
                if (bullets.length >= 3) break;
              }
              if (inManfaat && line.length < 3) break; // baris kosong = section selesai
            }
            if (bullets.length) return bullets.join(' • ');
            // Fallback: ambil semua baris yang ada bullet
            const allBullets = lines
              .filter(l => /^[-•✅*]/.test(l))
              .map(l => l.replace(/^[-•✅*\s]+/, '').slice(0, 50))
              .slice(0, 3);
            if (allBullets.length) return allBullets.join(' • ');
          }
          return '';
        })();
        const caption = manfaat ? `${product.nama} bermanfaat untuk mengatasi:\n\n✅ ${manfaat}` : product.nama;
        console.log(`[FOTO] caption="${caption}"`);
        await sendWA(waSession, reply_jid, null, false, product.gambar_url, caption);
        await updateConvState(conversation.id, { foto_terkirim: true });
        console.log(`[FOTO] Gambar terkirim: ${product.gambar_url}`);
      } catch(e) {
        console.error(`[FOTO] Gagal kirim gambar:`, e.message);
      }
    }

    // ── Auto-kirim foto testimoni kalau customer minta bukti/review ────
    const testiList = Array.isArray(product?.testimoni_urls) ? product.testimoni_urls.filter(Boolean) : [];

    if (tanyaTestimoni) {
      if (testiList.length > 0) {
        await new Promise(r => setTimeout(r, 800));
        try {
          for (let i = 0; i < testiList.length; i++) {
            if (i > 0) await new Promise(r => setTimeout(r, 500));
            const caption = i === 0 ? `Ini testimoni dari customer kami kak 😊` : null;
            await sendWA(waSession, reply_jid, null, false, testiList[i], caption);
          }
          await updateConvState(conversation.id, { testimoni_terkirim: true });
          console.log(`[TESTI] ${testiList.length} foto testimoni terkirim`);
        } catch(e) {
          console.error(`[TESTI] Gagal kirim testimoni:`, e.message);
        }
      } else {
        console.log('[TESTI] Tidak ada foto testimoni di produk ini — skip kirim');
      }
    }

    // ── Update ringkasan berjalan (setiap 5 pesan) ──
    try {
      const allMsgs = await sbGet('conv_messages', `?conversation_id=eq.${conversation.id}&select=id`);
      if (allMsgs.length % 4 === 0) await updateRingkasan(conversation.id, aiKey, aiBase, aiFallback);
    } catch(e) {
      console.error('Ringkasan error:', e.message);
    }

    // ── Auto-analisis closing (background, max 1x per 24 jam per produk) ──
    try {
      const lastAnalyzed = product?.closing_insights_cache?.analyzed_at;
      const jamSejak = lastAnalyzed ? (Date.now() - new Date(lastAnalyzed).getTime()) / 3600000 : 999;
      if (jamSejak >= 24 && product?.id && userId) {
        // Pakai domain produksi (URL deployment diproteksi login Vercel) + CRON_SECRET
        const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
        const baseUrl = host ? `https://${host}` : 'http://localhost:3000';
        await fetchWithTimeout(`${baseUrl}/api/ai-suggest`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-cron-secret': process.env.CRON_SECRET || '' },
          body: JSON.stringify({ action: 'analyze-closing', userId, productId: product.id }),
        }, 8000).catch(() => {});
        console.log(`[CLOSING-AI] Auto-analisis dipicu untuk produk ${product.id}`);
      }
    } catch(e) { /* silent */ }

    res.status(200).json({ ok: true });

  } catch (err) {
    console.error('Webhook error:', err.message, err.stack);
    if (!res.headersSent) res.status(200).json({ ok: true, error: err.message });
  }
};

module.exports.config = {
  api: { bodyParser: { sizeLimit: '10mb' } },
};
