'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { execFile } = require('child_process');
const { promisify } = require('util');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
if (ffmpegPath) ffmpeg.setFfmpegPath(ffmpegPath);
const { YoutubeTranscript } = require('youtube-transcript');

const execFileAsync = promisify(execFile);

const { saveVoiceClip } = require('./database');
const { callAI } = require('./ai');
const { downloadTikTok, cleanup, tmpPath } = require('./mediaHandler');

const VN_DIR = path.join(__dirname, 'media', 'vn');
if (!fs.existsSync(VN_DIR)) fs.mkdirSync(VN_DIR, { recursive: true });

const VALID_CATEGORIES = new Set(['pagi', 'tidur', 'hati_hati', 'sapa', 'semangat', 'random']);

// Jalankan yt-dlp (dukung yt-dlp di PATH atau python -m yt_dlp)
async function runYtDlp(args) {
  const runners = [
    ['yt-dlp', args],
    ['python', ['-m', 'yt_dlp', ...args]],
    ['python3', ['-m', 'yt_dlp', ...args]],
  ];
  let lastErr;
  for (const [cmd, cmdArgs] of runners) {
    try {
      const { stdout } = await execFileAsync(cmd, cmdArgs, { maxBuffer: 10 * 1024 * 1024 });
      return stdout;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function extractYouTubeId(url) {
  const m = url.match(/(?:v=|youtu\.be\/|shorts\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

// Ekstrak audio mentah ke .mp3 dari video lokal
function extractAudio(videoPath, mp3Path) {
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .noVideo()
      .audioCodec('libmp3lame')
      .audioBitrate('96k')
      .save(mp3Path)
      .on('end', resolve)
      .on('error', reject);
  });
}

// Potong audio (lokal atau stream URL) menjadi voice note asli (.ogg Opus mono 48kHz 32k)
function cutVoiceNote(source, outPath, start, end, isStream = false) {
  const s = Math.max(0, Number(start));
  const dur = Math.max(0.5, Number(end) - s);
  return new Promise((resolve, reject) => {
    const cmd = ffmpeg(source);
    if (isStream) cmd.inputOptions(['-ss', String(s)]);
    else cmd.outputOptions(['-ss', String(s)]);
    cmd.outputOptions([
      '-t', String(dur),
      '-vn',
      '-c:a', 'libopus',
      '-ac', '1',
      '-ar', '48000',
      '-b:a', '32k',
      '-f', 'ogg',
    ])
      .save(outPath)
      .on('end', resolve)
      .on('error', reject);
  });
}

function parseVttTime(ts) {
  const parts = ts.trim().replace(',', '.').split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function parseVtt(vttText) {
  const blocks = vttText.split(/\r?\n\r?\n/);
  const segs = [];
  for (const b of blocks) {
    const lines = b.trim().split(/\r?\n/);
    const timeLine = lines.find(l => l.includes('-->'));
    if (!timeLine) continue;
    const [s, e] = timeLine.split('-->').map(p => parseVttTime(p.trim().split(' ')[0]));
    const text = lines.slice(lines.indexOf(timeLine) + 1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (text && e > s) segs.push({ start: s, end: e, text });
  }
  return segs;
}

// Transkrip audio via Groq Whisper (atau fallback metadata TikWM jika GROQ_API_KEY kosong)
async function transcribeAudio(mp3Path, tikMeta = null) {
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  if (groqKey && !groqKey.includes('isi_')) {
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(mp3Path)], { type: 'audio/mpeg' }), 'audio.mp3');
    form.append('model', 'whisper-large-v3');
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
    form.append('language', 'id');

    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${groqKey}` },
      body: form,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Groq Whisper ${res.status}: ${errText.slice(0, 150)}`);
    }
    const data = await res.json();
    if (Array.isArray(data.segments) && data.segments.length) {
      return data.segments.map(s => ({
        start: Number(s.start.toFixed(2)),
        end: Number(s.end.toFixed(2)),
        text: (s.text || '').trim(),
      })).filter(s => s.text);
    }
  }

  const vttUrl = tikMeta?.subtitles || tikMeta?.subtitle_infos?.[0]?.Url;
  if (vttUrl) {
    try {
      const vttRes = await axios.get(vttUrl, { timeout: 10000 });
      const segs = parseVtt(String(vttRes.data || ''));
      if (segs.length) return segs;
    } catch {}
  }

  const fallbackText = [tikMeta?.title, tikMeta?.music_info?.title].filter(Boolean).join(' - ').trim();
  if (fallbackText) {
    return [{ start: 0, end: Math.min(Number(tikMeta?.duration) || 15, 20), text: fallbackText }];
  }

  throw new Error('GROQ_API_KEY belum diisi dan metadata/subtitle video tidak tersedia.');
}

// Minta OpenRouter memilih & menggabungkan segmen ucapan VN terbaik
async function classifySegments(segments) {
  const prompt = `Pilih bagian ucapan yang cocok dijadikan Voice Note personal (ucapan selamat pagi, menyuruh tidur/jangan begadang, pesan hati-hati di jalan, menyapa kangen, atau penyemangat).
Gabungkan timestamp jika satu kalimat terpotong (durasi ideal 2–12 detik), lalu kembalikan HANYA JSON array:
[{"start": 1.2, "end": 4.5, "category": "pagi", "transcript": "selamat pagi jangan lupa sarapan ya"}]
Kategori valid: pagi, tidur, hati_hati, sapa, semangat, random.
Maksimal pilih 5 ucapan paling natural dan jelas. Jika tidak ada yang cocok, kembalikan [].`;

  // Format ringkas [start-end] text untuk hemat token & hindari timeout reasoning
  const compact = segments.map(s => `[${s.start}-${s.end}] ${s.text}`).join('\n');

  const reply = await callAI(
    [
      { role: 'system', content: prompt },
      { role: 'user', content: compact },
    ],
    { temperature: 0.2, presence_penalty: 0, max_tokens: 2000 }
  );

  const match = reply.match(/\[[\s\S]*\]/);
  if (!match) return [];
  const parsed = JSON.parse(match[0]);
  return Array.isArray(parsed) ? parsed : [];
}

async function saveClipsFromSource(source, clips, personaId, isStream = false) {
  const saved = [];
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const start = Number(c.start);
    const end = Number(c.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const category = VALID_CATEGORIES.has(c.category) ? c.category : 'random';
    const transcript = String(c.transcript || '').trim();
    const filename = `vn_${Date.now()}_${i}.ogg`;
    const absOut = path.join(VN_DIR, filename);
    const relOut = path.join('media', 'vn', filename);

    await cutVoiceNote(source, absOut, start, end, isStream);
    saveVoiceClip(personaId, category, transcript, relOut);
    saved.push({ category, transcript, start, end, filePath: relOut });
  }
  return saved;
}

// Pipeline video lokal (Telegram / Discord attachment) -> potong VN -> simpan DB
async function processVideoToVoiceClips(videoPath, personaId, tikMeta = null) {
  const tmpMp3 = tmpPath('.mp3');
  try {
    await extractAudio(videoPath, tmpMp3);
    const segments = await transcribeAudio(tmpMp3, tikMeta);
    if (!segments.length) return [];
    const clips = await classifySegments(segments);
    return await saveClipsFromSource(tmpMp3, clips, personaId, false);
  } finally {
    cleanup(tmpMp3);
  }
}

async function extractFromTikTokUrl(url, personaId) {
  let tmpVideo;
  try {
    const dl = await downloadTikTok(url);
    if (!dl) throw new Error('Gagal mengunduh video TikTok.');
    tmpVideo = dl.filePath;
    return await processVideoToVoiceClips(tmpVideo, personaId, dl.meta);
  } finally {
    cleanup(tmpVideo);
  }
}

// Ekstrak VN langsung dari URL YouTube via transkrip + yt-dlp stream cut (atau fallback audio + Groq Whisper)
async function extractFromYouTubeUrl(url, personaId) {
  const videoId = extractYouTubeId(url);
  if (!videoId) throw new Error('ID video YouTube tidak valid.');

  let segments = [];
  try {
    let raw = await YoutubeTranscript.fetchTranscript(videoId, { lang: 'id' }).catch(() => null);
    if (!raw || !raw.length) raw = await YoutubeTranscript.fetchTranscript(videoId).catch(() => []);
    // youtube-transcript mengembalikan offset & duration dalam milidetik
    segments = raw
      .filter(s => s.text && !/^\[.*\]$/.test(s.text.trim()))
      .map(s => ({
        start: Number((s.offset / 1000).toFixed(2)),
        end: Number(((s.offset + s.duration) / 1000).toFixed(2)),
        text: s.text.trim(),
      }));
  } catch {}

  if (segments.length) {
    // Jika video panjang (live stream), evaluasi bertahap tiap 50 segmen (maks 3 batch)
    let clips = [];
    for (let i = 0; i < Math.min(segments.length, 150); i += 50) {
      const batch = segments.slice(i, i + 50);
      const picked = await classifySegments(batch);
      clips.push(...picked);
      if (clips.length >= 6) break;
    }
    clips = clips.slice(0, 6);
    if (!clips.length) return [];

    const stdout = await runYtDlp(['-g', '-f', 'bestaudio', '--no-warnings', url]);
    const audioUrl = stdout.trim().split(/\r?\n/)[0];
    return await saveClipsFromSource(audioUrl, clips, personaId, true);
  }

  // Fallback jika tidak ada transkrip YouTube: unduh audio -> Groq Whisper
  const tmpMp3 = tmpPath('.mp3');
  try {
    await runYtDlp([
      '-x', '--audio-format', 'mp3',
      '--ffmpeg-location', ffmpegPath,
      '-o', tmpMp3.replace(/\.mp3$/, '.%(ext)s'),
      '--no-warnings',
      url,
    ]);
    const whisperSegs = await transcribeAudio(tmpMp3);
    if (!whisperSegs.length) return [];
    const clips = await classifySegments(whisperSegs);
    return await saveClipsFromSource(tmpMp3, clips, personaId, false);
  } finally {
    cleanup(tmpMp3);
  }
}

// Auto-route URL TikTok atau YouTube
async function extractFromUrl(url, personaId) {
  if (/youtube\.com|youtu\.be/i.test(url)) return extractFromYouTubeUrl(url, personaId);
  return extractFromTikTokUrl(url, personaId);
}

module.exports = {
  extractFromUrl,
  extractFromTikTokUrl,
  extractFromYouTubeUrl,
  processVideoToVoiceClips,
  cutVoiceNote,
};
