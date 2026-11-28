'use strict';

require('dotenv').config();
const fs = require('fs');
const axios = require('axios');
const { Bot, InlineKeyboard, InputFile } = require('grammy');

const {
  initDb,
  getState, setState,
  getActivePersona, getHistory, saveMessage,
  countUserMessages,
  getAllPersonas, addPersona, deletePersona,
  rawRun,
} = require('./database');

const {
  delay,
  typingDelay,
  splitBubbles,
  extractMediaTags,
  resolveMediaAttachments,
  generateAIResponse,
  extractAndSaveFacts,
  scheduleProactive,
} = require('./ai');

const { handleTikTok, handlePhotoToSticker, handleVideo, cleanup, tmpPath } = require('./mediaHandler');
const { extractFromUrl, processVideoToVoiceClips } = require('./voiceExtractor');
const { handleAddPhoto, formatMediaStats } = require('./photoHandler');

const OWNER_ID = parseInt(process.env.YOUR_TELEGRAM_ID, 10);
const bot = new Bot(process.env.TELEGRAM_BOT_TOKEN);

// Kirim balasan multi-bubble (maks 4) + lampiran VN/Foto jika ada tag [SEND_VN:...] / [SEND_PHOTO:...]
async function sendBubbles(text, chatId, extraMedia = {}) {
  const { cleanText, vnCategories, photoCategories } = extractMediaTags(text);
  const persona = getActivePersona(chatId);

  for (const bubble of splitBubbles(cleanText)) {
    await bot.api.sendChatAction(chatId, 'typing');
    await delay(typingDelay(bubble));
    await bot.api.sendMessage(chatId, bubble);
    saveMessage(chatId, persona.id, 'assistant', bubble);
  }

  const allVn = [...vnCategories, ...(extraMedia.vnCategories || [])];
  const allPhotos = [...photoCategories, ...(extraMedia.photoCategories || [])];
  for (const item of resolveMediaAttachments(persona.id, allVn, allPhotos)) {
    try {
      if (item.type === 'voice') {
        await bot.api.sendChatAction(chatId, 'record_voice');
        await bot.api.sendVoice(chatId, new InputFile(item.filePath));
      } else {
        await bot.api.sendChatAction(chatId, 'upload_photo');
        await bot.api.sendPhoto(chatId, new InputFile(item.filePath));
      }
    } catch (e) {
      console.error('Send media error:', e.message);
    }
  }
}

function formatExtractReport(clips) {
  if (!clips.length) return 'Tidak ada ucapan yang cocok dijadikan VN dari video ini.';
  const lines = clips.map((c, i) => `${i + 1}. [${c.category}] (${c.start}s–${c.end}s): "${c.transcript}"`);
  return `✅ Berhasil ekstrak ${clips.length} Voice Note:\n\n${lines.join('\n')}`;
}

// --- Middleware: guard owner ---
bot.use(async (ctx, next) => {
  if (ctx.from && ctx.from.id !== OWNER_ID) return;
  await next();
});

// --- Commands ---
bot.command('start', async ctx => {
  await ctx.reply('haiii aku Lily 👋\nKetik apa aja buat ngobrol, atau pakai /persona buat ganti karakter~');
});

bot.command('persona', async ctx => {
  const personas = getAllPersonas();
  const keyboard = new InlineKeyboard();
  personas.forEach(p => keyboard.text(p.name, `switch_persona:${p.id}`).row());
  await ctx.reply('Pilih karakter:', { reply_markup: keyboard });
});

bot.callbackQuery(/^switch_persona:(.+)$/, async ctx => {
  const personaId = ctx.match[1];
  const chatId = ctx.chat.id;
  setState(chatId, { active_persona: personaId });
  const persona = getAllPersonas().find(p => p.id === personaId);
  await ctx.answerCallbackQuery({ text: `Karakter diganti ke ${persona?.name || personaId}` });
  await ctx.editMessageText(`✅ Aktif: ${persona?.name || personaId}`);
});

bot.command('reset', async ctx => {
  const chatId = ctx.chat.id;
  const persona = getActivePersona(chatId);
  rawRun('DELETE FROM messages WHERE chat_id = ? AND persona_id = ?', [chatId, persona.id]);
  await ctx.reply('Riwayat obrolan udah dihapus~');
});

