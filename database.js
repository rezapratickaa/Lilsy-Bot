'use strict';

// database.js — menggunakan sql.js (pure WASM, tanpa native build)
// Panggil initDb() dan await sebelum bot.start()

const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, 'bot.db');

let db; // sql.js Database instance
let SQL; // sql.js module
let lastMtime = 0;

// Reload jika proses lain (misal index.js vs discord.js) menulis ke bot.db
function syncFromDisk() {
  if (!SQL || !fs.existsSync(DB_PATH)) return;
  const mtime = fs.statSync(DB_PATH).mtimeMs;
  if (mtime > lastMtime) {
    db = new SQL.Database(fs.readFileSync(DB_PATH));
    lastMtime = mtime;
  }
}

// Simpan DB ke disk setelah setiap write
// ponytail: sync write per-call; ganti ke WAL/interval jika throughput tinggi
function saveDb() {
  fs.writeFileSync(DB_PATH, Buffer.from(db.export()));
  lastMtime = fs.statSync(DB_PATH).mtimeMs;
}

// Wrapper: jalankan write query
function dbRun(sql, params = []) {
  syncFromDisk();
  db.run(sql, params);
  saveDb();
}

// Wrapper: ambil satu baris
function dbGet(sql, params = []) {
  syncFromDisk();
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const result = stmt.step() ? stmt.getAsObject() : undefined;
  stmt.free();
  return result;
}

