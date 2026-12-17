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
  let name = fileName || file.name || 'track';
  // names like "%D0%90%D0%BD..." (a link's encoded Russian name): make them readable
  if (/%[0-9a-f]{2}/i.test(name)) { try { name = decodeURIComponent(name); } catch {} }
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
export function isShazam(url) { return /(^|[./])shazam\.com\//i.test(url); }
export function isAppleMusic(url) { return /(^|[./])music\.apple\.com\//i.test(url); }
export function isSpotify(url) { return /(^|[./])(open\.)?spotify\.com\/(track|intl-[a-z]+\/track)/i.test(url); }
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
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const host of TIKWM) {
      try {
        const r = await fetchT(`${host}/api/?hd=1&url=${encodeURIComponent(url)}`, {}, 12000);
        const txt = await r.text();
        if (!txt.trim()) { last = 'empty'; continue; }
        if (txt.trim().startsWith('<')) { last = 'cloudflare'; continue; }
        const j = JSON.parse(txt);
        if (j.code === 0 && j.data) return j.data;
        last = j.msg || 'api';
        if (/parsing is failed|not found|private/i.test(last)) throw new StepError('api', last);
      } catch (e) { if (e.step) throw e; last = e.message || 'network'; }
    }
    await new Promise(r => setTimeout(r, 1200));
  }
  throw new StepError('api', last);
}
function fetchT(url, opts = {}, ms = 15000) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...opts, signal: c.signal }).finally(() => clearTimeout(t));
}

// Songs taken from a video link say where they came from: "TT · …" (TikTok), "YT · …" (YouTube).
export function markSource(item, tag) {
  const t = item.track;
  const clean = (t.title || '').replace(/^(TT|YT)\s*·\s*/i, '').trim();
  t.title = `${tag} · ${clean || (tag === 'TT' ? 'TikTok' : 'YouTube')}`;
  return item;
}

