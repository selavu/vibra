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
export function isTikTok(url) { return /(^|[./])tiktok\.com\//i.test(url); }
export function isYouTube(url) { return /(^|[./])(youtube\.com|youtu\.be|music\.youtube\.com)\//i.test(url); }
export function isInstagram(url) { return /(^|[./])instagram\.com\//i.test(url); }

const TIKWM = ['https://www.tikwm.com', 'https://tikwm.com'];
class StepError extends Error { constructor(step, msg) { super(msg); this.step = step; } }

async function tryFetchBlob(urls, minSize = 2000) {
  for (const u of urls.filter(Boolean)) {
    try {
      const r = await fetch(u);
      if (!r.ok) continue;
      const b = await r.blob();
      if (b.size >= minSize && !/text\/html/.test(b.type)) return b;
    } catch {}
  }
  return null;
}

async function tikwmInfo(url) {
  let last = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const host of TIKWM) {
      try {
        const r = await fetch(`${host}/api/?hd=1&url=${encodeURIComponent(url)}`);
        const txt = await r.text();
        if (txt.trim().startsWith('<')) { last = 'cloudflare'; continue; }
        const j = JSON.parse(txt);
        if (j.code === 0 && j.data) return j.data;
        last = j.msg || 'api';
        if (/limit/i.test(last)) await new Promise(r => setTimeout(r, 1200));
      } catch (e) { last = e.message || 'network'; }
    }
    await new Promise(r => setTimeout(r, 1000 + attempt * 800));
  }
  throw new StepError('api', last);
}

export async function fetchTikTok(url, onStatus) {
  url = url.trim();
  onStatus?.('fetch');
  const idFromUrl = (url.match(/\/(?:video|photo)\/(\d{8,})/) || [])[1];
  let d = null, apiErr = null;
  try { d = await tikwmInfo(url); } catch (e) { apiErr = e; }
  const id = d?.id || idFromUrl;
  if (!d && !id) throw apiErr || new StepError('api', 'no data');
  const mi = d?.music_info || {};
  onStatus?.('download');
  // 1) the sound itself (mp3); 2) tikwm's own video proxy (has CORS); 3) TikTok CDN video
  let blob = await tryFetchBlob([d?.music, mi.play]);
  let type = 'audio/mpeg', fileExt = 'mp3';
  if (!blob) {
    blob = await tryFetchBlob(id ? [
      `${TIKWM[0]}/video/media/play/${id}.mp4`, `${TIKWM[0]}/video/media/hdplay/${id}.mp4`, `${TIKWM[1]}/video/media/play/${id}.mp4`,
    ] : []) || await tryFetchBlob([d?.play, d?.hdplay, d?.wmplay]);
    if (blob) { type = 'video/mp4'; fileExt = 'mp4'; }
  }
  if (!blob) throw new StepError('download', apiErr ? apiErr.message : 'blocked');
  const caption = (d?.title || '').replace(/#\S+/g, '').replace(/\s+/g, ' ').trim();
  const isOriginal = !d || mi.original || /original sound|оригинальный звук|son original|sonido original/i.test(mi.title || '');
  let cover = null;
  for (const u of (isOriginal ? [d?.cover, d?.origin_cover, mi.cover] : [mi.cover, d?.cover]).filter(Boolean)) {
    try { const c = await fetch(u); if (c.ok) { cover = await c.blob(); break; } } catch {}
  }
  const title = isOriginal ? (caption.slice(0, 80) || mi.title || 'TikTok ' + (id || '')) : (mi.title || caption || 'TikTok');
  const artist = isOriginal ? (d?.author?.nickname || mi.author || '') : (mi.author || '');
  const file = new Blob([blob], { type });
  return makeTrack(file, {
    source: 'tiktok',
    fileName: `${title}.${fileExt}`.replace(/[\\/:*?"<>|]/g, ''),
    meta: { title, artist, album: mi.album || '', cover, duration: type === 'audio/mpeg' ? (mi.duration || 0) : 0 },
  });
}

// ---------- YouTube / Instagram via a cobalt server (yours or a friend's) ----------
// Public free instances were shut down; any self-hosted cobalt (github.com/imputnet/cobalt) works.
export async function fetchViaCobalt(server, url, onStatus, apiKey = '') {
  if (!server) throw new StepError('server', 'no server');
  onStatus?.('fetch');
  const headers = { 'Accept': 'application/json', 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = 'Api-Key ' + apiKey;
  const r = await fetch(server.replace(/\/+$/, '') + '/', {
    method: 'POST', headers,
    body: JSON.stringify({ url, downloadMode: 'audio', audioFormat: 'mp3', audioBitrate: '192', filenameStyle: 'basic' }),
  });
  const j = await r.json().catch(() => ({}));
  if (!['tunnel', 'redirect'].includes(j.status) || !j.url) throw new StepError('api', j.error?.code || j.text || ('HTTP ' + r.status));
  onStatus?.('download');
  const blob = await tryFetchBlob([j.url], 1000);
  if (!blob) throw new StepError('download', 'blocked');
  let name = j.filename || 'audio.mp3';
  if (!ext(name)) name += '.mp3';
  return makeTrack(new Blob([blob], { type: blob.type || 'audio/mpeg' }), {
    source: isYouTube(url) ? 'youtube' : isInstagram(url) ? 'instagram' : 'url', fileName: name,
  });
}

// ---------- Podcasts (Apple Podcasts catalogue + the show's own RSS feed) ----------
export async function searchPodcasts(term) {
  const r = await fetch(`https://itunes.apple.com/search?media=podcast&limit=25&term=${encodeURIComponent(term)}`);
  const j = await r.json();
  return (j.results || []).filter(x => x.feedUrl).map(x => ({
    id: x.collectionId, name: x.collectionName, author: x.artistName, feed: x.feedUrl,
    art: x.artworkUrl600 || x.artworkUrl100, count: x.trackCount,
  }));
}
// Episodes: the show's RSS feed when the host allows cross-site reads, else Apple's episode index (CORS *).
export async function podcastEpisodes(feed, id) {
  try { const list = await rssEpisodes(feed); if (list.length) return list; } catch (e) { if (!id) throw e; }
  if (!id) return [];
  const r = await fetch(`https://itunes.apple.com/lookup?id=${id}&entity=podcastEpisode&limit=200`);
  if (!r.ok) throw new StepError('feed', 'HTTP ' + r.status);
  const j = await r.json();
  return (j.results || []).filter(x => x.wrapperType === 'podcastEpisode' && x.episodeUrl).map(x => ({
    title: x.trackName || '', date: Date.parse(x.releaseDate) || 0, url: x.episodeUrl,
    type: x.episodeFileExtension === 'm4a' ? 'audio/mp4' : 'audio/mpeg', size: 0,
    duration: Math.round((x.trackTimeMillis || 0) / 1000), image: x.artworkUrl600 || '',
    desc: (x.shortDescription || x.description || '').replace(/\s+/g, ' ').slice(0, 300),
  }));
}
async function rssEpisodes(feed) {
  const r = await fetch(feed);
  if (!r.ok) throw new StepError('feed', 'HTTP ' + r.status);
  const xml = new DOMParser().parseFromString(await r.text(), 'text/xml');
  const text = (el, sel) => el.getElementsByTagName(sel)[0]?.textContent?.trim() || '';
  const chanImg = xml.querySelector('channel > image > url')?.textContent || xml.getElementsByTagName('itunes:image')[0]?.getAttribute('href') || '';
  const dur = s => { if (!s) return 0; if (/^\d+$/.test(s)) return +s; return s.split(':').reverse().reduce((a, v, i) => a + (+v || 0) * 60 ** i, 0); };
  return [...xml.getElementsByTagName('item')].map(it => {
    const enc = it.getElementsByTagName('enclosure')[0];
    return {
      title: text(it, 'title'), date: Date.parse(text(it, 'pubDate')) || 0,
      url: enc?.getAttribute('url') || '', type: enc?.getAttribute('type') || 'audio/mpeg',
      size: +(enc?.getAttribute('length') || 0), duration: dur(text(it, 'itunes:duration')),
      image: it.getElementsByTagName('itunes:image')[0]?.getAttribute('href') || chanImg,
      desc: text(it, 'description').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 220),
    };
  }).filter(e => e.url);
}
export async function downloadEpisode(ep, show, onProgress) {
  const r = await fetch(ep.url);
  if (!r.ok || !r.body) throw new StepError('download', 'HTTP ' + r.status);
  const total = +r.headers.get('content-length') || ep.size || 0;
  const reader = r.body.getReader();
  const parts = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    onProgress?.(total ? got / total : null, got);
  }
  const type = (r.headers.get('content-type') || ep.type || 'audio/mpeg').split(';')[0];
  const blob = new Blob(parts, { type: /audio|video/.test(type) ? type : 'audio/mpeg' });
  let cover = null;
  try { const c = await fetch(ep.image || show.art); if (c.ok) cover = await c.blob(); } catch {}
  const e = (type.includes('mp4') || type.includes('m4a')) ? 'm4a' : 'mp3';
  return makeTrack(blob, {
    source: 'podcast', fileName: `${ep.title}.${e}`.replace(/[\\/:*?"<>|]/g, ''),
    meta: { title: ep.title, artist: show.name, album: show.author || '', cover, duration: ep.duration || 0 },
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
