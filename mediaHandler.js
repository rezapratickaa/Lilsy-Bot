'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const sharp = require('sharp');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
if (ffmpegPath) ffmpeg.setFfmpegPath(ffmpegPath);

const TEMP_DIR = path.join(__dirname, 'temp');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR);

function tmpPath(ext) {
  return path.join(TEMP_DIR, `${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`);
}

function cleanup(...files) {
  for (const f of files) {
    try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch {}
  }
}

// --- Shared TikTok Downloader ---
async function downloadTikTok(url) {
  const res = await axios.get(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`, { timeout: 15000 });
  const data = res.data?.data;
  if (!data?.play) return null;

  const videoUrl = data.play;
  const tmpFile = tmpPath('.mp4');
  const writer = fs.createWriteStream(tmpFile);
  const videoRes = await axios({ url: videoUrl, responseType: 'stream', timeout: 30000 });
  await new Promise((resolve, reject) => {
    videoRes.data.pipe(writer);
    writer.on('finish', resolve);
    writer.on('error', reject);
  });

  const { size } = fs.statSync(tmpFile);
  return { videoUrl, filePath: tmpFile, size, meta: data };
}

// --- TikTok Downloader (Telegram) ---
async function handleTikTok(ctx, url) {
  let tmpFile;
  try {
    await ctx.replyWithChatAction('upload_video');
    const dl = await downloadTikTok(url);
    if (!dl) return ctx.reply('oh no gagal download videonya 😭 linknya valid ga?');
    tmpFile = dl.filePath;
    await ctx.replyWithVideo({ source: tmpFile }, { caption: 'ini videonya udah aku download in buat kamu 🎵' });
  } catch {
    await ctx.reply('aduh gagal download tiktoknya 😭 coba lagi nanti ya');
  } finally {
    cleanup(tmpFile);
  }
}

// --- Foto ke Stiker .webp ---
async function handlePhotoToSticker(ctx) {
  const tmpIn = tmpPath('.jpg');
  const tmpOut = tmpPath('.webp');
  try {
    await ctx.replyWithChatAction('upload_photo');
    const photos = ctx.message.photo;
    const fileId = photos[photos.length - 1].file_id;
    const file = await ctx.api.getFile(fileId);
    const fileUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`;

    const imgRes = await axios({ url: fileUrl, responseType: 'arraybuffer', timeout: 15000 });
    fs.writeFileSync(tmpIn, imgRes.data);

    await sharp(tmpIn)
      .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .webp()
      .toFile(tmpOut);

    await ctx.replyWithSticker({ source: tmpOut });
    cleanup(tmpIn, tmpOut);
  } catch {
    cleanup(tmpIn, tmpOut);
    await ctx.reply('gagal bikin stikernya 😅 coba foto yang lain');
  }
}

// --- Video ke Video Note atau Stiker .webm ---
async function handleVideo(ctx) {
  const caption = (ctx.message.caption || '').toLowerCase().trim();
  const isSticker = caption === 'stiker';
  const tmpIn = tmpPath('.mp4');
  const tmpOut = isSticker ? tmpPath('.webm') : tmpPath('.mp4');

  try {
    await ctx.replyWithChatAction(isSticker ? 'upload_document' : 'upload_video');
    const fileId = ctx.message.video.file_id;
    const file = await ctx.api.getFile(fileId);
    const fileUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`;

    const videoRes = await axios({ url: fileUrl, responseType: 'stream', timeout: 30000 });
    const writer = fs.createWriteStream(tmpIn);
    await new Promise((resolve, reject) => {
      videoRes.data.pipe(writer);
      writer.on('finish', resolve);
      writer.on('error', reject);
    });

    await new Promise((resolve, reject) => {
      let cmd = ffmpeg(tmpIn);
      if (isSticker) {
        // Stiker bergerak: VP9, 512x512, maks 3 detik, tanpa suara
        cmd.outputOptions([
          '-t', '3',
          '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2',
          '-c:v', 'libvpx-vp9',
          '-b:v', '400k',
          '-an',
          '-f', 'webm',
        ]);
      } else {
        // Video note: 1:1, 384x384, maks 15 detik, pertahankan audio
        cmd.outputOptions([
          '-t', '15',
          '-vf', 'crop=min(iw\\,ih):min(iw\\,ih),scale=384:384',
          '-c:v', 'libx264',
          '-c:a', 'aac',
          '-movflags', '+faststart',
        ]);
      }
      cmd.save(tmpOut).on('end', resolve).on('error', reject);
    });

    if (isSticker) {
      await ctx.replyWithSticker({ source: tmpOut });
    } else {
      await ctx.replyWithVideoNote({ source: tmpOut });
    }
    cleanup(tmpIn, tmpOut);
  } catch (e) {
    cleanup(tmpIn, tmpOut);
    await ctx.reply('aduh gagal prosesnya 😭 coba videonya lebih kecil ya');
  }
}

module.exports = { downloadTikTok, cleanup, tmpPath, handleTikTok, handlePhotoToSticker, handleVideo };
