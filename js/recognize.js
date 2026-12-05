// Song recognition by sound (like Shazam) using the AudD fingerprint service.
// Works without a key for a few requests a day; a free/paid key from audd.io raises the limit.

const AUDD = 'https://api.audd.io/';

export async function recordMic(seconds = 10, onTick) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('mic');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', ''].find(m => !m || MediaRecorder.isTypeSupported?.(m));
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const parts = [];
  rec.ondataavailable = e => e.data.size && parts.push(e.data);
  const done = new Promise(r => { rec.onstop = r; });
  rec.start(500);
  const t0 = Date.now();
  await new Promise(res => {
    const iv = setInterval(() => {
      const k = (Date.now() - t0) / 1000 / seconds;
      onTick?.(Math.min(1, k));
      if (k >= 1) { clearInterval(iv); res(); }
    }, 100);
  });
  rec.stop();
  await done;
  stream.getTracks().forEach(t => t.stop());
  return new Blob(parts, { type: rec.mimeType || 'audio/mp4' });
}

// A 15-second mono WAV from the middle of a track (small upload, best match).
export async function clipFromTrack(blob, seconds = 15) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  const buf = await ac.decodeAudioData(await blob.arrayBuffer());
  ac.close?.();
  const rate = 16000;
  const start = Math.max(0, Math.min(buf.duration - seconds, buf.duration * 0.35));
  const len = Math.floor(Math.min(seconds, buf.duration) * rate);
  const off = new OfflineAudioContext(1, len, rate);
  const src = off.createBufferSource();
  src.buffer = buf; src.connect(off.destination); src.start(0, start);
  const out = (await off.startRendering()).getChannelData(0);
  const b = new ArrayBuffer(44 + out.length * 2), v = new DataView(b);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + out.length * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, out.length * 2, true);
  for (let i = 0; i < out.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, out[i])) * 0x7fff, true);
  return new Blob([b], { type: 'audio/wav' });
}

export async function recognize(blob, token = '') {
  const r = await recognizeOnce(blob, token);
  // keyless mode can come back empty when its daily share is used up: try AudD's public test key too
  if (!r && !token) return recognizeOnce(blob, 'test').catch(() => null);
  return r;
}
async function recognizeOnce(blob, token) {
  const fd = new FormData();
  fd.append('file', blob, blob.type.includes('wav') ? 'clip.wav' : blob.type.includes('webm') ? 'clip.webm' : 'clip.m4a');
  fd.append('return', 'apple_music,spotify');
  if (token) fd.append('api_token', token);
  const r = await fetch(AUDD, { method: 'POST', body: fd });
  const j = await r.json();
  if (j.status !== 'success') {
    const e = new Error(j.error?.error_message || 'audd');
    e.code = j.error?.error_code; throw e;
  }
  const x = j.result;
  if (!x || !x.title) return null;
  let art = x.apple_music?.artwork?.url || x.spotify?.album?.images?.[0]?.url || '';
  art = art.replace('{w}', '600').replace('{h}', '600');
  return {
    title: x.title, artist: x.artist, album: x.album || '', release: x.release_date || '',
    link: x.song_link || '', art,
    preview: x.apple_music?.previews?.[0]?.url || '',
  };
}
