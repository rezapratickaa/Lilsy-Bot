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
  generateAIResponse,
  extractAndSaveFacts,
  scheduleProactive,
} = require('./ai');

const { downloadTikTok, cleanup } = require('./mediaHandler');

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

// Kirim balasan multi-bubble (maks 4) dengan sendTyping + delay dinamis
async function sendBubblesToChannel(channel, text) {
  const bubbles = splitBubbles(text);
  if (!bubbles.length) return;
  const persona = getActivePersona(DB_CHAT_ID);
  for (const bubble of bubbles) {
    await channel.sendTyping();
    await delay(typingDelay(bubble));
    await channel.send(bubble);
    saveMessage(DB_CHAT_ID, persona.id, 'assistant', bubble);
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
  scheduleProactive(DB_CHAT_ID, async text => {
    const user = await client.users.fetch(OWNER_ID);
    const dm = await user.createDM();
    await sendBubblesToChannel(dm, text);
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
