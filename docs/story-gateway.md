# Story Pelanggan — yang perlu diubah di gateway Baileys (VPS)

Kode gateway (`/root/baileys-crm`, pm2 `crm-gateway`) tidak ada di repo ini, jadi
bagian ini dikerjakan langsung di VPS. Webhook CRM sudah siap menerima story.

## Kenapa perlu diubah

Story WA masuk ke Baileys sebagai pesan dengan `key.remoteJid === 'status@broadcast'`.
Kebanyakan gateway Baileys membuangnya (misal `if (isJidBroadcast(jid)) return;`,
`if (jid === 'status@broadcast') continue;`, atau lewat `shouldIgnoreJid`).
Kalau dibuang di gateway, webhook CRM tidak pernah menerimanya.

## Perubahan di handler `messages.upsert`

Untuk pesan dengan `remoteJid === 'status@broadcast'` dan `fromMe === false`,
jangan di-skip. Kirim ke webhook yang sama (`localhost:3004/webhook`) dengan bentuk
seperti pesan biasa, ditambah penanda story:

```js
{
  secret:       WEBHOOK_SECRET,
  session_id:   <session id yang sama seperti pesan biasa>,
  is_status:    true,
  participant:  msg.key.participantPn || msg.key.participant,   // JID pengirim story (pakai nomor HP kalau ada, bukan @lid)
  wa_number:    <participant di atas>,
  push_name:    msg.pushName,
  msg_id:       msg.key.id,
  message_type: 'text' | 'image' | 'video',
  message:      <teks story atau caption foto/video>,
  media_url:    <data URL base64, sama seperti gambar chat>,      // foto; video hanya kalau <= 9 MB
  timestamp:    msg.messageTimestamp,
}
```

Catatan:
- Pesan story yang kosong (reaksi, hapus story / protocolMessage) boleh dikirim,
  webhook akan membuangnya sendiri, tapi lebih hemat kalau di-skip di gateway.
- Jangan panggil `readMessages` / kirim tanda "dibaca" untuk story, supaya pelanggan
  tidak melihat nomor CS membuka story-nya (tahap 1 hanya menyimpan).
- Story hanya sampai ke nomor CS kalau pelanggan menyimpan nomor CS di kontaknya.
- Body webhook dibatasi 10 MB, jadi video besar cukup dikirim tanpa `media_url`
  (halaman Story tetap menampilkan caption dan tulisan "media tidak tersimpan").

## Sinkron VPS

`crm-server` di VPS menjalankan salinan kode `api/` sendiri, jadi setelah merge:
1. Salin `api/webhook-baileys.js` dan `api/_lib/story.js` ke `/root/baileys-crm`.
2. Ubah gateway seperti di atas.
3. Restart `crm-server` dan `crm-gateway` saja.
