/**
 * AI helpers — callClaude, resolveAI, extractLokasiHaiku, aiMatchKelurahan, updateRingkasan
 * 3-tier fallback: MWAPI → Sonnet MWAPI → Anthropic direct
 */

const { sbGet, sbPatch } = require('./helpers');

const ANTHROPIC_BASE = 'https://api.anthropic.com';
const MWAPI_BASE     = 'https://api.mwapi.dev';
const FABLEAI_BASE   = 'https://api.fableaiapi.com';
const PROVIDER_BASE  = { mwapi: MWAPI_BASE, fableai: FABLEAI_BASE };

/* ── RESOLVE AI ENDPOINT — product-level → user-level fallback ── */
function resolveAI(product, userAnthropicKey) {
  // 1. Product punya ai_api_key → pakai sesuai provider
  if (product?.ai_api_key) {
    const base = PROVIDER_BASE[product.ai_provider] || ANTHROPIC_BASE;
    // Kalau pakai 3rd party (MWAPI/FableAI) DAN user punya anthropic_key → set fallback ke Anthropic direct
    const fallback = (base !== ANTHROPIC_BASE && userAnthropicKey)
      ? { key: userAnthropicKey, base: ANTHROPIC_BASE }
      : null;
    return { key: product.ai_api_key, base, fallback };
  }
  // 2. Fallback ke user anthropic_key dari Settings
  if (userAnthropicKey) {
    return { key: userAnthropicKey, base: ANTHROPIC_BASE, fallback: null };
  }
  return { key: null, base: ANTHROPIC_BASE, fallback: null };
}

/* ── PANGGIL AI + CADANGAN (dipakai SEMUA panggilan AI) ─────────────────────
 * Urutan:
 *   1. Primary (MWAPI/FableAI/Anthropic produk), model sesuai pemanggil (biasanya Haiku).
 *   2. Cadangan Sonnet MWAPI: HANYA kalau primary = MWAPI + model Haiku, dan primary
 *      gagal dengan balasan HTTP (429 limit, 5xx, 529). Timeout/putus jaringan
 *      TIDAK ke Sonnet (MWAPI-nya sendiri yang lambat, Sonnet pasti ikut lambat).
 *      Matikan tanpa ubah kode: env MWAPI_SONNET_MODEL=off.
 *   3. Anthropic direct (key Settings user), kalau user punya.
 *
 * "Istirahat": model yang kena limit/timeout/server error dilewati 60 detik di
 * instance ini (per key + model) → panggilan berikutnya langsung ke tingkat
 * berikutnya tanpa nunggu gagal lagi. 400/413/422 (request-nya sendiri
 * bermasalah) tidak bikin istirahat.
 */
const PRIMARY_ISTIRAHAT_MS = 60 * 1000;
const _istirahatSampai = new Map(); // `${base}|${key}|${model}` → { sampai, http }

const MWAPI_SONNET_MODEL = (process.env.MWAPI_SONNET_MODEL || 'claude-sonnet-5').trim();
const SONNET_MIN_MS = 5000;

function kunciIstirahat(base, key, model) {
  return `${base}|${key}|${model || '-'}`;
}

function cekIstirahat(kunci) {
  const t = _istirahatSampai.get(kunci);
  if (!t) return null;
  if (Date.now() >= t.sampai) { _istirahatSampai.delete(kunci); return null; }
  return t;
}

function setIstirahat(kunci, r) {
  if (!r.ok && r.istirahat) {
    _istirahatSampai.set(kunci, { sampai: Date.now() + PRIMARY_ISTIRAHAT_MS, http: r.status > 0 });
  }
}

function bersihBase(base) {
  return String(base || '').replace(/\/+$/, '');
}

function bodySonnetMwapi(base, body) {
  if (!MWAPI_SONNET_MODEL || /^(off|0|false|none)$/i.test(MWAPI_SONNET_MODEL)) return null;
  if (bersihBase(base) !== MWAPI_BASE) return null;
  let obj = body;
  if (typeof body === 'string') { try { obj = JSON.parse(body); } catch { return null; } }
  if (!obj || typeof obj !== 'object' || !/haiku/i.test(String(obj.model || ''))) return null;
  return { ...obj, model: MWAPI_SONNET_MODEL };
}

function namaModel(body) {
  if (body && typeof body === 'object') return body.model;
  try { return JSON.parse(body).model; } catch { return undefined; }
}

