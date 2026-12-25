/**
 * AI Suggest Reply — dipanggil dari dashboard untuk generate saran balasan
 */
const { getAuthUser, isCron } = require('./_lib/auth');
const ANTHROPIC_KEY     = process.env.ANTHROPIC_KEY;
const SUPABASE_URL      = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

const ANTHROPIC_BASE = 'https://api.anthropic.com';
const PROVIDER_BASE  = { mwapi: 'https://api.mwapi.dev', fableai: 'https://api.fableaiapi.com' };

function resolveAIBase(product) {
  return PROVIDER_BASE[product?.ai_provider] || ANTHROPIC_BASE;
}

/* ── FETCH WITH TIMEOUT ───────────────────────────────────── */
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timeoutId);
  }
}

const SB_HEADERS = { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}` };

async function sbGet(path) {
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${path}`, { headers: SB_HEADERS }, 5000);
  return res.json();
}

async function getUserAnthropicKey(userId) {
  if (!userId) return null;
  try {
    const data = await sbGet(`users?id=eq.${userId}&select=anthropic_key&limit=1`);
    return data[0]?.anthropic_key || null;
  } catch { return null; }
}

const MNG_PUBLIC_HEADERS = {
  'User-Agent': 'Mozilla/5.0',
  'Accept': 'application/json',
};

