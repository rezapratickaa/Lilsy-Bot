# Lilsy Bot 🌸

Bot roleplay AI (**Hillary Abigail / Lily JKT48 Gen 12**) untuk **Telegram** dan **Discord** berbasis Node.js (CommonJS), OpenRouter, dan SQLite (`sql.js`). Dilengkapi multi-bubble chat (`||`), memori jangka panjang, cron proaktif, bank foto, auto-clipper Voice Note (TikTok/YouTube), serta utilitas media otomatis.

---

## 📁 Struktur File

| File | Fungsi |
|---|---|
| `index.js` | Bot Telegram (`grammy`) — handler pesan, command, media, dan cron proaktif |
| `discord.js` | Adapter Discord (`discord.js` v14) — DM & channel server, button switcher, TikTok, VN/Foto, dan cron DM |
| `ai.js` | Engine OpenRouter (`:free` fallback + retry), prompt builder, parser tag `[SEND_VN]`/`[SEND_PHOTO]`, ekstraksi fakta, dan cron scheduler |
| `database.js` | SQLite via `sql.js` (`bot.db`) — tabel `personas`, `state`, `messages`, `user_facts`, `persona_lore`, `voice_clips`, `photo_bank` |
| `mediaHandler.js` | Downloader TikTok (`tikwm.com`), foto → stiker `.webp` (`sharp`), video → Video Note / stiker `.webm` (`ffmpeg-static`) |
| `voiceExtractor.js` | Auto-clipper VN `.ogg` (`libopus`) dari TikTok, YouTube (`yt-dlp` + transkrip/Groq Whisper), atau upload video langsung |
| `photoHandler.js` | Pengelola bank foto (`media/photos/`) dan statistik stok media |
| `syncLore.js` | CLI standalone untuk merangkum transkrip YouTube ke tabel `persona_lore` |

---

## 🛠️ Persyaratan & Instalasi

### 1. Prasyarat
- **Node.js** (disarankan v18+)
- **Python 3** + **`yt-dlp`** (diperlukan untuk fitur ekstrak VN dari link YouTube):
  ```bash
  python -m pip install -U yt-dlp
  ```
  > `ffmpeg` sudah dibundel otomatis melalui paket `ffmpeg-static`, tidak perlu instalasi FFmpeg manual di OS.

### 2. Install Dependensi Node.js
```bash
git clone https://github.com/rezapratickaa/Lilsy-Bot.git
cd Lilsy-Bot
npm install
```

### 3. Konfigurasi `.env`
Buat file `.env` di root proyek:
```env
TELEGRAM_BOT_TOKEN=isi_token_dari_botfather
OPENROUTER_API_KEY=sk-or-v1-isi_api_key_openrouter
YOUR_TELEGRAM_ID=isi_telegram_user_id_angka

DISCORD_BOT_TOKEN=isi_token_bot_discord
YOUR_DISCORD_ID=isi_discord_user_id_angka_17_20_digit

# Opsional: untuk transkripsi audio akurat via Groq Whisper (whisper-large-v3)
GROQ_API_KEY=gsk_isi_api_key_groq
```

