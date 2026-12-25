/**
 * Customer & Conversation lifecycle — CRM version
 * findOrCreateCustomer, findOrCreateConversation, getContextMessages, saveMessage, updateConvState
 */

const { SUPABASE_URL, sbH, sbGet, sbPost, sbPatch, normalizeWA } = require('./helpers');

/* ── FIND / CREATE CUSTOMER ───────────────────────────────── */
async function findOrCreateCustomer(userId, waNumber, nama, replyJid = null) {
  const normalized = normalizeWA(waNumber);
  const isLid      = replyJid && replyJid.includes('@lid');

  // Cari by wa_number dulu
  let existing = await sbGet('customers', `?user_id=eq.${userId}&wa_number=eq.${normalized}`);
  if (existing.length) {
    const c = existing[0];
    // Update reply_jid kalau belum ada (agar lookup future bisa by LID juga)
    if (replyJid && !c.reply_jid) {
      await sbPatch('customers', `?id=eq.${c.id}`, { reply_jid: replyJid }).catch(() => {});
      c.reply_jid = replyJid;
    }
    return c;
  }

  // Kalau tidak ketemu, cari by reply_jid (handle LID yang sudah tersimpan sebelumnya)
  if (replyJid) {
    const byJid = await sbGet('customers', `?user_id=eq.${userId}&reply_jid=eq.${encodeURIComponent(replyJid)}`);
    if (byJid.length) {
      const old = byJid[0];
      const updates = {};
      if (old.wa_number !== normalized && !isLid) {
        updates.wa_number = normalized;
        old.wa_number = normalized;
        console.log(`[customer] Update wa_number LID → ${normalized} untuk id=${old.id}`);
      }
      if (Object.keys(updates).length) {
        await sbPatch('customers', `?id=eq.${old.id}`, updates).catch(() => {});
      }
      return old;
    }
  }

  // Benar-benar customer baru
  const rows = await sbPost('customers', {
    user_id: userId,
    wa_number: normalized,
    nama: nama || normalized,
    ...(isLid ? { reply_jid: replyJid } : {}),
  });
  return rows[0];
}

/* ── FIND / CREATE CONVERSATION ──────────────────────────── */
async function findOrCreateConversation(userId, customerId, sumber, productId) {
  let existing = [];
  if (productId) {
    existing = await sbGet('conversations',
      `?user_id=eq.${userId}&customer_id=eq.${customerId}&product_id=eq.${productId}&order=created_at.desc&limit=1`
    ).catch(() => []);
  }
  // Fallback kalau productId null
  if (!existing.length && !productId) {
    existing = await sbGet('conversations',
      `?user_id=eq.${userId}&customer_id=eq.${customerId}&product_id=is.null&order=created_at.desc&limit=1`
    ).catch(() => []);
    if (!existing.length) {
      existing = await sbGet('conversations',
        `?user_id=eq.${userId}&customer_id=eq.${customerId}&order=last_msg_at.desc&limit=1`
      ).catch(() => []);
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
        reopened_at: reopenedAt,
        has_new_message: true,
        closed_order_id: prevState.closed_order_id || null,
        prev_wilayah: prevState.wilayah || null,
        wilayah:      null,
        ongkir:       null,
        keluhan:      null,
        alamat:       null,
        metode_bayar: null,
        qty:          null,
        // Clear transient state
        proposed_wilayah:       null,
        pending_kecamatan:      null,
        followed_up:            false,
        followed_up_days:       [],
        order_placed:           false,
        awaiting_order_confirm: false,
        awaiting_order_correction: false,
        foto_terkirim:          false,
        // Pertahankan delivery_issue fields
        ...(prevState.delivery_issue ? {
          delivery_issue:        prevState.delivery_issue,
          delivery_issue_type:   prevState.delivery_issue_type,
          delivery_issue_at:     prevState.delivery_issue_at,
          delivery_issue_status: prevState.delivery_issue_status,
          delivery_issue_resi:   prevState.delivery_issue_resi,
          pengiriman_link_sent:  prevState.pengiriman_link_sent || false,
          delivery_issue_fu_count: prevState.delivery_issue_fu_count || 0,
        } : {}),
      };
      const updated = await sbPatch('conversations', `?id=eq.${conv.id}`, {
        status: 'selesai',
        last_msg_at: reopenedAt,
        ringkasan: null,
        state: newState,
      });
      return updated[0] || { ...conv, status: 'selesai', state: newState };
    }
    return conv;
  }

  // Customer baru → buat conversation baru
  const rows = await sbPost('conversations', {
    user_id: userId,
    customer_id: customerId,
    sumber,
    product_id: productId || null,
    status: 'baru',
    state: { tahap: 'sambut', produk_locked: !!productId },
  });
  return rows[0];
}