bot.command('addpersona', async ctx => {
  const chatId = ctx.chat.id;
  setState(chatId, { add_persona_step: 'id', add_persona_data: '{}' });
  await ctx.reply('Oke kita tambah karakter baru!\n\nLangkah 1/3: Ketik ID unik karakter (huruf kecil, tanpa spasi, contoh: ella):');
});

bot.command('delpersona', async ctx => {
  const personas = getAllPersonas().filter(p => p.id !== 'lily');
  if (!personas.length) return ctx.reply('Tidak ada persona tambahan yang bisa dihapus.');
  const keyboard = new InlineKeyboard();
  personas.forEach(p => keyboard.text(`🗑 ${p.name}`, `del_persona:${p.id}`).row());
  await ctx.reply('Pilih persona yang ingin dihapus:', { reply_markup: keyboard });
});

bot.callbackQuery(/^del_persona:(.+)$/, async ctx => {
  const personaId = ctx.match[1];
  try {
    deletePersona(personaId);
    await ctx.answerCallbackQuery({ text: 'Persona dihapus!' });
    await ctx.editMessageText(`✅ Persona ${personaId} berhasil dihapus.`);
  } catch (e) {
    await ctx.answerCallbackQuery({ text: e.message, show_alert: true });
  }
});

// Ekstrak VN otomatis dari link TikTok atau YouTube: /addvn <url>
bot.command('addvn', async ctx => {
  const chatId = ctx.chat.id;
  const urlMatch = (ctx.match || '').trim().match(/https?:\/\/[^\s]+/);
  if (!urlMatch) return ctx.reply('Kirim format: /addvn <link_tiktok_atau_youtube>\nAtau kirim video dengan caption /addvn');

  const persona = getActivePersona(chatId);
  await ctx.reply('⏳ Lagi download & ekstrak ucapan jadi VN...');
  try {
    const clips = await extractFromUrl(urlMatch[0], persona.id);
    await ctx.reply(formatExtractReport(clips));
  } catch (e) {
    console.error('addvn error:', e.message);
    await ctx.reply(`Gagal ekstrak VN: ${e.message}`);
  }
});

// Cek stok VN dan Foto di database
bot.command('listmedia', async ctx => {
  const persona = getActivePersona(ctx.chat.id);
  await ctx.reply(formatMediaStats(persona.id, persona.name));
});

// --- Handler pesan teks utama ---
bot.on('message:text', async ctx => {
  const chatId = ctx.chat.id;
  const text = ctx.message.text;
  const state = getState(chatId);

  // Cek session /addpersona
  if (state.add_persona_step) {
    const data = JSON.parse(state.add_persona_data || '{}');

    if (state.add_persona_step === 'id') {
      const id = text.trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (!id) return ctx.reply('ID tidak valid. Coba lagi (huruf kecil, tanpa spasi):');
      data.id = id;
      setState(chatId, { add_persona_step: 'name', add_persona_data: JSON.stringify(data) });
      return ctx.reply('Langkah 2/3: Ketik nama tampilan karakter (contoh: Ella JKT48):');
    }

    if (state.add_persona_step === 'name') {
      data.name = text.trim();
      setState(chatId, { add_persona_step: 'prompt', add_persona_data: JSON.stringify(data) });
      return ctx.reply('Langkah 3/3: Ketik deskripsi sifat, gaya ketik, panggilan, dan 2–3 contoh dialog untuk karakter ini:');
    }

    if (state.add_persona_step === 'prompt') {
      data.prompt = text.trim();
      try {
        addPersona(data.id, data.name, data.prompt);
        setState(chatId, { active_persona: data.id, add_persona_step: null, add_persona_data: '{}' });
        return ctx.reply(`✅ Karakter ${data.name} berhasil ditambahkan dan sekarang aktif!`);
      } catch (e) {
        setState(chatId, { add_persona_step: null, add_persona_data: '{}' });
        return ctx.reply(`Gagal menyimpan persona: ${e.message}`);
      }
    }
  }

  // Auto-reaction (25% chance)
  if (Math.random() < 0.25) {
    try {
      const emojis = ['❤️', '😂', '🥺', '👍'];
      await ctx.react(emojis[Math.floor(Math.random() * emojis.length)]);
    } catch {}
  }

  // Update state: reset unanswered_count & catat last_user_msg_at untuk semua pesan user
  setState(chatId, {
    last_user_msg_at: Math.floor(Date.now() / 1000),
    unanswered_count: 0,
  });

  // TikTok URL detection
  if (text.includes('tiktok.com')) {
    const urlMatch = text.match(/https?:\/\/[^\s]+tiktok\.com[^\s]*/);
    if (urlMatch) return handleTikTok(ctx, urlMatch[0]);
  }

  const persona = getActivePersona(chatId);
  saveMessage(chatId, persona.id, 'user', text);

  // Background fact extraction setiap 10 pesan user
  const count = countUserMessages(chatId, persona.id);
  if (count > 0 && count % 10 === 0) {
    const history = getHistory(chatId, persona.id, 20);
    setImmediate(() => extractAndSaveFacts(chatId, history));
  }

  try {
    const reply = await generateAIResponse(chatId);
    await sendBubbles(reply, chatId);
  } catch (e) {
    console.error('AI error:', e.message);
    await ctx.reply('aduh lagi ada gangguan sebentar, bentar ya 🙏');
  }
});

