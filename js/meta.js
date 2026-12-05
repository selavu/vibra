// Reads title / artist / album / cover / lyrics from MP3 (ID3), FLAC and M4A/MP4 files.

const latin = new TextDecoder('latin1');
let cp1251; try { cp1251 = new TextDecoder('windows-1251'); } catch { cp1251 = latin; }
const utf8 = new TextDecoder('utf-8');
const u16le = new TextDecoder('utf-16le');
const u16be = (() => { try { return new TextDecoder('utf-16be'); } catch { return null; } })();

function decLatin(bytes) {
  // Lots of Russian MP3s are written as cp1251 but flagged as latin1.
  let high = 0;
  for (const b of bytes) if (b >= 0xC0) high++;
  return (high > bytes.length * 0.3 ? cp1251 : latin).decode(bytes);
}
function decText(enc, bytes) {
  const clean = s => s.replace(/\u0000+$/g, '').replace(/\u0000/g, ' / ').trim();
  if (enc === 0) return clean(decLatin(bytes));
  if (enc === 3) return clean(utf8.decode(bytes));
  if (enc === 1) {
    if (bytes[0] === 0xFE && bytes[1] === 0xFF && u16be) return clean(u16be.decode(bytes.subarray(2)));
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) return clean(u16le.decode(bytes.subarray(2)));
    return clean(u16le.decode(bytes));
  }
  if (enc === 2 && u16be) return clean(u16be.decode(bytes));
  return clean(latin.decode(bytes));
}
function termLen(bytes, start, enc) {
  if (enc === 1 || enc === 2) {
    for (let i = start; i + 1 < bytes.length; i += 2) if (bytes[i] === 0 && bytes[i + 1] === 0) return i - start;
  } else {
    for (let i = start; i < bytes.length; i++) if (bytes[i] === 0) return i - start;
  }
  return bytes.length - start;
}
const syncsafe = (b, o) => (b[o] & 0x7f) << 21 | (b[o + 1] & 0x7f) << 14 | (b[o + 2] & 0x7f) << 7 | (b[o + 3] & 0x7f);

async function readID3(file) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return null;
  const ver = head[3];
  const size = syncsafe(head, 6);
  const b = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
  const out = {};
  let p = 0;
  if (head[5] & 0x40 && ver >= 3) { // extended header
    const ext = ver === 4 ? syncsafe(b, 0) : (b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3]) + 4;
    p = ext;
  }
  const idLen = ver === 2 ? 3 : 4, hdrLen = ver === 2 ? 6 : 10;
  while (p + hdrLen < b.length) {
    const id = latin.decode(b.subarray(p, p + idLen));
    if (!/^[A-Z0-9]+$/.test(id)) break;
    let fsize;
    if (ver === 2) fsize = b[p + 3] << 16 | b[p + 4] << 8 | b[p + 5];
    else if (ver === 4) fsize = syncsafe(b, p + 4);
    else fsize = (b[p + 4] << 24 | b[p + 5] << 16 | b[p + 6] << 8 | b[p + 7]) >>> 0;
    const d = b.subarray(p + hdrLen, p + hdrLen + fsize);
    p += hdrLen + fsize;
    if (!fsize) continue;
    const enc = d[0];
    switch (id) {
      case 'TIT2': case 'TT2': out.title = decText(enc, d.subarray(1)); break;
      case 'TPE1': case 'TP1': out.artist = decText(enc, d.subarray(1)); break;
      case 'TALB': case 'TAL': out.album = decText(enc, d.subarray(1)); break;
      case 'USLT': case 'ULT': {
        const dl = termLen(d, 4, enc);
        const skip = 4 + dl + (enc === 1 || enc === 2 ? 2 : 1);
        out.lyrics = decText(enc, d.subarray(skip));
        break;
      }
      case 'APIC': case 'PIC': {
        if (out.cover) break;
        let q = 1, mime;
        if (id === 'PIC') { const f = latin.decode(d.subarray(1, 4)).toLowerCase(); mime = f === 'png' ? 'image/png' : 'image/jpeg'; q = 4; }
        else { const ml = termLen(d, 1, 0); mime = latin.decode(d.subarray(1, 1 + ml)) || 'image/jpeg'; q = 1 + ml + 1; }
        q += 1; // picture type
        q += termLen(d, q, enc) + (enc === 1 || enc === 2 ? 2 : 1);
        if (!mime.includes('/')) mime = 'image/' + mime.toLowerCase();
        out.cover = new Blob([d.slice(q)], { type: mime });
        break;
      }
    }
  }
  return out;
}