async function kirimSekali(base, key, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.error) {
      const pesan = data?.error?.message || data?.error?.type || 'tanpa pesan';
      return {
        ok: false, status: res.status,
        alasan: `error HTTP ${res.status}: ${pesan}`,
        istirahat: ![400, 413, 422].includes(res.status),
      };
    }
    return { ok: true, status: res.status, data };
  } catch (e) {
    const timeout = e.name === 'AbortError' || /abort/i.test(e.message || '');
    return { ok: false, status: 0, alasan: `exception: ${timeout ? `timeout ${timeoutMs}ms` : e.message}`, istirahat: true };
  } finally {
    clearTimeout(timer);
  }
}

function teksPertama(data) {
  return data?.content?.find?.(b => b.type === 'text')?.text || '';
}

function alasanTidakTerpakai(data) {
  const raw = (data?.content || []).filter(b => b.type === 'text').map(b => b.text || '').join(' ');
  return `jawaban kosong/tidak terpakai (stop_reason=${data?.stop_reason || '-'}, ${raw.length} char): ${raw.slice(0, 150).replace(/\s+/g, ' ')}`;
}

async function panggilAI({ key, base, fallback = null, body, timeoutMs = 10000, fallbackTimeoutMs, label = 'ai', cek }) {
  const bisaDipakai = cek || (data => !!teksPertama(data).trim());
  const adaCadangan = !!(fallback?.key && fallback.key !== key);
  const tFallback = fallbackTimeoutMs || timeoutMs;
  const basePrimary = base || ANTHROPIC_BASE;
  const sonnetBody = key ? bodySonnetMwapi(basePrimary, body) : null;
  const adaJalanLain = adaCadangan || !!sonnetBody;

  const mulai = Date.now();
  const anggaran = timeoutMs + tFallback;
  const sisa = () => anggaran - (Date.now() - mulai);

  let keSonnet = false;
  if (key) {
    const kPrimary = kunciIstirahat(basePrimary, key, namaModel(body));
    const ist = cekIstirahat(kPrimary);
    if (ist && (adaCadangan || (sonnetBody && ist.http))) {
      console.log(`[${label}] Primary lagi istirahat (baru gagal) → langsung cadangan`);
      keSonnet = !!(sonnetBody && ist.http);
    } else {
      const r = await kirimSekali(basePrimary, key, body, timeoutMs);
      if (r.ok && bisaDipakai(r.data)) return { data: r.data, sumber: 'primary' };
      const alasan = r.ok ? alasanTidakTerpakai(r.data) : r.alasan;
      if (!adaJalanLain) {
        console.error(`[${label}] Primary ${alasan} (tidak ada cadangan)`);
        return null;
      }
      console.log(`[${label}] Primary ${alasan}`);
      setIstirahat(kPrimary, r);
      keSonnet = !!(sonnetBody && !r.ok && r.istirahat && r.status > 0);
    }
  }

  // ── Tingkat 2: Sonnet di MWAPI (key sama) ──
  if (keSonnet) {
    const kSonnet = kunciIstirahat(basePrimary, key, sonnetBody.model);
    const tSonnet = Math.min(timeoutMs, sisa() - (adaCadangan ? tFallback : 0));
    if (adaCadangan && cekIstirahat(kSonnet)) {
      console.log(`[${label}] Sonnet MWAPI juga lagi istirahat → lewati`);
    } else if (tSonnet < SONNET_MIN_MS) {
      console.log(`[${label}] Sisa waktu ${tSonnet}ms, Sonnet MWAPI dilewati`);
    } else {
      console.log(`[${label}] 🔁 Cadangan Sonnet MWAPI (${sonnetBody.model}, timeout ${tSonnet}ms)...`);
      const t0 = Date.now();
      const s = await kirimSekali(basePrimary, key, sonnetBody, tSonnet);
      if (s.ok && bisaDipakai(s.data)) {
        console.log(`[${label}] ✅ Dijawab cadangan Sonnet MWAPI (${Date.now() - t0}ms)`);
        return { data: s.data, sumber: 'sonnet_mwapi' };
      }
      const alasanS = s.ok ? alasanTidakTerpakai(s.data) : s.alasan;
      setIstirahat(kSonnet, s);
      if (!adaCadangan) {
        console.error(`[${label}] Sonnet MWAPI juga gagal: ${alasanS} (tidak ada cadangan Anthropic)`);
        return null;
      }
      console.log(`[${label}] Sonnet MWAPI gagal: ${alasanS}`);
    }
  }

  // ── Tingkat 3: Anthropic direct ──
  if (!adaCadangan) {
    console.error(`[${label}] Tidak ada cadangan yang bisa dipakai`);
    return null;
  }
  const tFb = Math.max(Math.min(tFallback, sisa()), 3000);
  console.log(`[${label}] ⚡ Fallback ke Anthropic direct...`);
  const f = await kirimSekali(fallback.base || ANTHROPIC_BASE, fallback.key, body, tFb);
  if (f.ok && bisaDipakai(f.data)) {
    console.log(`[${label}] ✅ Fallback berhasil`);
    return { data: f.data, sumber: 'fallback' };
  }
  console.error(`[${label}] Fallback juga gagal: ${f.ok ? alasanTidakTerpakai(f.data) : f.alasan}`);
  return null;
}

