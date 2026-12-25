-- ============================================================================
-- Kunci database CRM dari akses anon key (bug audit no. 1–2)
-- Database: Supabase CRM (yang dipakai crmaiadsy.com)
--
-- JALANKAN HANYA SETELAH:
--   1. Versi baru crmaiadsy sudah live di crmaiadsy.com, dan
--   2. Kamu sudah login ulang dan dashboard, customers, follow-up, settings
--      tampil normal (artinya halaman sudah lewat /api/db, bukan anon key).
--
-- Setelah ini, anon key tidak bisa baca/ubah tabel apa pun. Service key
-- (dipakai API Vercel dan biasanya VPS) TIDAK terpengaruh.
--
-- PERHATIAN: kalau server Baileys di VPS atau sistem lain (akuisisitracking,
-- CS input, dll) memakai ANON key ke database CRM ini, mereka akan berhenti
-- bekerja. Cek .env di VPS dulu: pastikan yang dipakai SUPABASE_SERVICE_KEY.
-- ============================================================================

-- 0) (Opsional) lihat dulu policy yang sekarang ada:
-- select schemaname, tablename, policyname, roles, cmd from pg_policies where schemaname = 'public';

-- 1) Nyalakan RLS di semua tabel public (tanpa policy = anon tidak bisa apa-apa)
do $$
declare r record;
begin
  for r in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', r.tablename);
  end loop;
end $$;

-- 2) Cabut hak anon & authenticated (jaga-jaga kalau ada policy lama yang "allow all")
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
alter default privileges in schema public revoke all on tables    from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;

-- ----------------------------------------------------------------------------
-- KALAU ADA YANG RUSAK dan perlu dibuka lagi sementara (rollback):
--   grant all on all tables    in schema public to anon, authenticated;
--   grant all on all sequences in schema public to anon, authenticated;
-- (RLS yang menyala tetap memblok anon kecuali ada policy; untuk rollback penuh:
--   do $$ declare r record; begin for r in select tablename from pg_tables where schemaname='public' loop
--   execute format('alter table public.%I disable row level security', r.tablename); end loop; end $$;)
-- ----------------------------------------------------------------------------
