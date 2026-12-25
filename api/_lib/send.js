/**
 * Send WA message via Baileys gateway (CRM version — tanpa group-fail-log)
 */

const { fetchWithTimeout } = require('./helpers');

const BAILEYS_URL    = process.env.BAILEYS_URL;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

/* ── KIRIM WA via Baileys server ──────────────────────────── */
// Note: VPS Baileys sudah handle typing indicator + humanDelay built-in di sendMessage()
async function sendWA(sessionId, waNumber, message, isOutbound = false, imageUrl = null, caption = null) {
  if (!BAILEYS_URL) throw new Error('BAILEYS_URL belum diset');
  const res = await fetchWithTimeout(`${BAILEYS_URL}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: WEBHOOK_SECRET,
      session_id: sessionId,
      wa_number: waNumber,
      message: imageUrl ? undefined : (message || ''),
      is_outbound: isOutbound,
      image_url: imageUrl || undefined,
      caption: caption || undefined,
    }),
  }, 30000);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Baileys send error: ${errText}`);
  }
  return res.json();
}

module.exports = { sendWA };