export async function fetchTikTok(url, onStatus) { return markSource(await tiktokItem(url, onStatus), 'TT'); }
// The video's own description, author and picture (not the sound's): it's the video the user saved.
async function tikMeta(d) {
  if (!d) return null;
  const mi = d.music_info || {};
  const caption = (d.title || '').replace(/#\S+/g, '').replace(/\s+/g, ' ').trim();
  let cover = null;
  for (const u of [d.cover, d.origin_cover, d.ai_dynamic_cover, mi.cover].filter(Boolean)) {
    try { const c = await fetchT(u, {}, 10000); if (c.ok) { const b = await c.blob(); if (b.size > 1000 && /^image/.test(b.type || 'image/')) { cover = b; break; } } } catch {}
  }
  return {
    title: caption.slice(0, 80) || mi.title || 'TikTok ' + (d.id || ''),
    artist: d.author?.nickname || d.author?.unique_id || mi.author || '',
    album: mi.album || '', cover, duration: +mi.duration || 0,
  };
}
async function tiktokItem(url, onStatus) {
  url = url.trim();
  onStatus?.('fetch');
  const idFromUrl = (url.match(/\/(?:video|photo)\/(\d{8,})/) || [])[1];
  let d = null;
  try { d = await tikwmInfo(url); } catch (e) { console.warn('tikwm', e.message); }
  const meta = await tikMeta(d);
  if (d) {
    const id = d.id || idFromUrl, mi = d.music_info || {};
    onStatus?.('download');
    // 1) the sound itself (mp3); 2) tikwm's own video proxy (has CORS); 3) TikTok CDN video
    let blob = await tryFetchBlob([d.music, mi.play]);
    let type = 'audio/mpeg', fileExt = 'mp3';
    if (!blob) {
      blob = await tryFetchBlob(id ? [
        `${TIKWM[0]}/video/media/play/${id}.mp4`, `${TIKWM[0]}/video/media/hdplay/${id}.mp4`, `${TIKWM[1]}/video/media/play/${id}.mp4`,
      ] : []) || await tryFetchBlob([d.play, d.hdplay, d.wmplay]);
      if (blob) { type = 'video/mp4'; fileExt = 'mp4'; }
    }
    if (blob) {
      return makeTrack(new Blob([blob], { type }), {
        source: 'tiktok',
        fileName: `${meta.title}.${fileExt}`.replace(/[\\/:*?"<>|]/g, ''),
        meta: { ...meta, duration: type === 'audio/mpeg' ? meta.duration : 0 },
      });
    }
  }
  // the file through cobalt — but the title, author and cover still from TikTok's data (asked again if needed)
  return fetchViaCobalt(url, onStatus, meta || (async () => tikMeta(await tikwmInfo(url).catch(() => null))));
}

// ---------- YouTube / Instagram / TikTok / SoundCloud … via cobalt servers ----------
// cobalt (github.com/imputnet/cobalt) is open-source; some community servers are open to everyone
// without keys and allow browser requests. The list is kept in servers.json next to the app so it can
// be refreshed without an app update; the user's own server (settings) is tried first.
const COBALT_DEFAULT = ['https://cobaltapi.cjs.nz', 'https://rue-cobalt.xenon.zone'];
let cobaltList = null;
async function cobaltServers() {
  if (!cobaltList) {
    cobaltList = COBALT_DEFAULT;
    try { const r = await fetchT('servers.json', { cache: 'no-store' }, 5000); const j = await r.json(); if (j.cobalt?.length) cobaltList = j.cobalt; } catch {}
  }
  const own = (localStorage.getItem('vibra.settings') && JSON.parse(localStorage.getItem('vibra.settings')).cobalt) || '';
  return [...new Set([own, ...cobaltList].filter(Boolean).map(x => x.replace(/\/+$/, '')))];
}

async function streamBlob(url, onProgress) {
  const r = await fetchT(url, {}, 300000);
  if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
  const total = +r.headers.get('content-length') || +r.headers.get('estimated-content-length') || 0;
  const reader = r.body.getReader(); const parts = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; onProgress?.(total ? Math.min(1, got / total) : null, got); }
  return new Blob(parts, { type: (r.headers.get('content-type') || '').split(';')[0] });
}

const ytId = u => (u.match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([\w-]{11})/) || [])[1];
const cleanYt = s => s.replace(/\s*[\(\[](official|офиц|lyric|audio|video|music video|visuali[sz]er|hd|4k|remaster|клип|текст)[^\)\]]*[\)\]]/gi, '').replace(/\s+/g, ' ').trim();

