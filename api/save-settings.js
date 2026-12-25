// api/save-settings.js — Settings CRUD + AI helpers for AI CRM Adsy
import Anthropic from '@anthropic-ai/sdk';
import { requireUser } from './_lib/auth';

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const ANTHROPIC_BASE = 'https://api.anthropic.com';
const PROVIDER_BASE  = { mwapi: 'https://api.mwapi.dev', fableai: 'https://api.fableaiapi.com' };

function resolveAIBase(provider) {
  return PROVIDER_BASE[provider] || ANTHROPIC_BASE;
}

async function sb(table, params = '', opts = {}) {
  const url = `${SB_URL}/rest/v1/${table}${params ? '?' + params : ''}`;
  const r = await fetch(url, {
    method: opts.method || 'GET',
    headers: {
      apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`,
      'Content-Type': 'application/json',
      Prefer: opts.prefer || (opts.method === 'POST' ? 'return=representation' : 'return=minimal')
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const text = await r.text();
  if (!r.ok) throw new Error(text);
  try { return JSON.parse(text); } catch { return text; }
}

async function getAIConfig(userId, productId) {
  // Ambil user settings dulu
  const rows = await sb('users', `id=eq.${userId}&select=anthropic_key,ai_api_key,ai_provider,ai_global_override`);
  const user = rows[0] || {};
  const userKey  = user.ai_api_key || user.anthropic_key || process.env.ANTHROPIC_KEY;
  const userBase = resolveAIBase(user.ai_provider);

  // Kalau global override ON → langsung pakai user settings untuk semua produk
  if (user.ai_global_override && userKey) {
    return { key: userKey, base: userBase };
  }

  // Cek product-level provider
  if (productId) {
    const prods = await sb('products', `id=eq.${productId}&select=ai_provider,ai_api_key`).catch(() => []);
    const p = prods[0];
    if (p?.ai_api_key) {
      return { key: p.ai_api_key, base: resolveAIBase(p.ai_provider), fallbackKey: userKey, fallbackBase: userBase };
    }
  }

  // Fallback ke user key
  return { key: userKey, base: userBase };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const body = req.body || {};
  const action = body.action || req.query.action;

  // Aksi CS Undell pakai token CS sendiri; aksi lain wajib login dashboard,
  // dan user_id selalu diambil dari sesi login (bukan dari body).
  if (action !== 'cs-undell-get' && action !== 'cs-undell-handle') {
    const uid = requireUser(req, res);
    if (!uid) return;
    body.user_id = uid;
    if ('userId' in body) body.userId = uid;
  }

  try {

    // ---- SAVE AI KEY ----
    if (action === 'save-ai-key') {
      const { user_id, anthropic_key, ai_provider, ai_global_override } = body;
      if (!user_id) return res.status(400).json({ error: 'user_id wajib' });
      const patch = { anthropic_key, ai_api_key: anthropic_key, ai_provider: ai_provider || null, ai_global_override: !!ai_global_override };
      await sb('users', `id=eq.${user_id}`, { method: 'PATCH', body: patch });
      return res.json({ ok: true });
    }

    // ---- SAVE SETTINGS (rekening, group_jid, dll) ----
    // Supports: rekening, group_jid
    if (action === 'save-settings') {
      const { user_id } = body;
      if (!user_id) return res.status(400).json({ error: 'user_id wajib' });
      const patch = {};
      if ('rekening'           in body) patch.rekening            = body.rekening;
      if ('group_jid'          in body) patch.group_jid           = body.group_jid;
      if ('wa_internal_notif'  in body) patch.wa_internal_notif   = body.wa_internal_notif;
      if (!Object.keys(patch).length) return res.status(400).json({ error: 'Tidak ada field yang diupdate' });
      await sb('users', `id=eq.${user_id}`, { method: 'PATCH', body: patch });
      return res.json({ ok: true });
    }

    // ---- SAVE USERS TEMPLATE ----
    if (action === 'save-template' || (body.table === 'users_template' && body.userId && body.payload)) {
      const userId = body.user_id || body.userId;
      if (!userId) return res.status(400).json({ error: 'user_id wajib' });
      const allowed = [
        'template_fu_h1', 'template_fu_h3', 'template_fu_h7',
        'template_repeat_order', 'template_tidak_respon'
      ];
      const patch = {};
      for (const key of allowed) {
        if (key in body.payload) patch[key] = body.payload[key];
      }
      if (!Object.keys(patch).length) return res.status(400).json({ error: 'Tidak ada template yang diupdate' });
      await sb('users', `id=eq.${userId}`, { method: 'PATCH', body: patch });
      return res.json({ ok: true });
    }

    // ---- GENERATE FU TEMPLATES ----
    if (action === 'generate-templates') {
      const { rule_nama, hari, user_id, product_id } = body;
      const { key: apiKey, base: aiBase } = await getAIConfig(user_id, product_id);
      const client = new Anthropic({ apiKey, baseURL: aiBase });

      const msg = await client.messages.create({
        model: 'claude-haiku-5-5',
        max_tokens: 1024,
        messages: [{
          role: 'user',
          content: `Buatkan 5 variasi pesan WhatsApp untuk follow-up customer yang baru menerima produk.
Rule: "${rule_nama}" (D+${hari} setelah delivered)
Variabel yang tersedia: {nama} = nama customer, {produk} = nama produk, {hari} = hari ke berapa

Ketentuan:
- Bahasa Indonesia yang natural dan ramah
- Tidak terlalu panjang (max 2-3 kalimat)
- Setiap variasi harus berbeda tone tapi tujuan sama
- Bisa pakai emoji yang wajar
- Jangan terlalu formal, juga jangan terlalu santai
- Jangan langsung tawarin beli lagi (kecuali D+7 ke atas)

Balas HANYA JSON array: ["pesan1", "pesan2", "pesan3", "pesan4", "pesan5"]`
        }]
      });

      let templates = [];
      try {
        const text = msg.content[0].text.trim();
        const start = text.indexOf('[');
        const end = text.lastIndexOf(']');
        templates = JSON.parse(text.slice(start, end + 1));
      } catch {}

      return res.json({ templates });
    }

    // ---- GENERATE FU PESAN (per customer) ----
    if (action === 'generate-fu-pesan') {
      const { customer_id, rule_nama, user_id, product_id } = body;
      const { key: apiKey, base: aiBase } = await getAIConfig(user_id, product_id);

      const [cust, rules] = await Promise.all([
        sb('customers', `id=eq.${customer_id}&select=nama,produk,tgl_delivered,catatan`),
        sb('followup_rules', `user_id=eq.${user_id}&nama=eq.${encodeURIComponent(rule_nama)}&limit=1`)
      ]);

      const c = cust[0] || {};
      const r = rules[0] || {};
      const templates = r.templates || [];

      if (templates.length) {
        const tmpl = templates[Math.floor(Math.random() * templates.length)];
        const pesan = tmpl
          .replace(/{nama}/g, c.nama || 'Kak')
          .replace(/{produk}/g, c.produk || 'produk')
          .replace(/{hari}/g, r.hari_setelah_delivered || '');
        return res.json({ pesan });
      }

      // Fallback: generate via AI
      const client = new Anthropic({ apiKey, baseURL: aiBase });
      const msg = await client.messages.create({
        model: 'claude-haiku-5-5',
        max_tokens: 256,
        messages: [{
          role: 'user',
          content: `Buat pesan follow-up WhatsApp untuk:
Nama customer: ${c.nama || 'Kak'}
Produk: ${c.produk || '-'}
Rule: ${rule_nama} (D+${r.hari_setelah_delivered || '?'})
Catatan: ${c.catatan || '-'}

Balas HANYA teks pesan WA-nya saja (tidak perlu penjelasan).`
        }]
      });

      return res.json({ pesan: msg.content[0].text.trim() });
    }

    // ---- AI SUGGEST (in-chat) ----
    if (action === 'ai-suggest') {
      const { conv_id, user_id, product_id, prompt: directPrompt } = body;
      const { key: apiKey, base: aiBase } = await getAIConfig(user_id, product_id);
      const client = new Anthropic({ apiKey, baseURL: aiBase });

      // Kalau ada prompt langsung (dari analytics), pakai itu
      if (directPrompt) {
        const msg = await client.messages.create({
          model: 'claude-haiku-5-5',
          max_tokens: 512,
          messages: [{ role: 'user', content: directPrompt }]
        });
        return res.json({ text: msg.content[0].text.trim() });
      }

      // Kalau ada conv_id (dari dashboard), fetch conversation dulu
      if (!conv_id) return res.status(400).json({ error: 'conv_id atau prompt wajib' });

      const [msgs, convData] = await Promise.all([
        sb('conv_messages', `conversation_id=eq.${conv_id}&order=created_at.desc&limit=10`),
        sb('conversations', `id=eq.${conv_id}&select=*,customers(nama,produk)`)
      ]);

      const customer = convData[0]?.customers || {};
      const history = msgs.reverse().map(m => `${m.role === 'customer' ? 'Customer' : 'CS/AI'}: ${m.isi}`).join('\n');

      const msg = await client.messages.create({
        model: 'claude-haiku-5-5',
        max_tokens: 256,
        messages: [{
          role: 'user',
          content: `Kamu adalah CS yang sedang follow-up customer post-purchase.
Customer: ${customer.nama || 'Kak'}, Produk: ${customer.produk || '-'}

History pesan terakhir:
${history}

Buat balasan yang tepat dan natural untuk mendorong repeat order. Balas HANYA teks pesan saja.`
        }]
      });

      return res.json({ pesan: msg.content[0].text.trim() });
    }

    // ---- CS UNDELL: GET orders by token ----
    if (action === 'cs-undell-get') {
      const { token } = req.query;
      if (!token) return res.status(400).json({ error: 'Token wajib' });
      const csRows = await sb('cs_contacts', `token=eq.${token}&select=id,nama,wa_number,user_id`);
      if (!csRows.length) return res.status(401).json({ error: 'Token tidak valid' });
      const cs = csRows[0];
      const csNama = cs.nama.toLowerCase().replace(/^cs\s+/i, '').trim();
      const orders = await sb('orders',
        `user_id=eq.${cs.user_id}` +
        `&or=(fu_undell_count.gt.0,status_resi.eq.BERMASALAH)` +
        `&fu_paused=neq.true` +
        `&select=id,nama_customer,nomer_resi,ekspedisi,status_resi,cs,fu_undell_count,created_at,nomer_hp` +
        `&order=created_at.desc&limit=200`
      );
      const filtered = orders.filter(o => {
        const raw = (o.cs || '').toLowerCase().trim();
        const stripped = raw.replace(/^cs\s+/i, '').trim();
        return stripped === csNama || raw === csNama;
      });
      return res.json({ cs: { nama: cs.nama, wa_number: cs.wa_number }, orders: filtered });
    }

    // ---- CS UNDELL: POST tandai ditangani ----
    if (action === 'cs-undell-handle') {
      const { token, order_id } = body;
      if (!token || !order_id) return res.status(400).json({ error: 'Token dan order_id wajib' });
      const csRows = await sb('cs_contacts', `token=eq.${token}&select=id,nama,user_id`);
      if (!csRows.length) return res.status(401).json({ error: 'Token tidak valid' });
      const cs = csRows[0];
      const orderCheck = await sb('orders', `id=eq.${order_id}&user_id=eq.${cs.user_id}&select=id,cs`);
      if (!orderCheck.length) return res.status(403).json({ error: 'Order tidak ditemukan' });
      const csNama   = (orderCheck[0].cs || '').toLowerCase().replace(/^cs\s+/i, '').trim();
      const csTarget = cs.nama.toLowerCase().replace(/^cs\s+/i, '').trim();
      if (csNama !== csTarget) return res.status(403).json({ error: 'Bukan order kamu' });
      await sb('orders', `id=eq.${order_id}`, { method: 'PATCH', body: { fu_paused: true } });
      return res.json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch(e) {
    return res.status(500).json({ error: e.message });
  }
}
