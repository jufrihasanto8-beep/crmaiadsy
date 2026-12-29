-- ============================================================================
-- QC Transfer untuk repeat order yang bayar Transfer
-- - Kolom status QC + bukti di repeat_orders
-- - Bucket PRIVAT "bukti-tf" untuk foto bukti (dibuka lewat link sementara dari
--   /api/qc-transfer, hanya untuk pemilik order)
-- Boleh dijalankan SEBELUM atau SESUDAH merge. Sebelum SQL ini jalan, kode baru
-- tetap menyimpan repeat order seperti biasa; bagian QC-nya saja yang belum aktif.
-- Aman dijalankan ulang.
-- ============================================================================
begin;

alter table public.repeat_orders
  add column if not exists qc_status  text,         -- menunggu_bukti | perlu_cek | acc | ditolak (null = bukan transfer / order lama)
  add column if not exists bukti_path text,         -- path di bucket bukti-tf: <user_id>/<repeat_order_id>_<ts>.<ext>
  add column if not exists bukti_info jsonb,        -- nominal, bank, tanggal_tf, nama_pengirim, nominal_cocok, riwayat[]
  add column if not exists bukti_at   timestamptz,  -- kapan bukti terakhir masuk
  add column if not exists qc_at      timestamptz,  -- kapan di-ACC / ditolak
  add column if not exists qc_catatan text;         -- alasan tolak / catatan ACC

do $$ begin
  alter table public.repeat_orders
    add constraint repeat_orders_qc_status_chk
    check (qc_status is null or qc_status in ('menunggu_bukti','perlu_cek','acc','ditolak'));
exception when duplicate_object then null;
end $$;

create index if not exists repeat_orders_user_qc_idx on public.repeat_orders (user_id, qc_status);

-- Repeat order transfer yang masih pending → masuk antrian "menunggu bukti"
update public.repeat_orders
set qc_status = 'menunggu_bukti'
where qc_status is null
  and bayar = 'transfer'
  and status = 'pending';

-- Bucket privat untuk foto bukti TF (tidak bisa dibuka publik)
insert into storage.buckets (id, name, public)
values ('bukti-tf', 'bukti-tf', false)
on conflict (id) do update set public = false;

commit;
