-- ============================================================================
-- Rapikan nomor HP lama ke satu format: 62xxxxxxxx (hanya angka)
-- Jalankan SESUDAH merge (supaya data baru dari TikTok sudah ikut format 62).
-- Aman dijalankan ulang. Nomor LID WhatsApp (bukan nomor HP) tidak diubah.
-- ============================================================================
begin;

create or replace function pg_temp.norm_hp(p text) returns text
language sql immutable as $$
  with d  as (select regexp_replace(split_part(coalesce(p, ''), '@', 1), '\D', '', 'g') as raw),
       n1 as (select raw, case when raw like '00%' then substr(raw, 3) else raw end as n from d),
       n2 as (select raw,
                     case when n like '0%'  then '62' || substr(n, 2)
                          when n like '62%' then n
                          else '62' || n end as n
              from n1)
  select case when raw = '' then p
              when length(n) > 14 then raw   -- LID WhatsApp
              else n end
  from n2;
$$;

-- 1) Orders (tidak ada aturan unik di nomor → langsung)
update public.orders
set nomer_hp = pg_temp.norm_hp(nomer_hp)
where nomer_hp is not null and nomer_hp <> pg_temp.norm_hp(nomer_hp);

-- 2) Repeat order & TikTok
update public.repeat_orders
set customer_phone = pg_temp.norm_hp(customer_phone)
where customer_phone is not null and customer_phone <> pg_temp.norm_hp(customer_phone);

update public.tiktok_orders
set nomer_hp = pg_temp.norm_hp(nomer_hp)
where nomer_hp is not null and nomer_hp <> pg_temp.norm_hp(nomer_hp);

-- 3) Customers (1 nomor per akun). Hanya diubah kalau nomor 62-nya belum dipakai
--    customer lain di akun yang sama; yang bentrok TIDAK diubah (lihat query cek di bawah).
with kandidat as (
  select id, user_id, pg_temp.norm_hp(wa_number) as n,
         row_number() over (partition by user_id, pg_temp.norm_hp(wa_number) order by created_at, id) as rn
  from public.customers
  where wa_number is not null and wa_number <> pg_temp.norm_hp(wa_number)
)
update public.customers c
set wa_number = k.n
from kandidat k
where c.id = k.id
  and k.rn = 1
  and not exists (
    select 1 from public.customers c2
    where c2.user_id = k.user_id and c2.wa_number = k.n
  );

commit;

-- 4) CEK: customer yang masih dobel (satu orang tercatat 2x dengan format nomor beda).
--    Kalau keluar baris, JANGAN hapus manual — kirim hasilnya ke Claude untuk digabung
--    dengan aman (percakapan & jadwalnya ikut dipindah).
select user_id,
       pg_temp.norm_hp(wa_number) as nomor,
       count(*)                   as jumlah,
       array_agg(id)              as customer_ids,
       array_agg(wa_number)       as format_tersimpan
from public.customers
group by 1, 2
having count(*) > 1
limit 50;