// --- Handler foto (/addfoto ke bank foto, atau foto biasa -> stiker) ---
bot.on('message:photo', async ctx => {
  const chatId = ctx.chat.id;
  setState(chatId, { last_user_msg_at: Math.floor(Date.now() / 1000), unanswered_count: 0 });

  const caption = (ctx.message.caption || '').trim();
  if (/^\/addfoto\b/i.test(caption)) {
    const persona = getActivePersona(chatId);
    return handleAddPhoto(ctx, persona.id);
  }

  if (Math.random() < 0.25) {
    try {
      const emojis = ['❤️', '😂', '🥺', '👍'];
      await ctx.react(emojis[Math.floor(Math.random() * emojis.length)]);
    } catch {}
  }

  await handlePhotoToSticker(ctx);
});

// --- Handler video (/addvn ekstrak VN, atau video biasa -> video note / stiker) ---
bot.on('message:video', async ctx => {
  const chatId = ctx.chat.id;
  setState(chatId, { last_user_msg_at: Math.floor(Date.now() / 1000), unanswered_count: 0 });

  const caption = (ctx.message.caption || '').trim();
  if (/^\/addvn\b/i.test(caption)) {
    const tmpIn = tmpPath('.mp4');
    try {
      await ctx.reply('⏳ Lagi ekstrak audio & potong VN dari video...');
      const file = await ctx.api.getFile(ctx.message.video.file_id);
      const fileUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`;
      const videoRes = await axios({ url: fileUrl, responseType: 'stream', timeout: 30000 });
      const writer = fs.createWriteStream(tmpIn);
      await new Promise((resolve, reject) => {
        videoRes.data.pipe(writer);
        writer.on('finish', resolve);
        writer.on('error', reject);
      });
      const persona = getActivePersona(chatId);
      const clips = await processVideoToVoiceClips(tmpIn, persona.id);
      return await ctx.reply(formatExtractReport(clips));
    } catch (e) {
      console.error('addvn video error:', e.message);
      return await ctx.reply(`Gagal ekstrak VN dari video: ${e.message}`);
    } finally {
      cleanup(tmpIn);
    }
  }

  await handleVideo(ctx);
});

// --- Handler voice note ---
bot.on('message:voice', async ctx => {
  const chatId = ctx.chat.id;
  setState(chatId, { last_user_msg_at: Math.floor(Date.now() / 1000), unanswered_count: 0 });
  const replies = [
    'aduh aku lagi di tempat rame banget||ga bisa denger voice note sekarang||ketik aja ya biar aku bisa baca 😅',
    'wait aku lagi latihan nih||ga sempet denger voicenya||ketik aja dulu ya 🙏',
    'oh no aku kurang bisa denger sekarang||ketik aja ya kamu, nanti aku baca 😊',
  ];
  const picked = replies[Math.floor(Math.random() * replies.length)];
  await sendBubbles(picked, chatId);
});

// --- Proactive Messaging ---
scheduleProactive(OWNER_ID, (text, extraMedia) => sendBubbles(text, OWNER_ID, extraMedia));

bot.catch(err => {
  console.error('Bot error:', err.message);
});

// --- Start bot ---
initDb().then(() => {
  bot.start({ onStart: () => console.log('Lilsy bot is running 🌸') });
}).catch(err => {
  console.error('Gagal init database:', err);
  process.exit(1);
});