/* ── STRIP THINKING LEAK — hapus reasoning yang bocor ke output ── */
function stripThinkingLeak(text) {
  if (!text) return text;

  const finalMatch = text.match(/\n\n\s*Final answer:\s*\n+([\s\S]+)$/i);
  if (finalMatch) {
    const final = finalMatch[1].trim();
    if (final.length >= 10) {
      console.log(`[stripThinking] Pakai "Final answer" (${text.length} → ${final.length} chars)`);
      return final;
    }
  }

  const thinkingPattern = /\n\n(?:Wait|Actually|Hmm|Let me|I need to|I should|I think|No,|Also,|Hold on|Okay so|The aturan|However,|But wait)[^\n]*(?:\n(?![\n])[^\n]*)*/gi;
  let cleaned = text.replace(thinkingPattern, '');
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  if (cleaned !== text) {
    console.log(`[stripThinking] Stripped ${text.length - cleaned.length} chars of leaked reasoning`);
  }
  return cleaned;
}

/* ── CALL CLAUDE ──────────────────────────────────────────── */
async function callClaude(systemPrompt, messages, model = 'claude-haiku-5-5', apiKey = null, baseUrl = null, fallback = null) {
  const key = apiKey;
  if (!key) throw new Error('API key AI belum diset (cek Settings atau Product)');

  const hasil = await panggilAI({
    key, base: baseUrl || ANTHROPIC_BASE, fallback,
    body: { model, max_tokens: 2048, system: systemPrompt, messages },
    timeoutMs: 25000, fallbackTimeoutMs: 25000, label: 'callClaude',
  });
  const text = teksPertama(hasil?.data);
  return text ? stripThinkingLeak(text) : '';
}

/* ── EXTRACT LOKASI PAKAI HAIKU ── */
async function extractLokasiHaiku(text, apiKey, baseUrl = null, fallback = null) {
  const key = apiKey;
  if (!key) return null;
  const base = baseUrl || ANTHROPIC_BASE;
  const prompt = `Dari teks berikut, ekstrak nama kelurahan/desa, kecamatan, dan kabupaten/kota di Indonesia jika ada.
Teks: "${text}"
Jawab dengan JSON saja tanpa penjelasan: {"kelurahan":"...","kecamatan":"...","kabupaten":"..."} atau null jika tidak ada nama wilayah Indonesia yang jelas.
Isi field yang ada saja, kosongkan yang tidak disebutkan. Jangan mengarang.`;
  try {
    const hasil = await panggilAI({
      key, base, fallback, label: 'extractLokasi', timeoutMs: 10000,
      body: { model: 'claude-haiku-5-5', max_tokens: 1024, messages: [{ role: 'user', content: prompt }] },
    });
    const raw = teksPertama(hasil?.data).trim();
    if (!raw || raw === 'null') return null;
    const parsed = JSON.parse(raw);
    if (!parsed.kecamatan && !parsed.kabupaten && !parsed.kelurahan) return null;
    return parsed;
  } catch { return null; }
}

