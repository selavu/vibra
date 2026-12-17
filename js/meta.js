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

// Scan MP3 frames for the real length. Safari takes the length (and the time while playing) from the
// Xing/Info header; some converters write a wrong one (the song shows twice as long), and a VBR file
// without one makes the time jump on pause/seek. → { dur, blob } — blob only when the file was repaired:
// CBR: the bad header frame is dropped; VBR: a correct header frame is put in its place.
export async function mp3Fix(blob) {
  const u = new Uint8Array(await blob.arrayBuffer()), n = u.length;
  let p = 0;
  if (u[0] === 0x49 && u[1] === 0x44 && u[2] === 0x33) p = 10 + (((u[6] & 127) << 21) | ((u[7] & 127) << 14) | ((u[8] & 127) << 7) | (u[9] & 127)) + (u[5] & 0x10 ? 10 : 0);
  const B1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], B2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  const frames = []; // [pos, len, bitrateIndex]
  let rate = 0, spf = 1152, ver0 = 3, mono = false;
  while (p + 4 <= n) {
    if (u[p] !== 0xFF || (u[p + 1] & 0xE0) !== 0xE0) { p++; continue; }
    const ver = (u[p + 1] >> 3) & 3, lay = (u[p + 1] >> 1) & 3, bi = u[p + 2] >> 4, si = (u[p + 2] >> 2) & 3, pad = (u[p + 2] >> 1) & 1;
    if (ver === 1 || lay !== 1 || bi === 0 || bi === 15 || si === 3) { p++; continue; }
    const sr = SR[ver][si], br = (ver === 3 ? B1 : B2)[bi] * 1000;
    const len = Math.floor((ver === 3 ? 144 : 72) * br / sr) + pad;
    if (p + len > n + 4) break;
    // a real frame is followed by another frame (or the end): skips false syncs in junk data
    if (p + len + 2 < n && !(u[p + len] === 0xFF && (u[p + len + 1] & 0xE0) === 0xE0) && frames.length < 3) { p++; continue; }
    frames.push([p, len, bi, ver * 4 + si, (u[p + 3] >> 6) === 3]); p += len;
  }
  if (frames.length < 10) return null;
  // trust only frames of the file's main format (a false "frame" in tags or junk can have another one),
  // and only when they cover nearly the whole file — otherwise leave the file and its length alone
  const cnt = new Map(); for (const f of frames) cnt.set(f[3], (cnt.get(f[3]) || 0) + 1);
  const key = [...cnt].sort((a, b) => b[1] - a[1])[0][0];
  const first = frames.findIndex(f => f[3] === key);
  frames.splice(0, first);
  for (let i = frames.length - 1; i >= 0; i--) if (frames[i][3] !== key) frames.splice(i, 1);
  const covered = frames.reduce((a, f) => a + f[1], 0);
  if (frames.length < 10 || covered < (n - frames[0][0]) * 0.85) return null;
  { const ver = key >> 2, si = key & 3; rate = SR[ver][si]; spf = ver === 3 ? 1152 : 576; ver0 = ver; mono = frames[0][4]; }
  const [f0, l0] = frames[0];
  const side = ver0 === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
  const tagAt = f0 + 4 + side;
  const tag = String.fromCharCode(u[tagAt], u[tagAt + 1], u[tagAt + 2], u[tagAt + 3]);
  const vbri = String.fromCharCode(u[f0 + 36], u[f0 + 37], u[f0 + 38], u[f0 + 39]) === 'VBRI';
  const hasHead = tag === 'Xing' || tag === 'Info' || vbri;
  const audio = hasHead ? frames.slice(1) : frames;
  const dur = audio.length * spf / rate;
  const be = i => ((u[i] << 24) | (u[i + 1] << 16) | (u[i + 2] << 8) | u[i + 3]) >>> 0;
  const told = vbri ? be(f0 + 50) : hasHead && (be(tagAt + 4) & 1) ? be(tagAt + 8) : 0;
  const cbr = audio.every(f => f[2] === audio[0][2]);
  // a VBR file needs the seek table (TOC): without it iPhone reads the file from the start on every seek
  const hasToc = vbri || (hasHead && (be(tagAt + 4) & 4));
  if (hasHead && Math.abs(told - audio.length) <= Math.max(3, audio.length * 0.01) && (cbr || hasToc)) return { dur, blob: null };
  if (!hasHead && cbr) return { dur, blob: null };
  const type = 'audio/mpeg';
  if (cbr) return { dur, blob: new Blob([blob.slice(0, f0), blob.slice(f0 + l0)], { type }) };
  // VBR: write a fresh Xing frame (frame count, byte count, seek table) using the first audio frame's header
  const a0 = audio[0][0];
  let len = 0, hb = 0;
  for (let b = 1; b < 15 && len < side + 4 + 120; b++) { hb = b; len = Math.floor((ver0 === 3 ? 144 : 72) * (ver0 === 3 ? B1 : B2)[b] * 1000 / rate); }
  const x = new Uint8Array(len);
  x[0] = u[a0]; x[1] = u[a0 + 1] | 1; x[2] = (hb << 4) | (u[a0 + 2] & 0x0C); x[3] = u[a0 + 3];
  const bytes = n - a0 + len;
  x.set([0x58, 0x69, 0x6E, 0x67, 0, 0, 0, 7], 4 + side);
  const w = (o, v) => { x[o] = v >>> 24; x[o + 1] = (v >>> 16) & 255; x[o + 2] = (v >>> 8) & 255; x[o + 3] = v & 255; };
  w(4 + side + 8, audio.length); w(4 + side + 12, bytes);
  for (let i = 0; i < 100; i++) {
    const f = audio[Math.min(audio.length - 1, Math.floor(audio.length * i / 100))];
    x[4 + side + 16 + i] = Math.min(255, Math.floor(256 * (f[0] - a0 + len) / bytes));
  }
  return { dur, blob: new Blob([blob.slice(0, hasHead ? f0 : a0), x, blob.slice(a0)], { type }) };
}

