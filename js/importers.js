import { uid } from './util.js';
import { readTags, parseFileName, probeDuration, videoFrame, squareImage } from './meta.js';

const AUDIO_EXT = ['mp3', 'flac', 'wav', 'aac', 'm4a', 'ogg', 'oga', 'opus', 'aif', 'aiff', 'caf', 'alac', 'wma', 'weba', 'mp2', 'amr'];
const VIDEO_EXT = ['mp4', 'mov', 'm4v', 'webm', '3gp', 'mkv'];
const MIME = { mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', aac: 'audio/aac', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', aif: 'audio/aiff', aiff: 'audio/aiff', caf: 'audio/x-caf', mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/mp4', webm: 'video/webm', '3gp': 'video/3gpp' };

export const ext = name => (name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
export function kindOf(file) {
  const e = ext(file.name || '');
  if (e === 'vibra') return 'bundle';
  if (VIDEO_EXT.includes(e) || (file.type || '').startsWith('video/')) return 'video';
  if (AUDIO_EXT.includes(e) || (file.type || '').startsWith('audio/')) return 'audio';
  return null;
}

// Build a track record from a blob. Returns { track, blob }.
export async function makeTrack(file, { source = 'file', fileName, meta = {} } = {}) {
  const name = fileName || file.name || 'track';
  const e = ext(name);
  const isVideo = kindOf({ name, type: file.type }) === 'video';
  let blob = file;
  const type = file.type || MIME[e] || 'audio/mpeg';
  if (blob.type !== type) blob = new Blob([file], { type });
  const tags = isVideo ? {} : await readTags(blob);
  const fromName = parseFileName(name);
  let cover = meta.cover || tags.cover || null;
  if (!cover && isVideo) cover = await videoFrame(blob);
  if (cover) cover = await squareImage(cover);
  const duration = meta.duration || await probeDuration(blob);
  const track = {
    id: uid(),
    title: meta.title || tags.title || fromName.title || name,
    artist: meta.artist ?? tags.artist ?? fromName.artist ?? '',
    album: meta.album ?? tags.album ?? '',
    fileName: name,
    format: (e || type.split('/')[1] || '').toUpperCase(),
    type,
    size: blob.size,
    duration,
    addedAt: Date.now(),
    playCount: 0,
    lastPlayed: 0,
    favorite: false,
    source: isVideo && source === 'file' ? 'video' : source,
    lyrics: meta.lyrics || tags.lyrics || '',
    cover,
  };
  return { track, blob };
}

// ---------- TikTok ----------
export function isTikTok(url) { return /(^|\.)tiktok\.com\//i.test(url) || /vm\.tiktok|vt\.tiktok/i.test(url); }

export async function fetchTikTok(url, onStatus) {
  onStatus?.('fetch');
  const r = await fetch('https://www.tikwm.com/api/?hd=1&url=' + encodeURIComponent(url.trim()));
  const j = await r.json();
  if (j.code !== 0 || !j.data) throw new Error(j.msg || 'TikTok');
  const d = j.data, mi = d.music_info || {};
  onStatus?.('download');
  let blob = null, type = 'audio/mpeg', fileExt = 'mp3';
  for (const u of [d.music, mi.play].filter(Boolean)) {
    try { const a = await fetch(u); if (a.ok) { blob = await a.blob(); if (blob.size > 1000) break; } } catch {}
  }
  if (!blob || blob.size < 1000) {
    // fall back to the video itself; its audio track is played
    for (const u of [d.play, d.hdplay, d.wmplay].filter(Boolean)) {
      try { const a = await fetch(u); if (a.ok) { blob = await a.blob(); type = 'video/mp4'; fileExt = 'mp4'; break; } } catch {}
    }
  }
  if (!blob) throw new Error('download');
  const caption = (d.title || '').replace(/#\S+/g, '').replace(/\s+/g, ' ').trim();
  const isOriginal = mi.original || /original sound|оригинальный звук|son original/i.test(mi.title || '');
  // original sound → the video's frame is the better cover; named song → its album art
  let cover = null;
  for (const u of (isOriginal ? [d.cover, d.origin_cover, mi.cover] : [mi.cover, d.cover]).filter(Boolean)) {
    try { const c = await fetch(u); if (c.ok) { cover = await c.blob(); break; } } catch {}
  }
  const title = isOriginal ? (caption.slice(0, 80) || mi.title || 'TikTok') : (mi.title || caption || 'TikTok');
  const artist = isOriginal ? (d.author?.nickname || mi.author || '') : (mi.author || '');
  const file = new Blob([blob], { type });
  return makeTrack(file, {
    source: 'tiktok',
    fileName: `${title}.${fileExt}`.replace(/[\\/:*?"<>|]/g, ''),
    meta: { title, artist, album: mi.album || '', cover, duration: mi.duration || d.duration || 0 },
  });
}

export async function fetchUrl(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const blob = await r.blob();
  let name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'track');
  if (!ext(name)) name += '.' + ((blob.type.split('/')[1] || 'mp3').replace('mpeg', 'mp3'));
  return makeTrack(blob, { source: 'url', fileName: name });
}

// ---------- .vibra bundle (playlist + music in one file) ----------
// layout: "VIBRA1" | uint32 header length | JSON header | blobs...
const MAGIC = 'VIBRA1';
export async function packBundle(name, tracks, getBlob) {
  const parts = [], items = [];
  for (const t of tracks) {
    const audio = await getBlob(t.id);
    if (!audio) continue;
    const { cover, id, ...meta } = t;
    items.push({ meta, audioSize: audio.size, audioType: audio.type, coverSize: cover?.size || 0, coverType: cover?.type || '' });
    parts.push(audio);
    if (cover) parts.push(cover);
  }
  const header = new TextEncoder().encode(JSON.stringify({ v: 1, name, items }));
  const len = new Uint8Array(4); new DataView(len.buffer).setUint32(0, header.length);
  return new File([MAGIC, len, header, ...parts], `${name.replace(/[\\/:*?"<>|]/g, '') || 'playlist'}.vibra`, { type: 'application/octet-stream' });
}
export async function unpackBundle(file) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (new TextDecoder().decode(head.subarray(0, 6)) !== MAGIC) throw new Error('not a vibra file');
  const hl = new DataView(head.buffer).getUint32(6);
  const header = JSON.parse(new TextDecoder().decode(await file.slice(10, 10 + hl).arrayBuffer()));
  let p = 10 + hl;
  const out = [];
  for (const it of header.items) {
    const audio = file.slice(p, p + it.audioSize, it.audioType); p += it.audioSize;
    let cover = null;
    if (it.coverSize) { cover = file.slice(p, p + it.coverSize, it.coverType); p += it.coverSize; }
    const blob = new Blob([await audio.arrayBuffer()], { type: it.audioType });
    const c = cover ? new Blob([await cover.arrayBuffer()], { type: it.coverType }) : null;
    out.push({
      track: { ...it.meta, id: uid(), cover: c, addedAt: Date.now(), playCount: 0, lastPlayed: 0, source: 'bundle' },
      blob,
    });
  }
  return { name: header.name, items: out };
}