async function readFLAC(file) {
  const sig = latin.decode(new Uint8Array(await file.slice(0, 4).arrayBuffer()));
  if (sig !== 'fLaC') return null;
  const out = {};
  let p = 4;
  for (let n = 0; n < 64; n++) {
    const h = new Uint8Array(await file.slice(p, p + 4).arrayBuffer());
    if (h.length < 4) break;
    const last = h[0] & 0x80, type = h[0] & 0x7f, len = h[1] << 16 | h[2] << 8 | h[3];
    if (type === 4 || type === 6) {
      const b = new Uint8Array(await file.slice(p + 4, p + 4 + len).arrayBuffer());
      const dv = new DataView(b.buffer);
      if (type === 4) {
        let q = 0;
        const vl = dv.getUint32(q, true); q += 4 + vl;
        const cnt = dv.getUint32(q, true); q += 4;
        for (let i = 0; i < cnt && q < b.length; i++) {
          const l = dv.getUint32(q, true); q += 4;
          const s = utf8.decode(b.subarray(q, q + l)); q += l;
          const k = s.indexOf('=');
          const key = s.slice(0, k).toUpperCase(), val = s.slice(k + 1);
          if (key === 'TITLE') out.title = val;
          else if (key === 'ARTIST') out.artist = out.artist ? out.artist + ', ' + val : val;
          else if (key === 'ALBUM') out.album = val;
          else if (key === 'LYRICS' || key === 'UNSYNCEDLYRICS') out.lyrics = val;
        }
      } else if (!out.cover) {
        let q = 4;
        const ml = dv.getUint32(q); q += 4;
        const mime = latin.decode(b.subarray(q, q + ml)); q += ml;
        const dl = dv.getUint32(q); q += 4 + dl + 16;
        const datalen = dv.getUint32(q); q += 4;
        out.cover = new Blob([b.slice(q, q + datalen)], { type: mime || 'image/jpeg' });
      }
    }
    p += 4 + len;
    if (last) break;
  }
  return out;
}

async function readMP4(file) {
  const h = new Uint8Array(await file.slice(4, 8).arrayBuffer());
  if (latin.decode(h) !== 'ftyp') return null;
  // find moov among top-level atoms
  let p = 0, moov = null;
  for (let n = 0; n < 200 && p < file.size; n++) {
    const hb = new DataView(await file.slice(p, p + 16).arrayBuffer());
    if (hb.byteLength < 8) break;
    let size = hb.getUint32(0);
    const type = latin.decode(new Uint8Array(hb.buffer, 4, 4));
    if (size === 1) size = Number(hb.getBigUint64(8));
    else if (size === 0) size = file.size - p;
    if (type === 'moov') { if (size < 64 * 1024 * 1024) moov = new Uint8Array(await file.slice(p, p + size).arrayBuffer()); break; }
    if (size < 8) break;
    p += size;
  }
  if (!moov) return {};
  const dv = new DataView(moov.buffer);
  const out = {};
  const readItem = (type, s, e) => {
    // child 'data' atom: size(4) 'data'(4) flags(4) locale(4) payload
    if (s + 16 > e) return;
    const dtype = dv.getUint32(s + 8) & 0xffffff;
    const payload = moov.subarray(s + 16, s + dv.getUint32(s));
    const txt = () => utf8.decode(payload);
    if (type === '©nam') out.title = txt();
    else if (type === '©ART' || (type === 'aART' && !out.artist)) out.artist = txt();
    else if (type === '©alb') out.album = txt();
    else if (type === '©lyr') out.lyrics = txt();
    else if (type === 'covr') out.cover = new Blob([payload.slice()], { type: dtype === 14 ? 'image/png' : 'image/jpeg' });
  };
  const walk2 = (start, end, path) => {
    let q = start;
    while (q + 8 <= end) {
      const size = dv.getUint32(q);
      const type = latin.decode(moov.subarray(q + 4, q + 8));
      if (size < 8 || q + size > end) break;
      if (path === 'ilst') readItem(type, q + 8, q + size);
      else if (type === 'meta') walk2(q + 12, q + size, 'meta');
      else if (['moov', 'udta', 'ilst'].includes(type)) walk2(q + 8, q + size, type);
      q += size;
    }
  };
  walk2(0, moov.length, '');
  return out;
}

export async function readTags(file) {
  try {
    return (await readID3(file)) || (await readFLAC(file)) || (await readMP4(file)) || {};
  } catch (e) {
    console.warn('tag read failed', e);
    return {};
  }
}

export function parseFileName(name) {
  const base = name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_/g, ' ').trim();
  const m = base.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (m) return { artist: m[1].trim(), title: m[2].trim() };
  return { title: base };
}