// The real length of an M4A/MP4 file. YouTube audio is "fragmented" MP4, whose header Safari can misread
// (the song shows twice as long): sum the fragments (sidx index, or each fragment's samples).
export async function mp4Dur(blob) {
  const v = new DataView(await blob.arrayBuffer()), n = v.byteLength;
  const u32 = o => v.getUint32(o), u64 = o => v.getUint32(o) * 4294967296 + v.getUint32(o + 4);
  const typ = o => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  let mdhd = 0, scale = 0, sidx = 0, trunSum = 0, trexDef = 0, frag = false;
  const walk = (a, b, tfhdDef) => {
    for (let p = a; p + 8 <= b;) {
      let size = u32(p), hdr = 8; const t = typ(p + 4);
      if (size === 1) { size = u64(p + 8); hdr = 16; } else if (size === 0) size = b - p;
      if (size < 8 || p + size > b) break;
      const c = p + hdr;
      if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'mvex'].includes(t)) walk(c, p + size);
      else if (t === 'moof') { frag = true; walk(c, p + size); }
      else if (t === 'traf') { const box = { def: trexDef }; walkTraf(c, p + size, box); }
      else if (t === 'mdhd') { const ver = v.getUint8(c); if (ver === 1) { scale = u32(c + 20); mdhd = u64(c + 24); } else { scale = u32(c + 12); mdhd = u32(c + 16); } }
      else if (t === 'trex') trexDef = u32(c + 12);
      else if (t === 'sidx' && !sidx) {
        const ver = v.getUint8(c), ts = u32(c + 8); let q = c + 12 + (ver ? 16 : 8) + 2;
        const cnt = v.getUint16(q); q += 2; let sum = 0;
        for (let i = 0; i < cnt; i++) { sum += u32(q + 4); q += 12; }
        if (ts) sidx = sum / ts;
      }
      p += size;
    }
  };
  const walkTraf = (a, b, box) => {
    for (let p = a; p + 8 <= b;) {
      const size = u32(p), t = typ(p + 4), c = p + 8;
      if (size < 8) break;
      if (t === 'tfhd') { const fl = u32(c) & 0xffffff; let q = c + 8; if (fl & 1) q += 8; if (fl & 2) q += 4; if (fl & 8) box.def = u32(q); }
      if (t === 'trun') {
        const fl = u32(c) & 0xffffff, cnt = u32(c + 4); let q = c + 8; if (fl & 1) q += 4; if (fl & 4) q += 4;
        const per = ((fl & 0x100) ? 4 : 0) + ((fl & 0x200) ? 4 : 0) + ((fl & 0x400) ? 4 : 0) + ((fl & 0x800) ? 4 : 0);
        if (fl & 0x100) for (let i = 0; i < cnt; i++) trunSum += u32(q + i * per);
        else trunSum += cnt * box.def;
      }
      p += size;
    }
  };
  walk(0, n);
  if (sidx) return sidx;
  if (frag && trunSum && scale) return trunSum / scale;
  return scale ? mdhd / scale : 0;
}

