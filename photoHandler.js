'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { savePhoto, getMediaStats } = require('./database');

const PHOTOS_DIR = path.join(__dirname, 'media', 'photos');
if (!fs.existsSync(PHOTOS_DIR)) fs.mkdirSync(PHOTOS_DIR, { recursive: true });

const VALID_PHOTO_CATEGORIES = new Set(['pagi', 'makan', 'latihan', 'pap', 'random']);

function parsePhotoCaption(caption) {
  const parts = (caption || '').trim().replace(/^[!/]addfoto\s*/i, '').trim().split(/\s+/).filter(Boolean);
  const rawCat = (parts[0] || 'random').toLowerCase();
  const category = VALID_PHOTO_CATEGORIES.has(rawCat) ? rawCat : 'random';
  const captionHint = VALID_PHOTO_CATEGORIES.has(rawCat) ? parts.slice(1).join(' ') : parts.join(' ');
  return { category, captionHint };
}

// Helper bersama untuk Telegram & Discord: unduh URL foto -> simpan ke media/photos & photo_bank
async function savePhotoFromUrl(fileUrl, personaId, captionText) {
  const { category, captionHint } = parsePhotoCaption(captionText);
  const imgRes = await axios({ url: fileUrl, responseType: 'arraybuffer', timeout: 15000 });
  const filename = `photo_${Date.now()}.jpg`;
  const absOut = path.join(PHOTOS_DIR, filename);
  const relOut = path.join('media', 'photos', filename);

  fs.writeFileSync(absOut, imgRes.data);
  savePhoto(personaId, category, captionHint, relOut);
  const note = captionHint ? ` (${captionHint})` : '';
  return `✅ Foto disimpan ke bank [${category}]${note}`;
}

// Simpan foto dari Telegram dengan caption `/addfoto <kategori> [keterangan]`
async function handleAddPhoto(ctx, personaId) {
  try {
    const photos = ctx.message.photo;
    const fileId = photos[photos.length - 1].file_id;
    const file = await ctx.api.getFile(fileId);
    const fileUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
    const msg = await savePhotoFromUrl(fileUrl, personaId, ctx.message.caption);
    await ctx.reply(msg);
  } catch (e) {
    console.error('Add photo error:', e.message);
    await ctx.reply('aduh gagal nyimpen fotonya 😭 coba kirim ulang ya');
  }
}

// Format stok VN dan Foto per kategori untuk /listmedia & !listmedia
function formatMediaStats(personaId, personaName) {
  const { vn, photos } = getMediaStats(personaId);
  const vnText = vn.length ? vn.map(r => `• ${r.category}: ${r.count}`).join('\n') : '• (kosong)';
  const photoText = photos.length ? photos.map(r => `• ${r.category}: ${r.count}`).join('\n') : '• (kosong)';
  return `📦 Stok Media (${personaName})\n\n🎙 Voice Notes:\n${vnText}\n\n📸 Photos:\n${photoText}`;
}

module.exports = { savePhotoFromUrl, handleAddPhoto, formatMediaStats };
