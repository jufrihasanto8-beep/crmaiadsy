-- ============================================================================
-- Story Pelanggan (tahap 1: LIHAT saja, belum ada balasan)
-- - Tabel story_pelanggan: story WA (status@broadcast) dari pelanggan yang ada di CRM
-- - Bucket PRIVAT "story-media" untuk foto/video story (dibuka lewat link sementara
--   dari /api/story, hanya untuk pemilik toko)
-- Boleh dijalankan SEBELUM atau SESUDAH merge. Sebelum SQL ini jalan, webhook
-- tetap jalan normal; story saja yang belum tersimpan.
-- Aman dijalankan ulang.
-- ============================================================================
begin;

create table if not exists public.story_pelanggan (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null,
  product_id   uuid,                                   -- produk dari nomor CS yang melihat story
  customer_id  uuid references public.customers(id) on delete set null,
  wa_number    text not null,                          -- nomor pelanggan (62xx) atau LID
  push_name    text,
  session_id   text,                                   -- session WA CS yang menerima story
  wamid        text,                                   -- id pesan WA (anti dobel)
  tipe         text not null default 'text',           -- text | image | video
  caption      text,                                   -- teks story / caption foto-video
  media_path   text,                                   -- path di bucket story-media
  media_mime   text,
  media_size   integer,
  posted_at    timestamptz,                            -- waktu story diunggah pelanggan (dari WA)
  dilihat_at   timestamptz,                            -- kapan dibuka di halaman Story
  created_at   timestamptz not null default now()
);

do $$ begin
  alter table public.story_pelanggan
    add constraint story_pelanggan_tipe_chk check (tipe in ('text','image','video'));
exception when duplicate_object then null;
end $$;

create unique index if not exists story_pelanggan_user_wamid_uq
  on public.story_pelanggan (user_id, wamid) where wamid is not null;
create index if not exists story_pelanggan_user_created_idx
  on public.story_pelanggan (user_id, created_at desc);
create index if not exists story_pelanggan_customer_idx
  on public.story_pelanggan (customer_id);

-- Hanya server (service key) yang baca/tulis. Browser lewat /api/story.
alter table public.story_pelanggan enable row level security;

-- Bucket privat untuk media story
insert into storage.buckets (id, name, public)
values ('story-media', 'story-media', false)
on conflict (id) do update set public = false;

commit;
