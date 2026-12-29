-- ============================================================================
-- Rincian repeat order untuk recap closing ke grup WA (format Botwa)
-- Disimpan saat pelanggan konfirmasi order: harga, ongkir, potongan ongkir,
-- fee COD, kurir, alamat + wilayah, keluhan. Dipakai lagi saat transfer di-ACC
-- di QC Transfer supaya angka recap sama dengan yang dikonfirmasi pelanggan.
-- Boleh dijalankan SEBELUM atau SESUDAH merge. Sebelum ada, recap saat ACC
-- dihitung ulang dari order terakhir pelanggan. Aman dijalankan ulang.
-- ============================================================================
alter table public.repeat_orders
  add column if not exists rincian jsonb;
