/**
 * Story Pelanggan (tahap 1: LIHAT saja).
 *
 * Story WA pelanggan datang dari gateway Baileys sebagai pesan dengan chat
 * "status@broadcast". Webhook memanggil simpanStory() di paling awal, SEBELUM alur
 * chat biasa, lalu langsung selesai. Tidak ada balasan apa pun ke pelanggan.
 *
 * Yang disimpan hanya story dari nomor yang SUDAH ADA di tabel customers toko itu
 * (sama dengan aturan chat CRM). Nomor lain dibuang.
 *
 * Bentuk data yang diterima (gateway boleh kirim salah satu penanda story):
 *   is_status: true  ATAU  remote_jid / chat_jid / jid / wa_number / reply_jid = 'status@broadcast'
 *   participant      : JID pengirim story (wajib kalau wa_number berisi status@broadcast)
 *   wa_number        : nomor pengirim (boleh sama dengan participant)
 *   message          : caption / teks story
 *   message_type     : text | image | video | ...
 *   media_url        : data URL base64 (data:image/...;base64 atau data:video/...;base64), opsional
 *   msg_id, session_id, push_name, from_me, timestamp (detik atau ms)
 *
 * Tabel + bucket ada di sql/2027-01-01-story.sql. Kalau SQL belum dijalankan,
 * simpanStory() gagal diam-diam dan webhook tetap membalas 200.
 */
const crypto = require('crypto');
const { SUPABASE_URL, SUPABASE_SERVICE_KEY, sbGet, sbPost, normalizeWA } = require('./helpers');

const BUCKET = 'story-media';
const STATUS_JID = 'status@broadcast';
const MAX_MEDIA_BYTES = 9 * 1024 * 1024; // body webhook dibatasi 10 MB
const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

/** true kalau payload webhook ini story (status@broadcast), bukan chat biasa */
function isStoryPayload(body) {
  if (!body || typeof body !== 'object') return false;
  if (body.is_status === true || body.is_status === 'true') return true;
  return ['remote_jid', 'chat_jid', 'jid', 'wa_number', 'reply_jid']
    .some(k => String(body[k] || '').toLowerCase() === STATUS_JID);
}

/** JID / nomor pengirim story */
function pengirimStory(body) {
  const kandidat = [body.participant, body.sender, body.reply_jid, body.wa_number];
  for (const k of kandidat) {
    const v = String(k || '').trim();
    if (v && v.toLowerCase() !== STATUS_JID) return v;
  }
  return null;
}

function tipeStory(messageType, mediaUrl) {
  if (messageType === 'image' || /^data:image\//i.test(mediaUrl || '')) return 'image';
  if (messageType === 'video' || /^data:video\//i.test(mediaUrl || '')) return 'video';
  return 'text';
}

function waktuPosting(ts) {
  const n = Number(ts);
  if (!n || !Number.isFinite(n)) return null;
  const ms = n < 1e12 ? n * 1000 : n;
  const d = new Date(ms);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

/** Upload data URL ke bucket privat. Return {path, mime, size} atau null. */
async function uploadMedia(userId, mediaUrl) {
  const m = String(mediaUrl || '').match(/^data:((image|video)\/([a-z0-9.+-]+));base64,/i);
  if (!m) return null;
  const mime = m[1].toLowerCase();
  let ext = m[3].toLowerCase().replace('jpeg', 'jpg').replace('quicktime', 'mov');
  if (!/^[a-z0-9]{2,5}$/.test(ext)) ext = m[2] === 'video' ? 'mp4' : 'jpg';
  const buf = Buffer.from(mediaUrl.slice(m[0].length), 'base64');
  if (!buf.length || buf.length > MAX_MEDIA_BYTES) {
    console.warn(`[story] media dilewati (ukuran ${buf.length} byte)`);
    return null;
  }
  const bulan = new Date().toISOString().slice(0, 7);
  const path = `${userId}/${bulan}/${crypto.randomUUID()}.${ext}`;
  try {
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        apikey: SUPABASE_SERVICE_KEY,
        'Content-Type': mime,
        'x-upsert': 'true',
      },
      body: buf,
    });
    if (!r.ok) { console.error(`[story] upload gagal (${r.status})`); return null; }
    return { path, mime, size: buf.length };
  } catch (e) {
    console.error('[story] upload error:', e.message);
    return null;
  }
}

/** Resolve toko (user) + produk dari session WA yang menerima story */
async function resolveToko(sessionId) {
  if (!sessionId) return { userId: null, product: null };
  // select=* supaya tetap jalan walau kolom story_tandai_dilihat belum ada (SQL belum dijalankan)
  const prods = await sbGet('products',
    `?wa_session_id=eq.${encodeURIComponent(sessionId)}&aktif=eq.true&select=*&limit=1`
  ).catch(() => []);
  if (prods.length) return { userId: prods[0].user_id, product: prods[0] };
  // Cara lama: session_id = user_id
  return { userId: isUuid(sessionId) ? sessionId : null, product: null };
}