// YouTube audio comes as "fragmented" MP4 (many small pieces, no index of where each moment is). iPhone
// seeks in such a file slowly and can misread its length. Repack it into a plain MP4 with one full sample
// table (exact length, instant seeking). Returns a new blob, or null when the file is not fragmented.
export async function mp4Flat(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer()), v = new DataView(buf.buffer), n = buf.length;
  const u32 = o => v.getUint32(o), typ = o => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  const boxes = (a, b) => {
    const out = [];
    for (let p = a; p + 8 <= b;) {
      let size = u32(p), hdr = 8;
      if (size === 1) { size = u32(p + 8) * 4294967296 + u32(p + 12); hdr = 16; } else if (size === 0) size = b - p;
      if (size < 8 || p + size > b) break;
      out.push({ t: typ(p + 4), p, c: p + hdr, e: p + size });
      p += size;
    }
    return out;
  };
  const find = (list, t) => list.find(x => x.t === t);
  const top = boxes(0, n);
  const moov = find(top, 'moov');
  if (!moov || !top.some(x => x.t === 'moof')) return null;
  const mk = boxes(moov.c, moov.e);
  const traks = mk.filter(x => x.t === 'trak');
  if (traks.length !== 1) return null;
  const trak = boxes(traks[0].c, traks[0].e), mdia = find(trak, 'mdia');
  if (!mdia) return null;
  const md = boxes(mdia.c, mdia.e), mdhd = find(md, 'mdhd'), hdlr = find(md, 'hdlr'), minf = find(md, 'minf');
  if (!mdhd || !hdlr || !minf || typ(hdlr.c + 8) !== 'soun') return null;
  const mi = boxes(minf.c, minf.e), stbl = find(mi, 'stbl');
  const stsd = stbl && find(boxes(stbl.c, stbl.e), 'stsd');
  if (!stsd) return null;
  const mver = buf[mdhd.c];
  const scale = mver === 1 ? u32(mdhd.c + 20) : u32(mdhd.c + 12);
  const lang = mver === 1 ? v.getUint16(mdhd.c + 32) : v.getUint16(mdhd.c + 20);
  let trexDur = 0, trexSize = 0;
  const mvex = find(mk, 'mvex'), trex = mvex && find(boxes(mvex.c, mvex.e), 'trex');
  if (trex) { trexDur = u32(trex.c + 12); trexSize = u32(trex.c + 16); }
  // every sample: where its bytes are, how big, how long
  const offs = [], sizes = [], durs = [];
  for (const moof of top.filter(x => x.t === 'moof')) {
    for (const traf of boxes(moof.c, moof.e).filter(x => x.t === 'traf')) {
      const tb = boxes(traf.c, traf.e), tfhd = find(tb, 'tfhd');
      if (!tfhd) return null;
      const fl = u32(tfhd.c) & 0xffffff; let q = tfhd.c + 8;
      let base = moof.p, dDur = trexDur, dSize = trexSize;
      if (fl & 1) { base = u32(q) * 4294967296 + u32(q + 4); q += 8; }
      if (fl & 2) q += 4;
      if (fl & 8) { dDur = u32(q); q += 4; }
      if (fl & 0x10) { dSize = u32(q); q += 4; }
      let next = base;
      for (const trun of tb.filter(x => x.t === 'trun')) {
        const tf = u32(trun.c) & 0xffffff, cnt = u32(trun.c + 4); let r = trun.c + 8;
        let at = next;
        if (tf & 1) { at = base + v.getInt32(r); r += 4; }
        if (tf & 4) r += 4;
        for (let i = 0; i < cnt; i++) {
          let d = dDur, s = dSize;
          if (tf & 0x100) { d = u32(r); r += 4; }
          if (tf & 0x200) { s = u32(r); r += 4; }
          if (tf & 0x400) r += 4;
          if (tf & 0x800) r += 4;
          if (at + s > n) return null;
          offs.push(at); sizes.push(s); durs.push(d); at += s;
        }
        next = at;
      }
    }
  }
  if (offs.length < 10 || !scale) return null;
  // write the plain file: ftyp, moov (full sample table, one chunk), mdat
  const be = x => [x >>> 24, (x >>> 16) & 255, (x >>> 8) & 255, x & 255];
  const cat = parts => { const len = parts.reduce((a, x) => a + x.length, 0), o = new Uint8Array(len); let p = 0; for (const x of parts) { o.set(x, p); p += x.length; } return o; };
  const box = (t, ...parts) => { const body = cat(parts.map(x => x instanceof Uint8Array ? x : new Uint8Array(x))); return cat([new Uint8Array([...be(body.length + 8), ...[...t].map(c => c.charCodeAt(0))]), body]); };
  const full = (t, ver, flags, ...parts) => box(t, [ver, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...parts);
  const total = durs.reduce((a, x) => a + x, 0);
  if (total > 0xffffffff) return null;
  const matrix = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].flatMap(be);
  const stts = []; for (const d of durs) { const l = stts[stts.length - 1]; if (l && l[1] === d) l[0]++; else stts.push([1, d]); }
  const dataLen = sizes.reduce((a, x) => a + x, 0);
  const build = mdatAt => box('moov',
    full('mvhd', 0, 0, be(0), be(0), be(scale), be(total), be(0x00010000), [1, 0, 0, 0], new Array(8).fill(0), matrix, new Array(24).fill(0), be(2)),
    box('trak',
      full('tkhd', 0, 3, be(0), be(0), be(1), be(0), be(total), new Array(8).fill(0), [0, 0, 0, 0, 1, 0, 0, 0], matrix, be(0), be(0)),
      box('mdia',
        full('mdhd', 0, 0, be(0), be(0), be(scale), be(total), [lang >> 8, lang & 255, 0, 0]),
        buf.subarray(hdlr.p, hdlr.e),
        box('minf',
          ...mi.filter(x => x.t === 'smhd' || x.t === 'dinf').map(x => buf.subarray(x.p, x.e)),
          ...(find(mi, 'dinf') ? [] : [box('dinf', full('dref', 0, 0, be(1), full('url ', 0, 1)))]),
          box('stbl',
            buf.subarray(stsd.p, stsd.e),
            full('stts', 0, 0, be(stts.length), stts.flatMap(([c, d]) => [...be(c), ...be(d)])),
            full('stsc', 0, 0, be(1), be(1), be(offs.length), be(1)),
            full('stsz', 0, 0, be(0), be(sizes.length), sizes.flatMap(be)),
            full('stco', 0, 0, be(1), be(mdatAt)))))));
  const ftyp = box('ftyp', [...'M4A '].map(c => c.charCodeAt(0)), be(0), [...'M4A mp42isom'].map(c => c.charCodeAt(0)));
  const moovLen = build(0).length;
  const mdatAt = ftyp.length + moovLen + 8;
  const data = new Uint8Array(dataLen); let p = 0;
  for (let i = 0; i < offs.length; i++) { data.set(buf.subarray(offs[i], offs[i] + sizes[i]), p); p += sizes[i]; }
  return { blob: new Blob([ftyp, build(mdatAt), new Uint8Array([...be(dataLen + 8), 0x6d, 0x64, 0x61, 0x74]), data], { type: 'audio/mp4' }), dur: total / scale };
}
