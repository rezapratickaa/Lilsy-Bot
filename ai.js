'use strict';

const OpenAI = require('openai');
const cron = require('node-cron');
const {
  getState, setState,
  getActivePersona, getHistory, saveMessage,
  getUserFacts, saveUserFact,
  getPersonaLore,
} = require('./database');

const openai = new OpenAI({
  apiKey: process.env.OPENROUTER_API_KEY,
  baseURL: 'https://openrouter.ai/api/v1',
});

// Model :free yang aktif di OpenRouter (urutan prioritas)
const FREE_MODELS = [
  'particle-ai/particle-1:free',
  'baidu/ernie-5.5-flash-preview:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'openrouter/free',
];

function getWIBTime() {
  return new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
}

function delay(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function typingDelay(text) {
  const ms = Math.min(Math.max(text.length * 40, 1000), 3800);
  return ms + Math.random() * 400;
}

function buildSystemPrompt(persona, chatId) {
  const facts = getUserFacts(chatId);
  const lore = getPersonaLore(persona.id);
  let prompt = persona.prompt;

  if (lore.length) prompt += `\n\n# LORE TERBARU\n${lore.map((l, i) => `${i + 1}. ${l}`).join('\n')}`;
  if (facts.length) prompt += `\n\n# USER MEMORY\n${facts.map((f, i) => `${i + 1}. ${f}`).join('\n')}`;
  prompt += `\n\n# CURRENT CONTEXT\nWaktu saat ini: ${getWIBTime()} WIB.`;
  return prompt;
}

// Helper tunggal pemanggil OpenRouter dengan fallback & retry 429/empty
async function callAI(messages, { temperature = 0.9, presence_penalty = 0.4, max_tokens = 350 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await openai.chat.completions.create({
        model: FREE_MODELS[attempt % FREE_MODELS.length],
        messages,
        temperature,
        presence_penalty,
        max_tokens,
        extra_body: { models: FREE_MODELS },
      });
      const content = res.choices?.[0]?.message?.content?.trim();
      if (content) return content;
      lastErr = new Error('Model mengembalikan respons kosong');
    } catch (e) {
      lastErr = e;
      if (e?.status === 429 && attempt < 2) {
        await delay((attempt + 1) * 5000);
      }
    }
  }
  throw lastErr;
}

function splitBubbles(text) {
  return (text || '').split('||').map(s => s.trim()).filter(Boolean).slice(0, 4);
}

// Panggil OpenRouter (riwayat sudah termasuk pesan user terbaru)
async function generateAIResponse(chatId) {
  const persona = getActivePersona(chatId);
  const history = getHistory(chatId, persona.id);
  const systemPrompt = buildSystemPrompt(persona, chatId);

  return callAI([
    { role: 'system', content: systemPrompt },
    ...history,
  ]);
}

// Ekstrak fakta user secara background (tiap 10 pesan)
async function extractAndSaveFacts(chatId, lastMessages) {
  try {
    const transcript = lastMessages.map(m => `${m.role === 'user' ? 'User' : 'Bot'}: ${m.content}`).join('\n');
    const text = await callAI(
      [
        {
          role: 'system',
          content: 'Dari percakapan berikut, ekstrak maksimal 2 fakta baru penting tentang user (jadwal kuliah, makanan favorit, pekerjaan, kebiasaan, dll). Balas hanya dalam format JSON array of strings, contoh: ["User kuliah Teknik Informatika","User suka kopi susu"]. Jika tidak ada fakta baru, balas: []',
        },
        { role: 'user', content: transcript },
      ],
      { temperature: 0.3, presence_penalty: 0, max_tokens: 300 }
    );

    const match = text.match(/\[[\s\S]*\]/);
    if (!match) return;
    const facts = JSON.parse(match[0]);
    if (Array.isArray(facts)) {
      for (const f of facts) {
        if (typeof f === 'string' && f.trim()) saveUserFact(chatId, f.trim());
      }
    }
  } catch {}
}

// Kirim pesan proaktif (dipakai Telegram & Discord) dengan anti-spam guard
async function runProactive(chatId, promptText, sendBubblesFn) {
  const state = getState(chatId);
  if (state.unanswered_count >= 2) return;

  try {
    const persona = getActivePersona(chatId);
    const systemPrompt = buildSystemPrompt(persona, chatId);
    const text = await callAI([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `[INSTRUKSI RAHASIA: ${promptText}]` },
    ]);

    await sendBubblesFn(text);
    setState(chatId, { unanswered_count: state.unanswered_count + 1 });
  } catch (e) {
    console.error('Proactive error:', e.message);
  }
}

// Daftarkan cron scheduler proaktif (06:30, 22:00, dan random 10:00–20:00 WIB)
function scheduleProactive(chatId, sendBubblesFn) {
  // Selamat pagi — 06:30 WIB + delay acak 0–60 menit
  cron.schedule('30 6 * * *', () => {
    const delayMs = Math.random() * 60 * 60 * 1000;
    setTimeout(() => runProactive(chatId, 'Mulailah obrolan selamat pagi yang natural, cerita aktivitas pagi atau semangat hari ini sesuai karakter.', sendBubblesFn), delayMs);
  }, { timezone: 'Asia/Jakarta' });

  // Pengingat tidur — 22:00 WIB + delay acak 0–75 menit
  cron.schedule('0 22 * * *', () => {
    const delayMs = Math.random() * 75 * 60 * 1000;
    setTimeout(() => runProactive(chatId, 'Ingatkan user untuk istirahat/tidur dengan cara yang natural dan perhatian sesuai karakter.', sendBubblesFn), delayMs);
  }, { timezone: 'Asia/Jakarta' });

  // Topik random siang–sore: cek tiap jam 10:00–20:00
  cron.schedule('0 10-20 * * *', () => {
    const state = getState(chatId);
    const now = Math.floor(Date.now() / 1000);
    const idleSecs = now - (state.last_user_msg_at || 0);
    if (idleSecs > 2.5 * 60 * 60 && Math.random() < 0.35) {
      const topics = [
        'Tanya sudah makan atau minum air putih belum hari ini, dengan cara natural.',
        'Cerita singkat habis pilates atau treadmill, lalu tanya kabar user.',
        'Lempar pertanyaan receh yang lucu dan random sesuai karakter.',
      ];
      runProactive(chatId, topics[Math.floor(Math.random() * topics.length)], sendBubblesFn);
    }
  }, { timezone: 'Asia/Jakarta' });
}

module.exports = {
  delay,
  typingDelay,
  splitBubbles,
  generateAIResponse,
  extractAndSaveFacts,
  scheduleProactive,
};