**Catatan khusus Discord:**
1. Buka [Discord Developer Portal](https://discord.com/developers/applications) → pilih aplikasi bot → tab **Bot** → aktifkan **MESSAGE CONTENT INTENT**.
2. `YOUR_DISCORD_ID` wajib berupa **User ID angka (Snowflake)** (aktifkan *Developer Mode* di Discord → klik kanan profil → *Copy User ID*), bukan username.
3. Undang bot ke minimal **1 server yang sama** dengan akunmu agar DM proaktif dan chat DM berjalan tanpa error `50007`.

---

## 🚀 Cara Menjalankan

Jalankan masing-masing platform di terminal terpisah (keduanya berbagi `bot.db` secara sinkron):

```bash
# Menjalankan bot Telegram
node index.js

# Menjalankan bot Discord
node discord.js
```

Untuk menambah lore Lily dari video YouTube (CLI):
```bash
node syncLore.js <VIDEO_ID>
```

---

## 💬 Daftar Command & Fitur

### Telegram (`index.js`)
| Command / Aksi | Fungsi |
|---|---|
| `/start` | Sapaan awal bot |
| `/persona` | Pilih karakter aktif lewat Inline Keyboard |
| `/addpersona` | Tambah karakter baru bertahap (ID, nama, deskripsi + contoh dialog) |
| `/delpersona` | Hapus persona tambahan (`lily` dilindungi) |
| `/reset` | Hapus riwayat obrolan karakter aktif |
| `/addvn <url_tiktok_atau_youtube>` | Unduh, transkrip, klasifikasi AI, dan potong jadi VN `.ogg` |
| Video dengan caption `/addvn` | Ekstrak VN `.ogg` dari video yang dikirim langsung |
| Foto dengan caption `/addfoto <kategori> [ket]` | Simpan foto ke bank (`pagi`, `makan`, `latihan`, `pap`, `random`) |
| `/listmedia` | Lihat jumlah stok VN dan Foto per kategori |
| Kirim link `tiktok.com` | Unduh video tanpa watermark otomatis |
| Kirim foto biasa | Konversi otomatis ke stiker statis `.webp` (`512x512`) |
| Kirim video tanpa caption | Potong maks 15 detik → Video Note bulat `384x384` bersuara |
| Kirim video dengan caption `stiker` | Potong maks 3 detik → stiker bergerak `.webm` VP9 tanpa suara |

### Discord (`discord.js`)
| Command / Aksi | Fungsi |
|---|---|
| `!persona` | Pilih karakter aktif lewat tombol interaktif |
| `!reset` | Hapus riwayat obrolan karakter aktif |
| `!listmedia` | Lihat jumlah stok VN dan Foto per kategori |
| `!addvn <url_tiktok_atau_youtube>` | Ekstrak VN `.ogg` dari link TikTok atau YouTube |
| Upload video dengan pesan `!addvn` / `/addvn` | Ekstrak VN `.ogg` dari file video yang diunggah |
| Upload gambar dengan pesan `!addfoto <kategori> [ket]` | Simpan foto ke bank (`pagi`, `makan`, `latihan`, `pap`, `random`) |
| Kirim link `tiktok.com` | Unduh & kirim sebagai attachment MP4 (otomatis fallback link jika > 10 MB) |

---

## ⏰ Fitur Otomatis (Berlaku di Telegram & Discord)
- **Akses Terkunci:** Bot hanya merespons `YOUR_TELEGRAM_ID` / `YOUR_DISCORD_ID`.
- **Humanized Multi-Bubble (`||`):** Balasan dipecah maksimal 4 pesan pendek dengan simulasi *typing* dinamis dan peluang 25% auto-reaction emoji (`❤️`, `😂`, `🥺`, `👍`).
- **Long-Term Memory:** Setiap 10 pesan user, fakta penting diekstrak ke tabel `user_facts` dan diinjeksi ke prompt.
- **Smart Photo & VN Tags:** AI otomatis menyisipkan tag `[SEND_VN:...]` / `[SEND_PHOTO:...]` hanya jika stok tersedia di database (`ORDER BY last_used ASC, RANDOM() LIMIT 1`).
- **Proactive Cron Scheduler (`Asia/Jakarta`):**
  - `06:30` WIB (+ delay acak 0–60 menit): Sapaan pagi (+ peluang 50% melampirkan VN/Foto).
  - `22:00` WIB (+ delay acak 0–75 menit): Pengingat tidur (+ peluang 50% melampirkan VN/Foto).
  - `10:00–20:00` WIB (cek tiap jam): Peluang 35% menyapa dengan topik random jika user idle > 2.5 jam.
  - **Anti-Spam Guard:** Berhenti mengirim chat proaktif setelah `unanswered_count >= 2` hingga user membalas.
