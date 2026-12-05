// Lyrics: online lookup via LRCLIB (free, synced lyrics), offline AI transcription via Whisper.

const LRCLIB = 'https://lrclib.net/api';
const TRANSFORMERS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';

export async function searchLyrics({ title, artist }) {
  const out = [];
  const seen = new Set();
  const add = list => {
    for (const r of list || []) {
      if (seen.has(r.id) || (!r.plainLyrics && !r.syncedLyrics)) continue;
      seen.add(r.id); out.push(r);
    }
  };
  const get = async url => { const r = await fetch(url); return r.ok ? r.json() : []; };
  const clean = s => (s || '').replace(/\(.*?(official|video|audio|lyrics|клип|remix|slowed|sped).*?\)|\[.*?\]/gi, '').replace(/\s+/g, ' ').trim();
  const ti = clean(title);
  if (ti && artist) add(await get(`${LRCLIB}/search?track_name=${encodeURIComponent(ti)}&artist_name=${encodeURIComponent(artist)}`));
  if (out.length < 3 && ti) add(await get(`${LRCLIB}/search?q=${encodeURIComponent([artist, ti].filter(Boolean).join(' '))}`));
  return out.slice(0, 12);
}

// Try to identify a song by a snippet of its words.
export async function searchByWords(text) {
  const words = text.replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(w => w.length > 1);
  if (words.length < 4) return [];
  const tries = [words.slice(0, 8).join(' '), words.slice(4, 12).join(' ')];
  for (const q of tries) {
    try {
      const r = await fetch(`${LRCLIB}/search?q=${encodeURIComponent(q)}`);
      const list = r.ok ? await r.json() : [];
      const hits = list.filter(x => (x.plainLyrics || '').toLowerCase().includes(words.slice(0, 3).join(' ').toLowerCase()));
      if (hits.length) return hits.slice(0, 5);
    } catch {}
  }
  return [];
}

export function parseLRC(text) {
  if (!text) return null;
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const tags = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!tags.length) continue;
    const txt = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of tags) lines.push({ t: +m[1] * 60 + +m[2], text: txt });
  }
  if (!lines.length) return null;
  return lines.sort((a, b) => a.t - b.t);
}

export function toLRC(chunks) {
  const f = s => { s = Math.max(0, s || 0); const m = Math.floor(s / 60), x = (s % 60).toFixed(2).padStart(5, '0'); return `[${String(m).padStart(2, '0')}:${x}]`; };
  return chunks.map(c => `${f(c.timestamp?.[0])}${c.text.trim()}`).join('\n');
}

let asrPromise = null, asrModel = null;
async function getASR(model, onProgress) {
  if (asrPromise && asrModel === model) return asrPromise;
  asrModel = model;
  asrPromise = (async () => {
    const { pipeline, env } = await import(TRANSFORMERS);
    env.allowLocalModels = false;
    env.useBrowserCache = true;
    const files = {};
    return pipeline('automatic-speech-recognition', model, {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: p => {
        if (p.status === 'progress' && p.total) {
          files[p.file] = [p.loaded, p.total];
          const v = Object.values(files);
          onProgress?.(v.reduce((a, b) => a + b[0], 0) / v.reduce((a, b) => a + b[1], 0));
        }
      },
    });
  })();
  asrPromise.catch(() => { asrPromise = null; });
  return asrPromise;
}

async function decode16k(blob) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  const buf = await ac.decodeAudioData(await blob.arrayBuffer());
  ac.close?.();
  const len = Math.ceil(buf.duration * 16000);
  const off = new OfflineAudioContext(1, len, 16000);
  const src = off.createBufferSource();
  src.buffer = buf; src.connect(off.destination); src.start();
  const out = await off.startRendering();
  return out.getChannelData(0);
}

// status: 'model' (progress 0..1) | 'decode' | 'run'
export async function transcribe(blob, { model = 'Xenova/whisper-base', language = null, onStatus } = {}) {
  onStatus?.('model', 0);
  const asr = await getASR(model, p => onStatus?.('model', p));
  onStatus?.('decode');
  const pcm = await decode16k(blob);
  onStatus?.('run');
  const opts = { chunk_length_s: 30, stride_length_s: 5, return_timestamps: true, task: 'transcribe' };
  if (language) opts.language = language;
  const res = await asr(pcm, opts);
  const chunks = (res.chunks || []).filter(c => c.text && c.text.trim() && !/^\s*[\[(♪].*[\])♪]?\s*$/.test(c.text));
  return { text: (res.text || '').trim(), lrc: chunks.length ? toLRC(chunks) : '', chunks };
}