// Hitung ongkir dari wilayah string via Mengantar public API
async function hitungOngkirByWilayah(wilayah, product, userId, qty = 1) {
  try {
    const fmt = n => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;

    const [userRows, whitelist] = await Promise.all([
      sbGet(`users?id=eq.${userId}&select=mengantar_area_id&limit=1`),
      sbGet(`courier_whitelist?user_id=eq.${userId}&aktif=eq.true`),
    ]);
    const originId = userRows[0]?.mengantar_area_id || process.env.MENGANTAR_ORIGIN_ID;
    console.log(`[ai-suggest] hitungOngkir: wilayah="${wilayah}" originId=${originId || 'null'}`);
    if (!originId) return null;

    // Cari destination via autofill
    const searchRes = await fetchWithTimeout(
      `https://app.mengantar.com/api/address/autofill?keyword=${encodeURIComponent(wilayah)}`,
      { headers: MNG_PUBLIC_HEADERS }, 15000
    ).then(r => r.json()).catch(() => null);
    const areas = Array.isArray(searchRes) ? searchRes : (searchRes?.data || []);
    const area = areas[0];
    const areaId = area?._id || area?.id;
    console.log(`[ai-suggest] autofill "${wilayah}" → areaId=${areaId}`);
    if (!areaId) return null;

    // Ambil rates via allEstimatePublic (pakai price bukan estimatedSpecialPrice)
    const beratKg = ((product?.berat_gram || 1000) / 1000) * qty;
    const ratesRes = await fetchWithTimeout(
      `https://app.mengantar.com/api/order/allEstimatePublic?origin_id=${originId}&destination_id=${areaId}&weight=${beratKg}`,
      { headers: MNG_PUBLIC_HEADERS }, 20000
    ).then(r => r.json()).catch(() => null);
    if (!ratesRes?.success || !ratesRes.data) return null;

    let rates = Object.entries(ratesRes.data)
      .filter(([name, info]) => !name.toLowerCase().includes('cargo') && !info.unsupported && (info.price || 0) > 0)
      .map(([name, info]) => ({ courier_name: name, price: info.price }));
    if (!rates.length) return null;

    // Filter whitelist
    const namaSet = new Set((whitelist || []).map(w => (w.nama || '').toLowerCase()));
    if (namaSet.size > 0) {
      const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const filtered = rates.filter(r => namaSet.has(norm(r.courier_name)));
      if (filtered.length) rates = filtered;
    }
    rates.sort((a, b) => a.price - b.price);
    const best = rates[0];
    if (!best) return null;

    // Promo ongkir
    let promo = product?.promo_ongkir || {};
    if (typeof promo === 'string') try { promo = JSON.parse(promo); } catch { promo = {}; }
    let ongkirPromo = best.price;
    if (promo.tipe === 'gratis_penuh') ongkirPromo = 0;
    else if (promo.tipe === 'potong' || promo.tipe === 'gratis_sd') ongkirPromo = Math.max(0, best.price - (promo.nilai || 0));

    // Harga bundling
    let bundling = product?.harga_bundling || [];
    if (typeof bundling === 'string') try { bundling = JSON.parse(bundling); } catch { bundling = []; }
    let harga = (product?.harga || 0) * qty;
    const exact = Array.isArray(bundling) && bundling.find(b => b.qty == qty);
    if (exact) harga = exact.harga;

    const feeCOD = Math.ceil((harga + ongkirPromo) * 0.05);
    const ongkirDisplay = best.price !== ongkirPromo
      ? `~${fmt(best.price)}~ ${fmt(ongkirPromo)}`
      : fmt(ongkirPromo);

    return {
      kurir: best.courier_name,
      ongkirAsli: best.price,
      ongkirPromo,
      ongkirDisplay,
      feeCOD,
      harga,
      totalTF: harga + ongkirPromo,
      totalCOD: harga + ongkirPromo + feeCOD,
    };
  } catch(e) {
    console.error('[ai-suggest] hitungOngkirByWilayah error:', e.message);
    return null;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  // Fallback parse kalau body belum di-parse Vercel
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch(e) {} }
  // Wajib login dashboard, atau panggilan server (webhook) dengan CRON_SECRET.
  const authUid = getAuthUser(req);
  const fromServer = isCron(req);
  if (!authUid && !fromServer) {
    res.setHeader('x-crm-auth', 'invalid');
    return res.status(401).json({ error: 'Sesi habis, silakan login ulang' });
  }
  if (authUid && body && typeof body === 'object') body.userId = authUid;
  const { action, messages, product, userId, hari, tipe } = body || {};
  console.log('[ai-suggest] action:', action, 'hari:', hari, 'body_type:', typeof req.body);

  // ── ACTION: generate teks follow-up ──
  if (action === 'followup-text') {
    const userKey = await getUserAnthropicKey(userId);
    const apiKey  = userKey || ANTHROPIC_KEY;
    if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_KEY belum diset' });

    const hariKe   = hari || 2;
    const image_url = body.image_url || null;
    const tipeLabel = { ai: 'AI natural', testimoni: 'testimoni customer', promo: 'promo/diskon', custom: 'pesan custom' }[tipe] || 'custom';

    const toneGuide = hariKe === 2
      ? 'Hari 2 — masih hangat, sambung dari konteks terakhir, jangan kaku'
      : hariKe <= 3
        ? `Hari ${hariKe} — agak soft, kasih value atau social proof ringan`
        : `Hari ${hariKe} — tone penutup, beri ruang tapi pintu tetap terbuka`;

    const imageNote = image_url
      ? `\n- Ada gambar yang akan dikirim bersamaan. Buat caption yang RELEVAN dengan isi gambar tersebut. Caption harus natural, bukan deskripsi gambar.`
      : '';

    const prompt = `Kamu CS WhatsApp toko produk herbal. Buat 1 pesan follow-up untuk customer yang belum balas.

Konteks:
- Follow-up Hari ke-${hariKe} (H+${hariKe - 1} setelah lead masuk)
- Tipe: ${tipeLabel}${imageNote}
- Customer sudah dapat info produk sebelumnya tapi belum balas

Aturan WAJIB:
- Maksimal 2 kalimat
- Natural, hangat, tidak memaksa
- Pakai {nama} untuk nama customer (sistem ganti otomatis)
- 1 emoji saja
- DILARANG markdown (*bold*, dll) — ini WhatsApp
- DILARANG kata: "sistem", "admin", "CS", "tim", "diproses"
- ${toneGuide}

Tulis pesannya langsung, tanpa penjelasan.`;

    // Build message content — tambah gambar kalau ada
    const userContent = image_url
      ? [
          { type: 'image', source: { type: 'url', url: image_url } },
          { type: 'text', text: prompt },
        ]
      : prompt;

    try {
      const response = await fetchWithTimeout(`${resolveAIBase(product)}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: 'claude-haiku-5-5',
          max_tokens: 150,
          messages: [{ role: 'user', content: userContent }],
        }),
      }, 20000);
      const data = await response.json();
      if (data.error) return res.status(500).json({ error: data.error.message });
      return res.status(200).json({ text: data.content?.[0]?.text?.trim() || '' });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── ACTION: analyze-closing (AI Closing Optimizer) ──
  if (action === 'analyze-closing') {
    const { productId } = body;
    if (!userId || !productId) return res.status(400).json({ error: 'userId & productId wajib' });

    const sbH2 = () => ({
      'Content-Type': 'application/json',
      'apikey': SUPABASE_SERVICE_KEY,
      'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
    });
    const sbGet2 = async (table, q = '') => {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}${q}`, { headers: sbH2() });
      if (!r.ok) throw new Error(`sbGet ${table}: ${await r.text()}`);
      return r.json();
    };
    const sbPatch2 = async (table, q, bd) => {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}${q}`, {
        method: 'PATCH',
        headers: { ...sbH2(), 'Prefer': 'return=representation' },
        body: JSON.stringify(bd),
      });
      if (!r.ok) throw new Error(`sbPatch ${table}: ${await r.text()}`);
      return r.json();
    };

    try {
      // Fetch semua conversations untuk statistik akurat (tanpa limit)
      const conversations = await sbGet2('conversations',
        `?user_id=eq.${userId}&product_id=eq.${productId}&select=id,status,customer_id,customers(nama,id)&limit=2000`
      );
      if (!conversations.length) return res.status(200).json({ ok: true, message: 'Belum ada percakapan' });

      // Pakai status='selesai' sebagai penanda closing berhasil
      const closedIds = new Set(conversations.filter(c => c.status === 'selesai').map(c => c.id));
      const totalConv = conversations.length;
      const totalClosed = closedIds.size;
      const crPct = totalConv > 0 ? Math.round((totalClosed/totalConv)*100) : 0;

      // Ambil sampel 10 closed + 10 unclosed untuk dikirim ke Claude
      const closedSample = conversations.filter(c => closedIds.has(c.id)).slice(0, 10).map(c => c.id);
      const unclosedConvs = conversations.filter(c => !closedIds.has(c.id)).slice(0, 30);
      const unclosedSample = unclosedConvs.slice(0, 10).map(c => c.id);
      const sampleIds = [...closedSample, ...unclosedSample];
      const sampleIdsQ = sampleIds.map(id => `"${id}"`).join(',');

      const [allMessages, allObjeksi] = await Promise.all([
        sampleIds.length
          ? sbGet2('conv_messages', `?conversation_id=in.(${sampleIdsQ})&order=created_at.asc&select=conversation_id,role,isi`)
          : Promise.resolve([]),
        sbGet2('closing_objections', `?user_id=eq.${userId}&product_id=eq.${productId}&select=tipe`),
      ]);

      const msgByConv = {};
      for (const m of allMessages) {
        if (!msgByConv[m.conversation_id]) msgByConv[m.conversation_id] = [];
        msgByConv[m.conversation_id].push(m);
      }

      const closed = [], unclosed = [];
      for (const id of closedSample) {
        const msgs = msgByConv[id] || [];
        if (!msgs.length) continue;
        if (closed.length < 10) closed.push(msgs.slice(0, 15).map(m => `[${m.role === 'assistant' ? 'CS' : 'Customer'}]: ${m.isi}`).join('\n'));
      }
      for (const id of unclosedSample) {
        const msgs = msgByConv[id] || [];
        if (!msgs.length) continue;
        if (unclosed.length < 10) unclosed.push(msgs.slice(0, 15).map(m => `[${m.role === 'assistant' ? 'CS' : 'Customer'}]: ${m.isi}`).join('\n'));
      }

      const objStats = {};
      for (const o of allObjeksi) objStats[o.tipe] = (objStats[o.tipe] || 0) + 1;
      const objText = Object.entries(objStats).sort((a,b)=>b[1]-a[1]).map(([t,n])=>`- "${t}": ${n}x`).join('\n');

      const prompt = `Kamu analis closing rate untuk AI CS WhatsApp (CRM post-purchase).
Analisis percakapan berikut dan temukan pola konkret apa yang membuat closing berhasil vs gagal.

STATISTIK TOTAL: ${totalConv} percakapan · ${totalClosed} closing · CR ${crPct}%
(Sampel percakapan yang dianalisis: ${closed.length} berhasil + ${unclosed.length} gagal dari total ${totalConv})
Objeksi sering: ${objText || '(belum ada)'}

BERHASIL CLOSING (${closed.length} sampel):
${closed.map((s,i)=>`=== #${i+1} ===\n${s}`).join('\n\n') || '(belum ada)'}

GAGAL CLOSING (${unclosed.length} sampel):
${unclosed.map((s,i)=>`=== #${i+1} ===\n${s}`).join('\n\n') || '(belum ada)'}

Balas HANYA JSON:
{"cr_saat_ini":${crPct},"target_cr":<angka>,"ringkasan":"<1-2 kalimat>","taktik_berhasil":["<taktik1>","<taktik2>","<taktik3>"],"kesalahan_umum":["<kesalahan1>","<kesalahan2>"],"tips_baru":[{"situasi":"<kapan>","cara":"<apa>","contoh":"<kalimat>"}],"skrip_objeksi_custom":[{"objeksi":"<keberatan>","counter":"<cara respons>"}]}`;

      const apiKey = ANTHROPIC_KEY;
      const cr = await fetchWithTimeout(`${resolveAIBase(product)}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 2000, messages: [{ role: 'user', content: prompt }] }),
      }, 55000);
      if (!cr.ok) throw new Error(`Claude: ${await cr.text()}`);
      const cd = await cr.json();
      const raw = cd.content?.[0]?.text || '{}';
      let insights;
      try { const m = raw.match(/\{[\s\S]*\}/); insights = m ? JSON.parse(m[0]) : {}; } catch { insights = {}; }
      insights.analyzed_at = new Date().toISOString();
      insights.sample_size = totalConv;
      insights.closed_count = totalClosed;

      // Simpan daftar customer tidak jadi beli ke dalam cache
      insights.unclosed_convs = unclosedConvs.map(c => ({
        conv_id: c.id,
        nama: c.customers?.nama || 'Customer',
        customer_id: c.customers?.id || null,
      }));

      await sbPatch2('products', `?id=eq.${productId}`, { closing_insights_cache: insights });

      return res.status(200).json({ ok: true, insights, cr: crPct, total: totalConv, closed: totalClosed, unclosed_convs: insights.unclosed_convs });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── ACTION: analytics insights ──
  if (action === 'analytics-insights') {
    const userKey = await getUserAnthropicKey(userId);
    const apiKey  = userKey || ANTHROPIC_KEY;
    if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_KEY belum diset' });
    const { prompt: insightPrompt } = body;
    if (!insightPrompt) return res.status(400).json({ error: 'prompt wajib' });
    try {
      const response = await fetchWithTimeout(`${resolveAIBase(product)}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 400, messages: [{ role: 'user', content: insightPrompt }] }),
      }, 20000);
      const data = await response.json();
      if (data.error) return res.status(500).json({ error: data.error.message });
      return res.status(200).json({ text: data.content?.[0]?.text?.trim() || '' });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (!messages?.length) return res.status(400).json({ error: 'messages wajib' });

  const { convState = {}, customerAlamat = {} } = body || {};

  const userKey = await getUserAnthropicKey(userId);
  const apiKey  = userKey || ANTHROPIC_KEY;
  if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_KEY belum diset' });

  // ── Detect skenario stuck ongkir ──────────────────────────────
  const fmt = n => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;

  const ongkirState     = convState.ongkir || null;
  const wilayahState    = convState.wilayah || null;
  const proposedWilayah = convState.proposed_wilayah || null;
  const orderPlaced     = convState.order_placed || false;

  console.log(`[ai-suggest] userId=${userId} wilayah=${wilayahState} ongkir=${!!ongkirState} proposed=${proposedWilayah} product=${product?.nama}`);

  let ongkirContext = '';

  if (orderPlaced) {
    // Order sudah selesai — tidak perlu inject apapun, biarkan AI baca konteks normal
  } else if (ongkirState) {
    // Skenario A: ongkir sudah ada di state → inject data total ke system prompt
    const harga = product?.harga || ongkirState.harga || 0;
    const ongkirAsli  = ongkirState.ongkirAsli  || 0;
    const ongkirPromo = ongkirState.ongkirPromo ?? ongkirAsli;
    const feeCOD      = ongkirState.feeCOD      || 0;
    const totalTF     = ongkirState.totalTransfer || (harga + ongkirPromo);
    const totalCOD    = ongkirState.totalCOD     || (harga + ongkirPromo + feeCOD);
    const kurir       = ongkirState.ekspedisi    || 'KURIR';
    const wilayah     = ongkirState.area?.kecamatan
      ? [ongkirState.area.kelurahan, ongkirState.area.kecamatan, ongkirState.area.kota || ongkirState.area.kabupaten].filter(Boolean).join(', ')
      : wilayahState || 'wilayah customer';
    const ongkirDisplay = ongkirAsli !== ongkirPromo
      ? `~${fmt(ongkirAsli)}~ ${fmt(ongkirPromo)}`
      : fmt(ongkirPromo);
    const prodNama = product?.nama || 'Produk';

    ongkirContext = `\n\nDATA ONGKIR (sudah dihitung sistem, WAJIB tampilkan di saran):
- Wilayah tujuan: ${wilayah}
- Ekspedisi: ${kurir}
- Ongkir: ${ongkirDisplay}
- Transfer: ${prodNama} ${fmt(harga)} + ongkir ${ongkirDisplay} = TOTAL ${fmt(totalTF)}
- COD: ${prodNama} ${fmt(harga)} + ongkir ${ongkirDisplay} + admin ${fmt(feeCOD)} = TOTAL ${fmt(totalCOD)}

Kalau customer belum pilih metode bayar → tampilkan total keduanya + tanya "Mau COD atau Transfer kak? 😊"
Kalau customer sudah pilih COD → tampilkan total COD + minta data lengkap yang belum ada.
Kalau customer sudah pilih Transfer → tampilkan total Transfer.
Format angka: tanpa desimal, pakai titik ribuan.`;

  } else if (wilayahState && !ongkirState) {
    // Skenario B: wilayah confirmed tapi ongkir belum dihitung → hitung sekarang
    const qty = convState.qty || 1;
    const hasilOngkir = await hitungOngkirByWilayah(wilayahState, product, userId, qty);
    if (hasilOngkir) {
      const fmt = n => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;
      const prodNama = product?.nama || 'Produk';
      ongkirContext = `\n\nDATA ONGKIR (baru dihitung, WAJIB tampilkan di saran):
- Wilayah tujuan: ${wilayahState}
- Ekspedisi: ${hasilOngkir.kurir}
- Ongkir: ${hasilOngkir.ongkirDisplay}
- Transfer: ${prodNama} ${fmt(hasilOngkir.harga)} + ongkir ${hasilOngkir.ongkirDisplay} = TOTAL ${fmt(hasilOngkir.totalTF)}
- COD: ${prodNama} ${fmt(hasilOngkir.harga)} + ongkir ${hasilOngkir.ongkirDisplay} + admin ${fmt(hasilOngkir.feeCOD)} = TOTAL ${fmt(hasilOngkir.totalCOD)}

Kalau customer belum pilih metode bayar → tampilkan total keduanya + tanya "Mau COD atau Transfer kak? 😊"
Format angka: tanpa desimal, pakai titik ribuan.`;
    } else {
      ongkirContext = `\n\nSITUASI: Wilayah customer (${wilayahState}) diketahui tapi ongkir gagal dihitung.
JANGAN tebak atau estimasi ongkir. Sarankan balasan: "Sebentar ya kak, aku cek ongkirnya dulu 😊"`;
    }

  } else if (proposedWilayah && !wilayahState) {
    // Skenario C: wilayah belum dikonfirmasi (proposed) dan ongkir belum dihitung
    ongkirContext = `\n\nSITUASI: Wilayah customer (${proposedWilayah}) belum terkonfirmasi dan ongkir belum dihitung.
Saran balasan: minta customer balas ulang dengan kecamatan saja supaya sistem bisa hitung otomatis. Contoh: "Kak boleh ketik ulang kecamatannya saja ya, biar aku bisa cek ongkirnya 😊"`;

  }

  // Bersihkan messages sebelum dikirim ke Claude
  const cleaned = messages
    .map(m => ({
      role: m.role,
      // Hapus semua marker internal dan pesan sistem
      content: (m.content || '')
        .replace(/\[SISTEM[^\]]*\]/g, '')
        .replace(/\[WILAYAH_OK:[^\]]+\]/g, '')
        .replace(/\[CEK_ONGKIR:[^\]]+\]/g, '')
        .replace(/\[KELUHAN:[^\]]+\]/g, '')
        .replace(/\[ALAMAT_OK:[^\]]+\]/g, '')
        .replace(/\[ORDER_CONFIRMED\]/g, '')
        .replace(/\[ORDER_DATA:[^\]]+\]/g, '')
        .replace(/\[ESCALATE\]/g, '')
        .replace(/\[GANTI_KURIR:[^\]]+\]/g, '')
        .trim(),
    }))
    .filter(m => m.content.length > 0)                 // buang pesan kosong setelah dibersihkan
    .filter(m => !m.content.startsWith('[SISTEM'))      // buang sisa injeksi sistem
    .filter(m => !m.content.startsWith('[KTP '))        // buang notif KTP
    .filter(m => !m.content.startsWith('[Gambar '));    // buang notif gambar

  // Pastikan role alternating (Claude API wajib user→assistant→user)
  const alternating = [];
  for (const msg of cleaned) {
    const last = alternating[alternating.length - 1];
    if (last && last.role === msg.role) {
      last.content += '\n' + msg.content; // gabung consecutive same role
    } else {
      alternating.push({ ...msg });
    }
  }
  // Harus mulai dari 'user'
  if (alternating.length && alternating[0].role === 'assistant') alternating.shift();
  // Harus berakhir dengan 'user' (Claude API tidak bisa generate kalau last message assistant)
  while (alternating.length && alternating[alternating.length - 1].role === 'assistant') {
    alternating.pop();
  }
  if (!alternating.length) return res.status(400).json({ error: 'Tidak ada pesan customer yang valid' });

  // Build info harga produk (bundling jika ada, satuan jika tidak)
  let produkInfo = '';
  if (product) {
    let bundling = product.harga_bundling || [];
    if (typeof bundling === 'string') try { bundling = JSON.parse(bundling); } catch { bundling = []; }
    if (Array.isArray(bundling) && bundling.length) {
      const bundlingTxt = bundling.map(b => `${b.qty} box = Rp ${Number(b.harga).toLocaleString('id-ID')}${b.prioritas ? ' (PRIORITAS)' : ''}`).join(', ');
      produkInfo = `Produk: ${product.nama} | Paket: ${bundlingTxt} | JANGAN sebut harga satuan`;
    } else {
      produkInfo = `Produk: ${product.nama}, Harga: Rp ${Number(product.harga || 0).toLocaleString('id-ID')}`;
    }
  }

  const sysPrompt = `Kamu CS toko yang membalas pesan WhatsApp customer. Nama kamu "Sari".
Tugas: buat SATU balasan terbaik untuk melanjutkan percakapan ini.
${produkInfo}
Rules:
- Pendek (1-3 kalimat), hangat, natural, tidak formal
- DILARANG markdown (*bold*, _italic_, dll) — ini WhatsApp
- Panggil "Kak", emoji secukupnya
- Jangan ulangi apa yang sudah dibahas
- Baca seluruh konteks percakapan dan buat balasan yang RELEVAN dengan pesan terakhir${ongkirContext}`;

  try {
    const response = await fetchWithTimeout(`${resolveAIBase(product)}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-5-5',
        max_tokens: 200,
        system: sysPrompt,
        messages: alternating,
      }),
    }, 20000); // 20 detik timeout
    const data = await response.json();
    if (data.error) return res.status(500).json({ error: data.error.message });
    return res.status(200).json({ reply: data.content?.[0]?.text || '' });
  } catch(e) {
    return res.status(500).json({ error: e.message });
  }
};
