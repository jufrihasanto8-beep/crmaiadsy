-- ============================================================================
-- Pengaman anti-dobel di database (bug audit no. 7 dan 16). Opsional tapi
-- disarankan. Kode baru sudah mencegah dobel sendiri; index ini lapis kedua.
-- Aman dijalankan kapan saja. Kalau langkah "create unique index" gagal karena
-- data dobel sudah ada, JANGAN hapus data manual: kirim hasil query cek-nya.
-- ============================================================================

-- A) Pesan WA masuk yang sama (wamid) tidak boleh tersimpan dua kali.
-- Cek dulu (harus 0 baris):
select wamid, count(*) from conv_messages where wamid is not null group by wamid having count(*) > 1 limit 20;
-- Lalu:
create unique index if not exists conv_messages_wamid_uniq
  on conv_messages (wamid) where wamid is not null;

-- B) Jadwal FU pelanggan (repeat) tidak boleh dobel per dedup_key.
-- Cek dulu (harus 0 baris):
select dedup_key, count(*) from followup_schedule_pelanggan where dedup_key is not null group by dedup_key having count(*) > 1 limit 20;
-- Lalu:
create unique index if not exists followup_schedule_pelanggan_dedup_uniq
  on followup_schedule_pelanggan (dedup_key) where dedup_key is not null;