export function probeDuration(blob) {
  return new Promise(res => {
    const a = document.createElement('audio');
    a.preload = 'metadata';
    const u = URL.createObjectURL(blob);
    let done = false;
    const fin = d => { if (done) return; done = true; URL.revokeObjectURL(u); a.removeAttribute('src'); res(isFinite(d) && d > 0 ? d : 0); };
    a.onloadedmetadata = () => {
      if (a.duration === Infinity) { a.currentTime = 1e7; a.ontimeupdate = () => fin(a.duration); }
      else fin(a.duration);
    };
    a.onerror = () => fin(0);
    setTimeout(() => fin(a.duration), 10000);
    a.src = u;
  });
}

// Grab a frame from a video to use as the cover.
export function videoFrame(blob, at = 1) {
  return new Promise(res => {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    const u = URL.createObjectURL(blob);
    let done = false;
    const fin = b => { if (done) return; done = true; URL.revokeObjectURL(u); res(b); };
    v.onloadeddata = () => { v.currentTime = Math.min(at, (v.duration || 2) / 2); };
    v.onseeked = () => {
      try {
        const s = Math.min(v.videoWidth, v.videoHeight) || 0;
        if (!s) return fin(null);
        const c = document.createElement('canvas');
        c.width = c.height = 512;
        c.getContext('2d').drawImage(v, (v.videoWidth - s) / 2, (v.videoHeight - s) / 2, s, s, 0, 0, 512, 512);
        c.toBlob(b => fin(b), 'image/jpeg', 0.85);
      } catch { fin(null); }
    };
    v.onerror = () => fin(null);
    setTimeout(() => fin(null), 8000);
    v.src = u;
  });
}

// Downscale any image to a square cover.
export async function squareImage(blob, size = 600) {
  try {
    const bmp = await createImageBitmap(blob);
    const s = Math.min(bmp.width, bmp.height);
    const c = document.createElement('canvas');
    c.width = c.height = Math.min(size, s);
    c.getContext('2d').drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, c.width, c.height);
    return await new Promise(r => c.toBlob(r, 'image/jpeg', 0.88));
  } catch { return blob; }
}

// Scan MP3 frames: the real length, and the Xing/Info header frame if its frame count is wrong
// (some converters write a header that doubles the length; Safari then shows and seeks wrong).
export async function mp3Fix(blob) {
  const u = new Uint8Array(await blob.arrayBuffer()), n = u.length;
  let p = 0;
  if (u[0] === 0x49 && u[1] === 0x44 && u[2] === 0x33) p = 10 + (((u[6] & 127) << 21) | ((u[7] & 127) << 14) | ((u[8] & 127) << 7) | (u[9] & 127)) + (u[5] & 0x10 ? 10 : 0);
  const B1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], B2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  let samples = 0, rate = 0, first = -1, firstLen = 0, frames = 0, spf1 = 0;
  while (p + 4 <= n) {
    if (u[p] !== 0xFF || (u[p + 1] & 0xE0) !== 0xE0) { p++; continue; }
    const ver = (u[p + 1] >> 3) & 3, lay = (u[p + 1] >> 1) & 3, bi = u[p + 2] >> 4, si = (u[p + 2] >> 2) & 3, pad = (u[p + 2] >> 1) & 1;
    if (ver === 1 || lay !== 1 || bi === 0 || bi === 15 || si === 3) { p++; continue; }
    const sr = SR[ver][si], br = (ver === 3 ? B1 : B2)[bi] * 1000, spf = ver === 3 ? 1152 : 576;
    const len = Math.floor((ver === 3 ? 144 : 72) * br / sr) + pad;
    if (p + len > n + 4) break;
    if (first < 0) { first = p; firstLen = len; spf1 = spf; }
    frames++; samples += spf; rate = sr; p += len;
  }
  if (!rate || frames < 10) return null;
  const head = u.subarray(first, first + firstLen);
  let x = -1;
  for (let i = 0; i < head.length - 12; i++) {
    const c = String.fromCharCode(head[i], head[i + 1], head[i + 2], head[i + 3]);
    if (c === 'Xing' || c === 'Info' || c === 'VBRI') { x = i; break; }
  }
  if (x < 0) return { dur: samples / rate, cut: null };
  const dur = (samples - spf1) / rate;
  const tag = String.fromCharCode(head[x], head[x + 1], head[x + 2], head[x + 3]);
  let told = 0;
  const be = i => ((head[i] << 24) | (head[i + 1] << 16) | (head[i + 2] << 8) | head[i + 3]) >>> 0;
  if (tag === 'VBRI') told = be(x + 14);
  else if (be(x + 4) & 1) told = be(x + 8);
  const bad = !told || Math.abs(told - (frames - 1)) > Math.max(5, frames * 0.02);
  return { dur, cut: bad ? [first, firstLen] : null };
}