/* ── ROUTING: CTWA referral → produk ─────────────────────── */
async function resolveProduct(userId, referral, messageText) {
  if (referral?.ad_id || referral?.headline) {
    const identifier = referral.ad_id || referral.headline;
    const mapping = await sbGet('ad_mapping',
      `?user_id=eq.${userId}&identifier=eq.${encodeURIComponent(identifier)}&aktif=eq.true&limit=1`
    );
    if (mapping.length && mapping[0].product_id) {
      const prod = await sbGet('products', `?id=eq.${mapping[0].product_id}&aktif=eq.true&limit=1`);
      if (prod.length) return { product: prod[0], sumber: 'ctwa' };
    }
  }

  if (messageText) {
    const products = await sbGet('products', `?user_id=eq.${userId}&aktif=eq.true`);
    const msgLower = messageText.toLowerCase();
    for (const p of products) {
      const namaLower = p.nama.toLowerCase();
      if (msgLower.includes(namaLower) || namaLower.split(' ').some(w => w.length > 3 && msgLower.includes(w))) {
        return { product: p, sumber: 'inbound' };
      }
    }
    if (products.length === 1) return { product: products[0], sumber: 'inbound' };
  }

  return { product: null, sumber: 'inbound' };
}

/* ── GET HISTORY & CONTEXT INJECTION ─────────────────────── */
async function getContextMessages(conversationId, afterTimestamp = null, limit = 20) {
  const timeFilter = afterTimestamp ? `&created_at=gte.${encodeURIComponent(afterTimestamp)}` : '';
  const msgs = await sbGet('conv_messages',
    `?conversation_id=eq.${conversationId}&order=created_at.desc&limit=${limit}${timeFilter}`
  );
  msgs.reverse();

  const mapped = msgs.map(m => ({
    role: m.role === 'customer' ? 'user' : 'assistant',
    content: m.isi || '',
  })).filter(m => m.content.trim());

  // Gabungkan consecutive same role (Claude API wajib alternating)
  const result = [];
  for (const msg of mapped) {
    const last = result[result.length - 1];
    if (last && last.role === msg.role) {
      last.content += '\n' + msg.content;
    } else {
      result.push({ ...msg });
    }
  }

  // Harus mulai dari 'user'. Dulu pesan pertama dari kita (biasanya pesan FU) dibuang,
  // jadi AI tidak tahu pertanyaan apa yang sedang dijawab customer ("sudah kak").
  // Sekarang diawali catatan sistem supaya pesan FU tetap terbaca AI.
  if (result.length && result[0].role === 'assistant') {
    result.unshift({ role: 'user', content: '[SISTEM: Percakapan dimulai dari pesan kita (CS) di bawah ini. Customer belum menulis apa pun sebelumnya.]' });
  }
  // Harus diakhiri 'user'
  while (result.length && result[result.length - 1].role === 'assistant') result.pop();

  return result;
}

async function saveMessage(conversationId, role, isi, wamid = null, media = null) {
  const payload = { conversation_id: conversationId, role, isi };
  if (wamid) payload.wamid = wamid;
  if (media) payload.media = media;
  try {
    return await sbPost('conv_messages', payload);
  } catch (e) {
    // 23505 = unique constraint violation (wamid sudah ada) — race condition, skip
    if (e.message?.includes('23505')) {
      console.log(`[saveMessage] Duplicate wamid ${wamid}, skip (race condition)`);
      return [];
    }
    throw e;
  }
}

/* ── UPDATE CONVERSATION STATE ───────────────────────────── */
async function updateConvState(convId, stateUpdate) {
  // Coba pakai RPC atomic merge dulu (race-condition safe)
  try {
    const rpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/merge_conv_state`, {
      method: 'POST',
      headers: sbH(),
      body: JSON.stringify({ p_conv_id: convId, p_state: stateUpdate }),
    });
    if (rpcRes.ok) return;
  } catch (_) {}

  // Fallback: read-then-write
  const existing = await sbGet('conversations', `?id=eq.${convId}&limit=1`);
  if (!existing.length) return;
  const currentState = existing[0].state || {};
  const merged = { ...currentState, ...stateUpdate };

  await sbPatch('conversations', `?id=eq.${convId}`, {
    state: merged,
    last_msg_at: new Date().toISOString(),
  });
}

module.exports = {
  findOrCreateCustomer,
  findOrCreateConversation,
  resolveProduct,
  getContextMessages,
  saveMessage,
  updateConvState,
};
