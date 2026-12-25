-- Query CEK (read-only) untuk Supabase CRM — jalankan di SQL Editor, tidak mengubah data.

-- 1. Constraint di tabel customers & orders (cek UNIQUE yang bikin import gagal)
select t.relname as tabel, c.conname, pg_get_constraintdef(c.oid) as definisi
from pg_constraint c join pg_class t on t.oid = c.conrelid
where t.relnamespace = 'public'::regnamespace and t.relname in ('customers','orders','followup_schedule');

-- 2. Jumlah data per user (kalau > 1000, dulu halaman cuma menampilkan 1000 pertama)
select user_id,
  (select count(*) from orders o where o.user_id = u.user_id)            as orders,
  (select count(*) from customers c where c.user_id = u.user_id)         as customers,
  (select count(*) from followup_schedule f where f.user_id = u.user_id and f.status = 'pending') as fu_pending
from (select distinct user_id from orders) u;

-- 3. Status resi order 30 hari terakhir (banyak DIKIRIM = tracking tidak jalan)
select status_resi, count(*), max(last_tracked_at) as terakhir_dicek
from orders where created_at > now() - interval '30 days'
group by 1 order by 2 desc;

-- 4. Jadwal FU per status & rule (pending menumpuk = pengirim tidak jalan)
select rule_nama, status, count(*), min(scheduled_date), max(scheduled_date)
from followup_schedule group by 1,2 order by 1,2;
