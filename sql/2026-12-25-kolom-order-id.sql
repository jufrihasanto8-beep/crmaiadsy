-- ============================================================================
-- Jadwal FU menempel ke order-nya sendiri (kolom order_id)
-- Boleh dijalankan SEBELUM atau SESUDAH merge. Kode baru mendeteksi kolom ini
-- sendiri: sebelum ada, jadwal tetap jalan pakai id order di dedup_key.
-- Aman dijalankan ulang.
-- ============================================================================
begin;

-- 1) Kolom order_id, tipenya disamakan dengan orders.id (uuid / bigint)
do $$
declare t text;
begin
  select format_type(a.atttypid, a.atttypmod) into t
  from pg_attribute a
  where a.attrelid = 'public.orders'::regclass and a.attname = 'id';

  execute format('alter table public.followup_schedule add column if not exists order_id %s references public.orders(id) on delete set null', t);
  execute format('alter table public.followup_schedule_pelanggan add column if not exists order_id %s references public.orders(id) on delete set null', t);
end $$;

create index if not exists followup_schedule_order_id_idx           on public.followup_schedule (order_id);
create index if not exists followup_schedule_pelanggan_order_id_idx on public.followup_schedule_pelanggan (order_id);

-- 2) Isi order_id jadwal lama dari dedup_key "<customer>:<rule>:<produk>:o:<order_id>"
update public.followup_schedule s
set order_id = o.id
from public.orders o
where s.order_id is null
  and s.dedup_key like '%:o:%'
  and o.id::text = split_part(s.dedup_key, ':o:', 2);

-- 3) Jadwal pelanggan: id di dedup_key = repeat_orders.id → order dengan resi yang sama
update public.followup_schedule_pelanggan s
set order_id = o.id
from public.repeat_orders r
join public.orders o on o.nomer_resi = r.nomer_resi and o.user_id = r.user_id
where s.order_id is null
  and s.dedup_key like '%:o:%'
  and r.id::text = split_part(s.dedup_key, ':o:', 2)
  and r.nomer_resi is not null;

commit;

-- Cek hasil (opsional):
-- select count(*) filter (where order_id is not null) as terisi, count(*) as total from public.followup_schedule;