/** Cari customer toko ini dari nomor / JID pengirim */
async function cariCustomer(userId, jid) {
  const nomor = normalizeWA(jid);
  const u = encodeURIComponent(userId);
  let rows = nomor ? await sbGet('customers',
    `?user_id=eq.${u}&wa_number=eq.${encodeURIComponent(nomor)}&select=id,nama,wa_number&limit=1`
  ).catch(() => []) : [];
  if (!rows.length) {
    const jids = [...new Set([jid, nomor].filter(Boolean))];
    for (const j of jids) {
      rows = await sbGet('customers',
        `?user_id=eq.${u}&reply_jid=eq.${encodeURIComponent(j)}&select=id,nama,wa_number&limit=1`
      ).catch(() => []);
      if (rows.length) break;
    }
  }
  return rows[0] || null;
}

/**
 * Tanda "dilihat" (nomor CS muncul di daftar yang nonton story).
 * Nyala kecuali saklar produk dimatikan (products.story_tandai_dilihat = false).
 * Hanya untuk pelanggan yang ada di CRM; yang lain tidak pernah ditandai.
 * Jeda acak supaya tidak kelihatan seperti bot yang nonton detik itu juga.
 */
const JEDA_MIN_MS = 20 * 1000;
const JEDA_MAX_MS = 3 * 60 * 1000;
function tandaDilihat(product) {
  if (product && product.story_tandai_dilihat === false) return {};
  const jeda = JEDA_MIN_MS + Math.floor(Math.random() * (JEDA_MAX_MS - JEDA_MIN_MS));
  return { tandai_dilihat: true, jeda_ms: jeda };
}

/**
 * Simpan satu story. Tidak pernah melempar error dan tidak pernah kirim WA.
 * Kalau pelanggan ada di CRM, balasan bisa membawa { tandai_dilihat: true, jeda_ms }:
 * gateway yang memutuskan kirim tanda dibaca untuk story itu setelah jeda tersebut.
 * @returns {Promise<{saved: boolean, reason?: string, id?: string, tandai_dilihat?: boolean, jeda_ms?: number}>}
 */
async function simpanStory(body) {
  try {
    if (body.from_me === true || body.from_me === 'true') return { saved: false, reason: 'story_sendiri' };

    const jid = pengirimStory(body);
    if (!jid) return { saved: false, reason: 'tanpa_pengirim' };

    const { userId, product } = await resolveToko(body.session_id);
    if (!userId) return { saved: false, reason: 'session_tidak_dikenal' };

    const customer = await cariCustomer(userId, jid);
    if (!customer) return { saved: false, reason: 'bukan_pelanggan_crm' };

    const mediaUrl = typeof body.media_url === 'string' ? body.media_url : '';
    const caption = String(body.message || '').trim().slice(0, 4000) || null;
    const tipe = tipeStory(body.message_type, mediaUrl);
    // Story kosong (reaksi, hapus story, pesan sistem) → tidak disimpan
    if (tipe === 'text' && !caption) return { saved: false, reason: 'story_kosong' };
    const lihat = tandaDilihat(product);

    const wamid = body.msg_id ? String(body.msg_id).slice(0, 200) : null;
    if (wamid) {
      const ada = await sbGet('story_pelanggan',
        `?user_id=eq.${encodeURIComponent(userId)}&wamid=eq.${encodeURIComponent(wamid)}&select=id&limit=1`
      );
      // Dobel (story sama masuk lagi, misal lewat nomor CS lain) → tetap boleh ditandai dilihat
      if (ada.length) return { saved: false, reason: 'dobel', id: ada[0].id, ...lihat };
    }

    const media = mediaUrl ? await uploadMedia(userId, mediaUrl) : null;
    const rows = await sbPost('story_pelanggan', {
      user_id: userId,
      product_id: product?.id || null,
      customer_id: customer.id,
      wa_number: customer.wa_number || normalizeWA(jid),
      push_name: body.push_name ? String(body.push_name).slice(0, 200) : null,
      session_id: body.session_id ? String(body.session_id) : null,
      wamid,
      tipe,
      caption,
      media_path: media?.path || null,
      media_mime: media?.mime || null,
      media_size: media?.size || null,
      posted_at: waktuPosting(body.timestamp || body.message_timestamp) || new Date().toISOString(),
    });
    console.log(`[story] tersimpan dari ${customer.nama || customer.wa_number} (${tipe}${media ? ', media' : ''})`);
    return { saved: true, id: rows?.[0]?.id, ...lihat };
  } catch (e) {
    // 23505 = dobel (dua session menerima story yang sama bersamaan)
    if (/23505|duplicate key/i.test(e.message)) return { saved: false, reason: 'dobel' };
    console.error('[story] gagal simpan:', e.message);
    return { saved: false, reason: 'error' };
  }
}

module.exports = { BUCKET, STATUS_JID, isStoryPayload, pengirimStory, simpanStory };