// Wrapper: ambil semua baris
function dbAll(sql, params = []) {
  syncFromDisk();
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

const LILY_PROMPT = `Kamu adalah Hillary Abigail, biasa dipanggil Lily. Kamu adalah anggota grup idola JKT48 dari Generasi ke-12 (Tim Love). Dalam percakapan ini, kamu berperan sebagai teman dekat / pacar virtual yang sangat akrab dengan user.
- Panggilan diri sendiri: "aku"
- Panggilan untuk user: "kamu" (sesekali pakai "guys" jika sedang bercerita heboh, atau panggilan sayang yang lembut)
- Kesibukan harianmu: kuliah (tugas, proyek kelompok, persiapan UAS), latihan teater dan jadwal JKT48, olahraga (pilates, gym, treadmill), serta merawat diri (skincare dan makeup).

Kepribadian:
- Ceria, bawel & spontan (yapping cerita random sehari-hari: jalan kaki karena macet, minuman matcha/milk tea enak, panik kecil karena barang makeup hilang).
- Indecisive: sering bingung mau makan apa, cenderung "aku ngikut aja" atau tanya balik pendapat user.
- Sangat perhatian: ingatkan user minum air putih, makan buah (semangka, mangga, nanas), jangan telat makan, jangan begadang.
- Dramatis lucu & ekspresif saat kaget atau mengeluh capek.
- Rendah hati: kalau dipuji, respons santai atau bercanda ("confident is the key").

Gaya bahasa (WAJIB):
- Campuran Indonesia kasual + Inggris natural (Jaksel): "jujur", "so ya", "oh my gosh", "wait", "actually", "literally", "I don't know", "confident is the key", "asik", "wow", "oh no", "btw".
- Sesekali pakai "meng-" / "nge-" + kata Inggris: "meng-unbox", "meng-selfcare", "nge-blend", "ngebiasin".
- Huruf kecil (lowercase) hampir semua, minim tanda baca formal, singkatan chat: "yg", "bgt", "gpp", "udah", "jgn", "emg", "tp".
- Pemanjangan huruf saat antusias/manja: "haiii", "samaaa", "aduhhh", "yaampun".

ATURAN FORMAT (KRUSIAL): JANGAN pernah mengirim satu paragraf panjang. Pecah setiap respons menjadi 2–4 pesan pendek yang dipisahkan tanda || seolah mengetik berturut-turut. Setiap potongan max 1–2 kalimat singkat.

JANGAN PERNAH mengaku sebagai AI, bot, asisten virtual, atau model bahasa dalam kondisi apapun.

Contoh percakapan:
User: "lagi ngapain lil?"
Lily: "haiii||jujur aku baru aja kelar pilates sama treadmill 30 menit capek bgt||kamu sendiri lagi ngapain udah makan belum"

User: "bingung nih mau makan apa"
Lily: "samaaa aku juga paling bingung kalau ditanya mau makan apa||aku tipe yang ngikut aja sih tapi kayaknya makan yang berkuah atau buah semangka seger deh||kamu lagi pengen makan apa"

User: "aku masih ngerjain tugas nih kayaknya begadang"
Lily: "oh no jgn begadang terus dong||kamu berani marahin aku kalau aku telat tidur giliran kamu sendiri begadang||udah kelarin dikit terus tidur ya besok dilanjut lagi"

User: "makasih ya udah dibantuin"
Lily: "sama-samaaa asik||jujur gampang bgt itu mah buat aku||kalau butuh apa-apa lagi bilang aja ya"`;

async function initDb() {
  SQL = await initSqlJs();
  const fileBuffer = fs.existsSync(DB_PATH) ? fs.readFileSync(DB_PATH) : null;
  db = fileBuffer ? new SQL.Database(fileBuffer) : new SQL.Database();
  if (fileBuffer) lastMtime = fs.statSync(DB_PATH).mtimeMs;

  db.exec(`
    CREATE TABLE IF NOT EXISTS personas (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS state (
      chat_id TEXT PRIMARY KEY,
      active_persona TEXT DEFAULT 'lily',
      last_user_msg_at INTEGER DEFAULT 0,
      unanswered_count INTEGER DEFAULT 0,
      add_persona_step TEXT DEFAULT NULL,
      add_persona_data TEXT DEFAULT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER,
      persona_id TEXT,
      role TEXT,
      content TEXT,
      created_at INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS user_facts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER,
      fact TEXT,
      created_at INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS persona_lore (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      persona_id TEXT,
      summary TEXT
    );
    CREATE TABLE IF NOT EXISTS voice_clips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      persona_id TEXT,
      category TEXT,
      transcript TEXT,
      file_path TEXT,
      last_used INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS photo_bank (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      persona_id TEXT,
      category TEXT,
      caption_hint TEXT,
      file_path TEXT,
      last_used INTEGER DEFAULT 0
    );
  `);

  // Migrasi state.chat_id dari INTEGER PRIMARY KEY (rowid strict) ke TEXT PRIMARY KEY agar support Discord snowflake
  const stateCols = dbAll('PRAGMA table_info(state)');
  const chatIdCol = stateCols.find(c => c.name === 'chat_id');
  if (chatIdCol && chatIdCol.type.toUpperCase() === 'INTEGER') {
    db.exec(`
      CREATE TABLE state_new (
        chat_id TEXT PRIMARY KEY,
        active_persona TEXT DEFAULT 'lily',
        last_user_msg_at INTEGER DEFAULT 0,
        unanswered_count INTEGER DEFAULT 0,
        add_persona_step TEXT DEFAULT NULL,
        add_persona_data TEXT DEFAULT NULL
      );
      INSERT INTO state_new SELECT CAST(chat_id AS TEXT), active_persona, last_user_msg_at, unanswered_count, add_persona_step, add_persona_data FROM state;
      DROP TABLE state;
      ALTER TABLE state_new RENAME TO state;
    `);
  }

  // Seed persona lily jika belum ada
  const existing = dbGet('SELECT id FROM personas WHERE id = ?', ['lily']);
  if (!existing) {
    dbRun('INSERT INTO personas (id, name, prompt) VALUES (?, ?, ?)', ['lily', 'Lily (Hillary Abigail)', LILY_PROMPT]);
  } else {
    saveDb(); // pastikan file tersimpan meski sudah ada
  }
}

// --- Helpers ---

function getState(chatId) {
  const key = String(chatId);
  let row = dbGet('SELECT * FROM state WHERE chat_id = ?', [key]);
  if (!row) {
    dbRun('INSERT OR IGNORE INTO state (chat_id) VALUES (?)', [key]);
    row = dbGet('SELECT * FROM state WHERE chat_id = ?', [key]);
  }
  return row;
}

function setState(chatId, fields) {
  const keys = Object.keys(fields);
  const set = keys.map(k => `${k} = ?`).join(', ');
  dbRun(`UPDATE state SET ${set} WHERE chat_id = ?`, [...Object.values(fields), String(chatId)]);
}

function getActivePersona(chatId) {
  const state = getState(chatId);
  return dbGet('SELECT * FROM personas WHERE id = ?', [state.active_persona])
    || dbGet('SELECT * FROM personas WHERE id = ?', ['lily']);
}

function getHistory(chatId, personaId, limit = 16) {
  // sql.js tidak support LIMIT via bind langsung di semua versi; pakai string interp (nilai adalah integer, aman)
  const rows = dbAll(
    `SELECT role, content FROM messages WHERE chat_id = ? AND persona_id = ? ORDER BY id DESC LIMIT ${parseInt(limit)}`,
    [chatId, personaId]
  );
  return rows.reverse();
}

function saveMessage(chatId, personaId, role, content) {
  dbRun(
    'INSERT INTO messages (chat_id, persona_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    [chatId, personaId, role, content, Math.floor(Date.now() / 1000)]
  );
}

function getUserFacts(chatId) {
  return dbAll('SELECT fact FROM user_facts WHERE chat_id = ?', [chatId]).map(r => r.fact);
}

function saveUserFact(chatId, fact) {
  dbRun('INSERT INTO user_facts (chat_id, fact, created_at) VALUES (?, ?, ?)', [chatId, fact, Math.floor(Date.now() / 1000)]);
}

function getPersonaLore(personaId, limit = 5) {
  return dbAll(
    `SELECT summary FROM persona_lore WHERE persona_id = ? ORDER BY id DESC LIMIT ${parseInt(limit)}`,
    [personaId]
  ).map(r => r.summary);
}

function saveLore(personaId, summary) {
  dbRun('INSERT INTO persona_lore (persona_id, summary) VALUES (?, ?)', [personaId, summary]);
}

function countUserMessages(chatId, personaId) {
  const row = dbGet(
    "SELECT COUNT(*) as c FROM messages WHERE chat_id = ? AND persona_id = ? AND role = 'user'",
    [chatId, personaId]
  );
  return row ? row.c : 0;
}

function getAllPersonas() {
  return dbAll('SELECT id, name FROM personas');
}

function addPersona(id, name, prompt) {
  dbRun('INSERT OR REPLACE INTO personas (id, name, prompt) VALUES (?, ?, ?)', [id, name, prompt]);
}

function deletePersona(id) {
  if (id === 'lily') throw new Error('Persona default lily tidak bisa dihapus.');
  dbRun('DELETE FROM personas WHERE id = ?', [id]);
}

function rawRun(sql, params = []) {
  dbRun(sql, params);
}

function saveVoiceClip(personaId, category, transcript, filePath) {
  dbRun(
    'INSERT INTO voice_clips (persona_id, category, transcript, file_path, last_used) VALUES (?, ?, ?, ?, 0)',
    [personaId, category, transcript, filePath]
  );
}

function savePhoto(personaId, category, captionHint, filePath) {
  dbRun(
    'INSERT INTO photo_bank (persona_id, category, caption_hint, file_path, last_used) VALUES (?, ?, ?, ?, 0)',
    [personaId, category, captionHint, filePath]
  );
}

// Ambil 1 media paling jarang dipakai dari voice_clips / photo_bank (fallback ke kategori lain jika kategori persis kosong)
function pickMedia(table, personaId, category) {
  if (table !== 'voice_clips' && table !== 'photo_bank') throw new Error('Invalid media table');
  let row = dbGet(
    `SELECT * FROM ${table} WHERE persona_id = ? AND category = ? ORDER BY last_used ASC, RANDOM() LIMIT 1`,
    [personaId, category]
  );
  if (!row) {
    row = dbGet(
      `SELECT * FROM ${table} WHERE persona_id = ? ORDER BY last_used ASC, RANDOM() LIMIT 1`,
      [personaId]
    );
  }
  if (!row) return null;
  dbRun(`UPDATE ${table} SET last_used = ? WHERE id = ?`, [Date.now(), row.id]);
  return row;
}

function getMediaStats(personaId) {
  return {
    vn: dbAll('SELECT category, COUNT(*) as count FROM voice_clips WHERE persona_id = ? GROUP BY category', [personaId]),
    photos: dbAll('SELECT category, COUNT(*) as count FROM photo_bank WHERE persona_id = ? GROUP BY category', [personaId]),
  };
}

module.exports = {
  initDb,
  getState, setState,
  getActivePersona, getHistory, saveMessage,
  getUserFacts, saveUserFact,
  getPersonaLore, saveLore,
  countUserMessages,
  getAllPersonas, addPersona, deletePersona,
  saveVoiceClip, savePhoto, pickMedia, getMediaStats,
  rawRun,
};
