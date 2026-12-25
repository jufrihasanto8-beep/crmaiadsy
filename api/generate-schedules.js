// api/generate-schedules.js
// POST { user_id, product_id?, rule_id? } → generate followup_schedule dari orders.
// Logika ada di api/_lib/schedules.js (dipakai juga oleh track-resi webhook + cron).

const { generateSchedules } = require('./_lib/schedules');
const { requireUser } = require('./_lib/auth');

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).end();

  const user_id = requireUser(req, res); // user_id dari sesi login, bukan dari body
  if (!user_id) return;
  const { product_id, rule_id } = req.body || {};

  try {
    const result = await generateSchedules({ user_id, product_id, rule_id });
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};
