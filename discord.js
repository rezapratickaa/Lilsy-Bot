'use strict';

require('dotenv').config();
const {
  Client,
  GatewayIntentBits,
  Partials,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
  Events,
} = require('discord.js');

const {
  initDb,
  setState,
  getActivePersona, getHistory, saveMessage,
  countUserMessages,
  getAllPersonas,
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

const { downloadTikTok, cleanup, tmpPath } = require('./mediaHandler');
const { extractFromUrl, processVideoToVoiceClips } = require('./voiceExtractor');
const { savePhotoFromUrl, formatMediaStats } = require('./photoHandler');
const axios = require('axios');
const fs = require('fs');

const DISCORD_TOKEN = (process.env.DISCORD_BOT_TOKEN || '').trim();
const OWNER_ID = (process.env.YOUR_DISCORD_ID || '').trim();
// Prefix 'dc:' menjaga ID tersimpan sebagai TEXT di sql.js agar snowflake 64-bit tidak rusak
const DB_CHAT_ID = `dc:${OWNER_ID}`;
const DISCORD_MAX_BYTES = 10 * 1024 * 1024; // Batas upload standar Discord (10 MB)

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});

// Kirim balasan multi-bubble (maks 4) + lampiran VN (.ogg) / Foto (.jpg) via AttachmentBuilder
async function sendBubblesToChannel(channel, text, extraMedia = {}) {
  const { cleanText, vnCategories, photoCategories } = extractMediaTags(text);
  const persona = getActivePersona(DB_CHAT_ID);

  for (const bubble of splitBubbles(cleanText)) {
    await channel.sendTyping();
    await delay(typingDelay(bubble));
    await channel.send(bubble);
    saveMessage(DB_CHAT_ID, persona.id, 'assistant', bubble);
  }

  const allVn = [...vnCategories, ...(extraMedia.vnCategories || [])];
  const allPhotos = [...photoCategories, ...(extraMedia.photoCategories || [])];
  for (const item of resolveMediaAttachments(persona.id, allVn, allPhotos)) {
    try {
      await channel.sendTyping();
      await channel.send({ files: [new AttachmentBuilder(item.filePath)] });
    } catch (e) {
      console.error('Discord send media error:', e.message);
    }
  }
}

// Unduh & kirim TikTok sebagai AttachmentBuilder (fallback link langsung jika > batas upload)
async function handleDiscordTikTok(message, url) {
  let filePath;
  try {
    await message.channel.sendTyping();
    const dl = await downloadTikTok(url);
    if (!dl) return message.reply('oh no gagal download videonya 😭 linknya valid ga?');
    filePath = dl.filePath;

    if (dl.size > DISCORD_MAX_BYTES) {
      return await message.reply(`videonya kegedean buat discord (>10MB) 😭 nih link langsungnya:\n${dl.videoUrl}`);
    }

    try {
      const attachment = new AttachmentBuilder(filePath, { name: 'tiktok.mp4' });
      await message.reply({
        content: 'ini videonya udah aku download in buat kamu 🎵',
        files: [attachment],
      });
    } catch (uploadErr) {
      if (uploadErr?.code === 40005 || uploadErr?.status === 413) {
        return await message.reply(`videonya kegedean buat discord 😭 nih link langsungnya:\n${dl.videoUrl}`);
      }
      throw uploadErr;
    }
  } catch (e) {
    console.error('Discord TikTok error:', e.message);
    await message.reply('aduh gagal download tiktoknya 😭 coba lagi nanti ya');
  } finally {
    cleanup(filePath);
  }
}

