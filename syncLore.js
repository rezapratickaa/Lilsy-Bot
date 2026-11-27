'use strict';

// syncLore.js — CLI standalone: node syncLore.js <VIDEO_ID>
// Mengambil transkrip YouTube dan merangkumnya ke tabel persona_lore di bot.db

require('dotenv').config();
const { YoutubeTranscript } = require('youtube-transcript');
const OpenAI = require('openai');
const { initDb, saveLore } = require('./database');

const VIDEO_ID = process.argv[2];
if (!VIDEO_ID) {
  console.error('Usage: node syncLore.js <VIDEO_ID>');
  process.exit(1);
}

const openai = new OpenAI({
  apiKey: process.env.OPENROUTER_API_KEY,
  baseURL: 'https://openrouter.ai/api/v1',
});

async function main() {
  await initDb();
  console.log(`Mengambil transkrip untuk video: ${VIDEO_ID}`);

  let transcript;
  try {
    const parts = await YoutubeTranscript.fetchTranscript(VIDEO_ID, { lang: 'id' });
    transcript = parts.map(p => p.text).join(' ');
  } catch {
    // Fallback ke bahasa default
    const parts = await YoutubeTranscript.fetchTranscript(VIDEO_ID);
    transcript = parts.map(p => p.text).join(' ');
  }

  if (!transcript || transcript.length < 50) {
    console.error('Transkrip kosong atau terlalu pendek.');
    process.exit(1);
  }

  // Potong agar tidak melebihi token limit
  const chunk = transcript.slice(0, 4000);

  const LORE_MODELS = [
    'particle-ai/particle-1:free',
    'baidu/ernie-5.5-flash-preview:free',
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'google/gemma-4-26b-a4b-it:free',
    'openrouter/free',
  ];

  console.log('Merangkum transkrip dengan AI...');
  const res = await openai.chat.completions.create({
    model: LORE_MODELS[0],
    messages: [
      {
        role: 'system',
        content: `Kamu adalah asisten yang merangkum video YouTube tentang Lily (member JKT48).
Ekstrak dari transkrip berikut:
1. Topik cerita keseharian baru (kuliah, makanan, skincare, kejadian lucu, dll).
2. Frasa atau kosakata unik baru yang diucapkan.

Balas dalam format JSON:
{
  "topics": ["topik1", "topik2"],
  "phrases": ["frasa unik 1", "frasa unik 2"]
}
Jika tidak ada yang relevan, kembalikan {"topics":[],"phrases":[]}.`,
      },
      { role: 'user', content: chunk },
    ],
    temperature: 0.3,
    max_tokens: 500,
    extra_body: { models: LORE_MODELS },
  });

  let parsed;
  try {
    const text = (res.choices?.[0]?.message?.content || '').trim();
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { topics: [], phrases: [] };
  } catch {
    console.error('Gagal parse JSON dari AI response.');
    process.exit(1);
  }

  const summary = [
    parsed.topics?.length ? `Topik: ${parsed.topics.join(', ')}` : null,
    parsed.phrases?.length ? `Frasa khas: ${parsed.phrases.join(', ')}` : null,
  ].filter(Boolean).join(' | ');

  if (!summary) {
    console.log('Tidak ada lore baru yang ditemukan dari video ini.');
    return;
  }

  saveLore('lily', summary);
  console.log(`Lore tersimpan: ${summary}`);
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});
