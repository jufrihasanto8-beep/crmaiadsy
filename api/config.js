// api/config.js — konfigurasi untuk halaman (tanpa rahasia).
// Database diakses lewat /api/db (wajib login), bukan langsung ke Supabase,
// jadi anon key tidak lagi dibagikan ke browser.
export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    url:               '/api/db',
    supabase_url:      '/api/db',
    key:               'via-proxy',
    anon_key:          'via-proxy',
    supabase_anon_key: 'via-proxy',
  });
}