/* ── BACA ALAMAT DETAIL PAKAI HAIKU 4.5 ── */
const HAIKU_ALAMAT_MODEL = 'claude-haiku-5-5';
async function bacaAlamatDetailHaiku(text, { wilayah = '' } = {}, apiKey, baseUrl = null, fallback = null) {
  if (!apiKey || !text) return null;
  const base = baseUrl || ANTHROPIC_BASE;
  const prompt = `Kamu membaca balasan customer WhatsApp toko online. Bot baru saja menanyakan alamat detail pengiriman (nama jalan, RT/RW, dusun, nomor rumah, atau patokan rumah).
${wilayah ? `Wilayah customer yang sudah diketahui: ${wilayah}.\n` : ''}Balasan customer: "${String(text).slice(0, 500)}"

Apakah balasan ini berisi alamat detail atau patokan rumah (contoh: "Jl. Melati no 5", "Dusun 1", "RT 2 RW 3", "50m di belakang gereja HKBP", "depan SD Negeri 3")?
- Jawaban setuju saja (ok, iya, siap), pertanyaan, atau cuma nama desa/kecamatan/kabupaten TANPA jalan/dusun/RT/patokan = BUKAN alamat detail.
- Kalau iya, salin bagian alamat detail/patokannya apa adanya dari teks customer (boleh rapikan spasi), tanpa nama desa/kecamatan/kabupaten/provinsi kalau bisa dipisah. Jangan mengarang.
Jawab JSON saja tanpa penjelasan: {"is_alamat":true,"detail":"..."} atau {"is_alamat":false,"detail":""}`;
  try {
    const hasil = await panggilAI({
      key: apiKey, base, fallback, label: 'bacaAlamat', timeoutMs: 10000,
      body: { model: HAIKU_ALAMAT_MODEL, max_tokens: 200, messages: [{ role: 'user', content: prompt }] },
    });
    if (!hasil) return null;
    const raw = teksPertama(hasil.data).trim();
    const jsonStr = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').match(/\{[\s\S]*\}/)?.[0];
    if (!jsonStr) return null;
    const parsed = JSON.parse(jsonStr);
    if (typeof parsed.is_alamat !== 'boolean') return null;
    const detail = String(parsed.detail || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    return { is_alamat: parsed.is_alamat && detail.length >= 3, detail };
  } catch (e) { console.error('[bacaAlamat] Error:', e.message); return null; }
}

/* ── AI MATCH KELURAHAN ── */
async function aiMatchKelurahan(customerMsg, candidates, kecamatan, kabupaten, apiKey, baseUrl = null, fallback = null) {
  if (!apiKey || !candidates?.length) return null;
  const base = baseUrl || ANTHROPIC_BASE;
  const prompt = `Customer sedang ditanya kelurahan di Kec. ${kecamatan}, ${kabupaten}.
Daftar kelurahan yang valid: ${candidates.join(', ')}

Customer menjawab: "${customerMsg}"

Kelurahan mana yang dimaksud customer? Pertimbangkan typo, singkatan, atau ejaan tidak baku.
Jawab HANYA dengan nama kelurahan persis dari daftar di atas, atau "null" jika benar-benar tidak bisa ditentukan.`;
  try {
    const hasil = await panggilAI({
      key: apiKey, base, fallback, label: 'aiMatchKel', timeoutMs: 10000,
      body: { model: 'claude-haiku-5-5', max_tokens: 1024, messages: [{ role: 'user', content: prompt }] },
    });
    const raw = teksPertama(hasil?.data).trim().replace(/^["']|["']$/g, '');
    if (!raw || raw === 'null') return null;
    const matched = candidates.find(c => c.toLowerCase() === raw.toLowerCase());
    if (matched) return matched;
    const partial = candidates.find(c => raw.toLowerCase().includes(c.toLowerCase()) || c.toLowerCase().includes(raw.toLowerCase()));
    if (partial) return partial;
    return null;
  } catch(e) { console.error('[aiMatchKel] Error:', e.message); return null; }
}

/* ── UPDATE RINGKASAN BERJALAN (non-blocking) ─────────────── */
const _ringkasanCooldown = new Map();
const RINGKASAN_COOLDOWN_MS = 3 * 60 * 1000;

async function updateRingkasan(conversationId, aiKey, aiBase, aiFallback) {
  try {
    const lastCall = _ringkasanCooldown.get(aiKey) || 0;
    if (Date.now() - lastCall < RINGKASAN_COOLDOWN_MS) {
      console.log(`[updateRingkasan] skip — cooldown ${Math.round((RINGKASAN_COOLDOWN_MS - (Date.now() - lastCall)) / 1000)}s lagi`);
      return;
    }
    _ringkasanCooldown.set(aiKey, Date.now());

    const msgs = await sbGet('conv_messages',
      `?conversation_id=eq.${conversationId}&order=created_at.desc&limit=50`
    );
    if (msgs.length < 6) return;

    const transcript = msgs.reverse().map(m =>
      `${m.role === 'customer' ? 'Customer' : 'AI'}: ${m.isi}`
    ).join('\n');

    const ringkasan = await callClaude(
      'Buat ringkasan singkat percakapan CS ini dalam 3-5 kalimat bahasa Indonesia. Fokus pada: keluhan customer, produk yang dibahas, tahap percakapan (konsultasi/tertarik/mau beli/sudah order), dan data yang sudah terkumpul (nama/HP/alamat). Singkat dan padat.',
      [{ role: 'user', content: transcript }],
      'claude-haiku-5-5',
      aiKey,
      aiBase,
      aiFallback
    );

    if (ringkasan) {
      await sbPatch('conversations', `?id=eq.${conversationId}`, { ringkasan });
    }
  } catch (e) {
    console.error('updateRingkasan error:', e.message);
  }
}

module.exports = {
  ANTHROPIC_BASE,
  MWAPI_BASE,
  FABLEAI_BASE,
  PROVIDER_BASE,
  resolveAI,
  panggilAI,
  teksPertama,
  callClaude,
  extractLokasiHaiku,
  aiMatchKelurahan,
  bacaAlamatDetailHaiku,
  updateRingkasan,
};