client.on(Events.MessageCreate, async message => {
  if (message.author.bot || message.author.id !== OWNER_ID) return;

  const text = (message.content || '').trim();

  // Attachment handler: !addfoto / /addfoto (simpan foto ke bank) & !addvn / /addvn (ekstrak VN dari video)
  if (message.attachments.size > 0) {
    const att = message.attachments.first();
    if (/^[!/]addfoto\b/i.test(text)) {
      const persona = getActivePersona(DB_CHAT_ID);
      try {
        const msg = await savePhotoFromUrl(att.url, persona.id, text);
        return await message.reply(msg);
      } catch (e) {
        console.error('Discord addfoto error:', e.message);
        return await message.reply('aduh gagal nyimpen fotonya 😭 coba kirim ulang ya');
      }
    }
    if (/^[!/]addvn\b/i.test(text)) {
      const persona = getActivePersona(DB_CHAT_ID);
      const tmpIn = tmpPath('.mp4');
      await message.reply('⏳ Lagi ekstrak audio & potong VN dari video...');
      try {
        const res = await axios({ url: att.url, responseType: 'stream', timeout: 30000 });
        const writer = fs.createWriteStream(tmpIn);
        await new Promise((resolve, reject) => {
          res.data.pipe(writer);
          writer.on('finish', resolve);
          writer.on('error', reject);
        });
        const clips = await processVideoToVoiceClips(tmpIn, persona.id);
        if (!clips.length) return await message.reply('Tidak ada ucapan yang cocok dijadikan VN dari video ini.');
        const lines = clips.map((c, i) => `${i + 1}. [${c.category}] (${c.start}s–${c.end}s): "${c.transcript}"`);
        return await message.reply(`✅ Berhasil ekstrak ${clips.length} Voice Note:\n${lines.join('\n')}`);
      } catch (e) {
        console.error('Discord addvn video error:', e.message);
        return await message.reply(`Gagal ekstrak VN: ${e.message}`);
      } finally {
        cleanup(tmpIn);
      }
    }
  }

  if (!text) return;

  // Command !persona
  if (text === '!persona') {
    const personas = getAllPersonas();
    const active = getActivePersona(DB_CHAT_ID);
    const rows = [];
    for (let i = 0; i < personas.length; i += 5) {
      const row = new ActionRowBuilder();
      for (const p of personas.slice(i, i + 5)) {
        row.addComponents(
          new ButtonBuilder()
            .setCustomId(`switch_persona:${p.id}`)
            .setLabel(p.name.slice(0, 80))
            .setStyle(p.id === active.id ? ButtonStyle.Primary : ButtonStyle.Secondary)
        );
      }
      rows.push(row);
    }
    return message.reply({ content: 'Pilih karakter:', components: rows });
  }

  // Command !reset
  if (text === '!reset') {
    const persona = getActivePersona(DB_CHAT_ID);
    rawRun('DELETE FROM messages WHERE chat_id = ? AND persona_id = ?', [DB_CHAT_ID, persona.id]);
    return message.reply('Riwayat obrolan udah dihapus~');
  }

  // Command !listmedia
  if (text === '!listmedia') {
    const persona = getActivePersona(DB_CHAT_ID);
    return message.reply(formatMediaStats(persona.id, persona.name));
  }

  // Command !addvn <url_tiktok_atau_youtube>
  if (/^!addvn\b/i.test(text)) {
    const urlMatch = text.match(/https?:\/\/[^\s]+/);
    if (!urlMatch) return message.reply('Format: `!addvn <link_tiktok_atau_youtube>`');
    const persona = getActivePersona(DB_CHAT_ID);
    await message.reply('⏳ Lagi download & ekstrak ucapan jadi VN...');
    try {
      const clips = await extractFromUrl(urlMatch[0], persona.id);
      if (!clips.length) return message.reply('Tidak ada ucapan yang cocok dijadikan VN dari video ini.');
      const lines = clips.map((c, i) => `${i + 1}. [${c.category}] (${c.start}s–${c.end}s): "${c.transcript}"`);
      return message.reply(`✅ Berhasil ekstrak ${clips.length} Voice Note:\n${lines.join('\n')}`);
    } catch (e) {
      console.error('Discord addvn error:', e.message);
      return message.reply(`Gagal ekstrak VN: ${e.message}`);
    }
  }

  // Auto-reaction (25% chance)
  if (Math.random() < 0.25) {
    const emojis = ['❤️', '😂', '🥺', '👍'];
    await message.react(emojis[Math.floor(Math.random() * emojis.length)]).catch(() => {});
  }

  // Update state anti-spam & timestamp
  setState(DB_CHAT_ID, {
    last_user_msg_at: Math.floor(Date.now() / 1000),
    unanswered_count: 0,
  });

  // TikTok URL detection
  if (text.includes('tiktok.com')) {
    const urlMatch = text.match(/https?:\/\/[^\s]+tiktok\.com[^\s]*/);
    if (urlMatch) return handleDiscordTikTok(message, urlMatch[0]);
  }

  const persona = getActivePersona(DB_CHAT_ID);
  saveMessage(DB_CHAT_ID, persona.id, 'user', text);

  // Background fact extraction setiap 10 pesan user
  const count = countUserMessages(DB_CHAT_ID, persona.id);
  if (count > 0 && count % 10 === 0) {
    const history = getHistory(DB_CHAT_ID, persona.id, 20);
    setImmediate(() => extractAndSaveFacts(DB_CHAT_ID, history));
  }

  try {
    const reply = await generateAIResponse(DB_CHAT_ID);
    await sendBubblesToChannel(message.channel, reply);
  } catch (e) {
    console.error('Discord AI error:', e.message);
    await message.reply('aduh lagi ada gangguan sebentar, bentar ya 🙏');
  }
});

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isButton() || interaction.user.id !== OWNER_ID) return;
  if (!interaction.customId.startsWith('switch_persona:')) return;

  const personaId = interaction.customId.slice('switch_persona:'.length);
  setState(DB_CHAT_ID, { active_persona: personaId });
  const persona = getAllPersonas().find(p => p.id === personaId);
  await interaction.update({
    content: `✅ Aktif: ${persona?.name || personaId}`,
    components: [],
  });
});

client.once(Events.ClientReady, c => {
  console.log(`Lilsy Discord bot is running as ${c.user.tag} 🌸`);

  // Proactive DM scheduler langsung ke YOUR_DISCORD_ID
  scheduleProactive(DB_CHAT_ID, async (text, extraMedia) => {
    const user = await client.users.fetch(OWNER_ID);
    const dm = await user.createDM();
    await sendBubblesToChannel(dm, text, extraMedia);
  });
});

client.on(Events.Error, err => {
  console.error('Discord client error:', err.message);
});

async function start() {
  if (!DISCORD_TOKEN || DISCORD_TOKEN.includes('isi_') || !OWNER_ID || OWNER_ID.includes('isi_')) {
    console.error('Isi DISCORD_BOT_TOKEN dan YOUR_DISCORD_ID di .env terlebih dahulu.');
    process.exit(1);
  }
  await initDb();
  await client.login(DISCORD_TOKEN);
}

start().catch(err => {
  console.error('Gagal menjalankan Discord bot:', err.message);
  process.exit(1);
});
