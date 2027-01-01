-- ============================================================================
-- Story Pelanggan: saklar "tandai dilihat" per produk
-- true (default) = nomor CS muncul di daftar yang nonton story pelanggan CRM
--                  (dikirim gateway setelah jeda acak 20 detik - 3 menit)
-- false          = story cuma disimpan, nomor CS tidak kelihatan nonton
-- Hanya berlaku untuk pelanggan yang ada di CRM. Aman dijalankan ulang.
-- ============================================================================
alter table public.products
  add column if not exists story_tandai_dilihat boolean not null default true;