async function linkMeta(url, filename) {
  const meta = {};
  try {
    if (isYouTube(url)) {
      const j = await (await fetchT(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, {}, 8000)).json();
      let title = cleanYt(j.title || ''), artist = (j.author_name || '').replace(/\s*-\s*Topic$|VEVO$/i, '').trim();
      const m = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
      if (m) { artist = m[1].trim(); title = m[2].trim(); }
      Object.assign(meta, { title, artist });
      const id = ytId(url);
      for (const q of ['maxresdefault', 'hqdefault']) {
        try { const c = await fetchT(`https://i.ytimg.com/vi/${id}/${q}.jpg`, {}, 8000); if (c.ok) { const b = await c.blob(); if (b.size > 2000) { meta.cover = b; break; } } } catch {}
      }
    } else if (isTikTok(url)) {
      const j = await (await fetchT(`https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`, {}, 8000)).json();
      const title = (j.title || '').replace(/#\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (title) meta.title = title;
      if (j.author_name) meta.artist = j.author_name;
      if (j.thumbnail_url) try { const c = await fetchT(j.thumbnail_url, {}, 8000); if (c.ok) meta.cover = await c.blob(); } catch {}
    }
  } catch {}
  if (!meta.title && isInstagram(url)) {
    const id = (url.match(/\/(?:reel|reels|p|tv)\/([\w-]+)/) || [])[1] || '';
    meta.title = `Instagram Reel${id ? ' · ' + id.slice(0, 6) : ''}`; meta.artist = 'Instagram';
  }
  if (!meta.title && filename) meta.title = filename.replace(/\.[a-z0-9]+$/i, '').replace(/\s+-\s+[^-]+$/, '');
  return meta;
}

// YouTube through Invidious instances with the API + browser access open (list from api.invidious.io).
const INVIDIOUS_DEFAULT = ['https://yt.chocolatemoo53.com'];
let invList = null;
async function invidiousServers() {
  if (invList) return invList;
  let list = INVIDIOUS_DEFAULT.slice();
  try { const j = await (await fetchT('servers.json', { cache: 'no-store' }, 5000)).json(); if (j.invidious?.length) list = j.invidious.concat(list); } catch {}
  try {
    const d = await (await fetchT('https://api.invidious.io/instances.json?sort_by=health', {}, 6000)).json();
    for (const [, x] of d) if (x.type === 'https' && x.api && x.cors && x.uri) list.push(x.uri);
  } catch {}
  return (invList = [...new Set(list.map(x => x.replace(/\/+$/, '')))]);
}
async function fetchViaInvidious(url, onStatus) {
  const id = ytId(url);
  if (!id) throw new StepError('api', 'no id');
  let lastErr = 'no server';
  for (const host of (await invidiousServers()).flatMap(h => [h, h, h])) { // temporary backend errors: retry
    try {
      const j = await (await fetchT(`${host}/api/v1/videos/${id}?local=true&fields=title,author,lengthSeconds,adaptiveFormats,error`, {}, 20000)).json();
      if (j.error) { lastErr = j.error; if (/private|unavailable|removed|age/i.test(j.error)) throw new StepError('content', j.error); await new Promise(r => setTimeout(r, 1500)); continue; }
      const fmts = (j.adaptiveFormats || []).filter(f => /^audio\/mp4/.test(f.type || '')).sort((a, b) => (+b.bitrate || 0) - (+a.bitrate || 0));
      if (!fmts.length) { lastErr = 'no audio'; continue; }
      onStatus?.('download', 0);
      const blob = await streamBlob(fmts[0].url, (p, got) => onStatus?.('download', fmts[0].clen ? got / fmts[0].clen : p, got));
      if (blob.size < 1000 || /text|html/.test(blob.type)) { lastErr = 'empty'; continue; }
      const meta = await linkMeta(url, `${j.author} - ${j.title}`);
      if (!meta.title) { meta.title = cleanYt(j.title || ''); meta.artist = j.author || ''; }
      meta.duration = +j.lengthSeconds || 0;
      return makeTrack(new Blob([blob], { type: 'audio/mp4' }), { source: 'youtube', fileName: `${meta.title || id}.m4a`.replace(/[\\/:*?"<>|]/g, ''), meta });
    } catch (e) { if (e.step === 'content') throw e; lastErr = e.message || 'network'; }
  }
  throw new StepError('api', lastErr);
}

export async function fetchYouTube(url, onStatus) {
  try { return await fetchViaCobalt(url, onStatus); }
  catch (e) { onStatus?.('fetch'); return fetchViaInvidious(url, onStatus); }
}

// known: title/artist/cover already found elsewhere (or a function that finds them), used before linkMeta
export async function fetchViaCobalt(url, onStatus, known = null) {
  onStatus?.('fetch');
  const servers = await cobaltServers();
  let lastErr = 'no server';
  // audio first (mp3); some services (TikTok) give an empty audio stream, then take the video (sound is kept)
  for (const mode of ['audio', 'auto']) {
    for (const server of servers) {
      try {
        const r = await fetchT(server + '/', {
          method: 'POST', headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify(mode === 'audio'
            ? { url, downloadMode: 'audio', audioFormat: 'mp3', audioBitrate: '256', filenameStyle: 'basic' }
            : { url, downloadMode: 'auto', videoQuality: '480', filenameStyle: 'basic' }),
        }, 30000);
        const j = await r.json().catch(() => ({}));
        let dl = null; const filename = j.filename || '';
        if (['tunnel', 'redirect'].includes(j.status)) dl = j.url;
        else if (j.status === 'picker') dl = (mode === 'audio' && j.audio) || j.picker?.find(x => x.type === 'video')?.url;
        if (!dl) {
          lastErr = j.error?.code || ('HTTP ' + r.status);
          if (/content\.(video|post)\.(unavailable|private)|age|login/.test(lastErr) && !isYouTube(url)) throw new StepError('content', lastErr);
          continue;
        }
        onStatus?.('download', 0);
        const blob = await streamBlob(dl, (p, got) => onStatus?.('download', p, got));
        if (blob.size < 1000 || /text|json|html/.test(blob.type)) { lastErr = 'empty'; continue; }
        const isVideo = mode === 'auto' && !/^audio/.test(blob.type) && !/\.(mp3|m4a|opus|ogg)$/i.test(filename);
        let k = typeof known === 'function' ? await known().catch(() => null) : known;
        const meta = k?.title ? { ...k, duration: 0 } : await linkMeta(url, filename);
        if (!meta.title && isTikTok(url)) meta.title = 'TikTok';
        const type = isVideo ? 'video/mp4' : /mp3$/i.test(filename) || /mpeg/.test(blob.type) || mode === 'audio' ? 'audio/mpeg' : (blob.type || 'audio/mp4');
        const e = isVideo ? 'mp4' : type === 'audio/mpeg' ? 'mp3' : (ext(filename) || 'm4a');
        return makeTrack(new Blob([blob], { type }), {
          source: isYouTube(url) ? 'youtube' : isInstagram(url) ? 'instagram' : isTikTok(url) ? 'tiktok' : 'url',
          fileName: `${meta.title || 'audio'}.${e}`.replace(/[\\/:*?"<>|]/g, ''),
          meta,
        });
      } catch (e) { if (e.step === 'content') throw e; lastErr = e.message || 'network'; }
    }
    if (isYouTube(url)) break; // YouTube video mode won't succeed where audio failed — Invidious is next
  }
  throw new StepError(/private|unavailable|age/i.test(lastErr) ? 'content' : 'api', lastErr);
}

// ---------- Find a song by name / Shazam / Apple Music / Spotify and download the full track ----------
// Apple's catalogue gives the exact title, artist, cover and length; YouTube search finds a recording of
// it (the one whose length matches best, no live/cover/remix), then the usual YouTube path downloads it.
const PIPED_SEARCH = ['https://api.piped.private.coffee'];
const songOf = r => ({ title: r.trackName, artist: r.artistName, album: r.collectionName || '', art: (r.artworkUrl100 || '').replace('100x100', '600x600'), duration: Math.round((r.trackTimeMillis || 0) / 1000) });
async function itunesSong(term, want = {}) {
  try {
    const j = await (await fetchT(`https://itunes.apple.com/search?media=music&entity=musicTrack&limit=10&term=${encodeURIComponent(term)}`, {}, 10000)).json();
    const res = j.results || [];
    if (!res.length) return null;
    const odd = /remix|live|version|karaoke|instrumental|acoustic|cover|sped|slowed|tribute|kidz bop/i;
    const asked = odd.test(term);
    const nt = norm(want.title), na = norm(want.artist);
    let best = res[0], bs = -1e9;
    res.forEach((r, i) => {
      let sc = -i * 0.5;
      const t = norm(r.trackName), a = norm(r.artistName);
      if (nt && t === nt) sc += 6; else if (nt && t.includes(nt)) sc += 2;
      if (na && (a === na || a.includes(na))) sc += 5;
      if (!asked && odd.test(`${r.trackName} ${r.collectionName} ${r.artistName}`)) sc -= 4;
      if (/ & |feat|ft\./i.test(r.artistName) && !/ & |feat|ft\./i.test(term)) sc -= 1;
      if (sc > bs) { bs = sc; best = r; }
    });
    return songOf(best);
  } catch {}
  return null;
}
async function itunesById(id) {
  try {
    const j = await (await fetchT(`https://itunes.apple.com/lookup?id=${id}`, {}, 10000)).json();
    const r = j.results?.find(x => x.kind === 'song') || j.results?.[0];
    if (r?.trackName) return { title: r.trackName, artist: r.artistName, album: r.collectionName || '', art: (r.artworkUrl100 || '').replace('100x100', '600x600'), duration: Math.round((r.trackTimeMillis || 0) / 1000) };
  } catch {}
  return null;
}
async function ytSearch(q) {
  const out = [];
  for (const host of await invidiousServers()) {
    try {
      const j = await (await fetchT(`${host}/api/v1/search?type=video&q=${encodeURIComponent(q)}&fields=videoId,title,author,lengthSeconds`, {}, 12000)).json();
      if (Array.isArray(j) && j.length) { j.forEach(v => out.push({ id: v.videoId, title: v.title, author: v.author, dur: v.lengthSeconds })); return out; }
    } catch {}
  }
  for (const host of PIPED_SEARCH) {
    try {
      const j = await (await fetchT(`${host}/search?filter=videos&q=${encodeURIComponent(q)}`, {}, 12000)).json();
      (j.items || []).filter(v => v.type === 'stream').forEach(v => out.push({ id: (v.url.match(/v=([\w-]{11})/) || [])[1], title: v.title, author: v.uploaderName, dur: v.duration }));
      if (out.length) return out;
    } catch {}
  }
  return out;
}
const norm = s => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function pickVideo(list, want) {
  const bad = /\b(live|концерт|cover|кавер|remix|ремикс|reaction|реакция|karaoke|караоке|sped ?up|slowed|nightcore|8d|instrumental|минус|tutorial|lesson|урок)\b/i;
  const wantText = norm(`${want.artist} ${want.title}`);
  let best = null, bestScore = -1e9;
  for (const v of list.slice(0, 12)) {
    if (!v.id) continue;
    const t = norm(v.title), a = norm(v.author);
    let sc = 0;
    if (want.title && t.includes(norm(want.title))) sc += 4;
    if (want.artist && (a.includes(norm(want.artist)) || t.includes(norm(want.artist)))) sc += 3;
    if (/ topic$/.test(a) || /official audio|audio oficial|официальное аудио/i.test(v.title)) sc += 2;
    if (bad.test(v.title) && !bad.test(wantText)) sc -= 6;
    if (want.duration && v.dur) { const d = Math.abs(v.dur - want.duration); sc += d <= 3 ? 5 : d <= 10 ? 3 : d <= 30 ? 0 : -4; }
    else if (v.dur > 900) sc -= 3;
    sc -= list.indexOf(v) * 0.3;
    if (sc > bestScore) { bestScore = sc; best = v; }
  }
  return best;
}
// What song does this text / link mean? → { title, artist, album, art, duration } or a bare query
export async function resolveSong(text) {
  const url = (text.match(/https?:\/\/\S+/) || [])[0] || '';
  if (url && isAppleMusic(url)) {
    const id = (url.match(/[?&]i=(\d+)/) || url.match(/\/song\/[^/]+\/(\d+)/) || [])[1];
    if (id) { const r = await itunesById(id); if (r) return r; }
  }
  if (url && isSpotify(url)) {
    try { const j = await (await fetchT(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`, {}, 8000)).json(); if (j.title) return (await itunesSong(j.title, { title: j.title })) || { title: j.title, artist: '', query: j.title }; } catch {}
  }
  // Shazam share text: "I used Shazam to discover <Title> by <Artist>. https://www.shazam.com/track/…"
  let q = text.replace(/https?:\/\/\S+/g, ' ');
  const by = q.match(/discover\s+(.+?)\s+by\s+(.+?)[.!]?\s*$/i);
  if (by) { const r = await itunesSong(`${by[2]} ${by[1]}`, { title: by[1], artist: by[2] }); return r || { title: by[1].trim(), artist: by[2].trim() }; }
  const quoted = q.match(/[«"“]([^»"”]+)[»"”]/);
  if (quoted) {
    const title = quoted[1].trim();
    const after = q.slice(q.indexOf(quoted[0]) + quoted[0].length);
    const artist = ((after.match(/(?:исполнител[ья]|by|от|—|–|-)\s*([^.,:!?\n]+)/i) || [])[1] || '').replace(/\b(с помощью|в|in|on)\s*$/i, '').replace(/\s*(с помощью|в|in)\s+shazam.*$/i, '').trim();
    const r = await itunesSong(`${artist} ${title}`.trim(), { title, artist });
    return r || { title, artist, query: `${artist} ${title}`.trim() };
  }
  q = q.replace(/\bI used Shazam to discover\b|\bShazam\b|с помощью|использую|использовал[аи]?|чтобы найти|нашёл|нашел|нашла|песню|трек|исполнител[ья]/gi, ' ')
    .replace(/[«»"“”,.:;!?—–]/g, ' ').replace(/(^|\s)(я|в|на|i|in|on)(?=\s|$)/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!q && url && isShazam(url)) q = (url.match(/\/(?:track|song)\/\d+\/([^/?#]+)/) || [])[1]?.replace(/-/g, ' ') || '';
  if (!q && url && isAppleMusic(url)) q = (url.match(/\/(?:album|song)\/([^/?#]+)\//) || [])[1]?.replace(/-/g, ' ') || '';
  if (!q) return null;
  return (await itunesSong(q)) || { title: q, artist: '', query: q };
}
export async function findSong(textOrSong, onStatus) {
  onStatus?.('search');
  const want = typeof textOrSong === 'string' ? await resolveSong(textOrSong) : textOrSong;
  if (!want) throw new StepError('notfound', 'no song');
  const q = want.query || `${want.artist} ${want.title}`.trim();
  const list = await ytSearch(q);
  // the best match first, then the next ones if a download fails
  const cands = [];
  let rest = list.slice();
  for (let k = 0; k < 3; k++) { const v = pickVideo(rest, want); if (!v) break; cands.push(v); rest = rest.filter(x => x !== v); }
  if (!cands.length) throw new StepError('notfound', q);
  let item = null, err = null;
  for (const v of cands) {
    onStatus?.('fetch');
    try { item = await fetchYouTube(`https://www.youtube.com/watch?v=${v.id}`, onStatus); break; } catch (e) { err = e; }
  }
  if (!item) throw err;
  if (want.artist || !want.query) {
    item.track.title = want.title || item.track.title;
    item.track.artist = want.artist || item.track.artist;
    if (want.album) item.track.album = want.album;
  }
  if (want.art) { try { const c = await fetchT(want.art, {}, 8000); if (c.ok) item.track.cover = await squareImage(await c.blob()); } catch {} }
  item.track.fileName = `${item.track.artist ? item.track.artist + ' - ' : ''}${item.track.title}.${ext(item.track.fileName) || 'm4a'}`.replace(/[\\/:*?"<>|]/g, '');
  return item;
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
  // feeds often list http:// links (blocked on an https page): try https first
  const urls = [...new Set([ep.url.replace(/^http:\/\//, 'https://'), ep.url])].filter(u => u.startsWith('https://'));
  let r = null;
  for (const u of urls) { try { r = await fetch(u); if (r.ok && r.body) break; } catch { r = null; } }
  // the podcast's server doesn't allow downloads from web pages (no CORS)
  if (!r) throw new StepError('cors', 'cors');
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
