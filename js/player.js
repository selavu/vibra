import { db } from './db.js';
import { mp3Fix, mp4Dur, mp4Flat } from './meta.js';

export const BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const PRESETS = {
  flat:       [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass:       [7, 6, 5, 3, 1, 0, 0, 0, 0, 0],
  bassplus:   [10, 9, 7, 4, 1, 0, -1, -1, 0, 0],
  treble:     [0, 0, 0, 0, 0, 1, 3, 5, 6, 7],
  vocal:      [-3, -2, -1, 1, 4, 5, 4, 2, 0, -1],
  rock:       [5, 4, 2, -1, -2, -1, 2, 3, 4, 5],
  pop:        [-1, 1, 3, 4, 3, 0, -1, -1, 0, 1],
  electronic: [6, 5, 1, 0, -2, 1, 0, 2, 4, 5],
  hiphop:     [6, 5, 2, 3, -1, -1, 1, 0, 2, 3],
  classical:  [4, 3, 2, 1, -1, -1, 0, 2, 3, 4],
  jazz:       [3, 2, 1, 2, -1, -1, 0, 1, 2, 3],
  loudness:   [6, 4, 0, 0, -2, 0, -1, -3, 3, 5],
  night:      [-2, -1, 0, 1, 2, 2, 1, 0, -2, -4],
};

// Tell iOS this is music playback: keeps playing in background / with the silent switch on.
try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
// The microphone can't record in the 'playback' category → switch while recording.
export function setRecording(on) {
  try { if (navigator.audioSession) navigator.audioSession.type = on ? 'play-and-record' : 'playback'; } catch {}
}

// ======================================================================================================
// The engine. On iPhone an <audio> element fades out ~0.5 s on every pause and starts ~0.3 s late, and
// nothing a page does stops that. So songs are decoded into memory and played through Web Audio:
// pause, play, seek and track changes act on the very same instant, with no fade (like a native app).
// The <audio> element is kept only for what Web Audio can't do: playing while the app is in the
// background / the phone is locked (lock-screen controls), the first second of a song that is still
// being decoded, and very long files (podcasts) that would not fit in memory.
// ======================================================================================================
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const MAX_DECODE = 9 * 60; // seconds; longer files play on the element only (a decoded minute is ~10 MB)

let cfg = { eqOn: false, eq: PRESETS.flat.slice(), skipSec: 15 };
let getTrack = () => null, onPlayed = () => {}, onMeta = () => {}, coverUrl = () => null;
const subs = new Set();

export const state = {
  queue: [],        // track ids in play order
  original: [],     // order before shuffle
  index: -1,
  shuffle: false,
  repeat: 'off',    // off | all | one
  playing: false,
  get current() { return this.queue[this.index] || null; },
};

// screen updates are gathered and sent in the next frame: the sound is never held up by a redraw
let pend = null;
function emit(kind = 'state') {
  if (pend) { if (kind === 'state') pend = 'state'; return; }
  pend = kind;
  const go = () => { if (!pend) return; const k = pend; pend = null; subs.forEach(f => f(k)); };
  requestAnimationFrame(go); setTimeout(go, 60);
}
export function subscribe(f) { subs.add(f); return () => subs.delete(f); }
export function init(opts) {
  getTrack = opts.getTrack; onPlayed = opts.onPlayed; coverUrl = opts.coverUrl; onMeta = opts.onMeta || onMeta;
  Object.assign(cfg, opts.config || {});
  state.shuffle = !!opts.shuffle; state.repeat = opts.repeat || 'off';
}
export function configure(c) { Object.assign(cfg, c); applyEq(); }

// ---------- Web Audio: context, EQ ----------
let ctx = null, filters = [], master = null;
function ac() {
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  ctx = new AC({ latencyHint: 'interactive' });
  filters = BANDS.map((f, i) => {
    const b = ctx.createBiquadFilter();
    b.type = i === 0 ? 'lowshelf' : i === BANDS.length - 1 ? 'highshelf' : 'peaking';
    b.frequency.value = f; b.Q.value = 1.1; b.gain.value = 0;
    return b;
  });
  filters.reduce((a, b) => (a.connect(b), b));
  master = ctx.createGain();
  filters[filters.length - 1].connect(master); master.connect(ctx.destination);
  applyEq();
  // a call, Siri or another app can interrupt it: carry on when we should be playing
  ctx.onstatechange = () => { if (ctx.state !== 'running' && want && mode === 'wa' && !document.hidden) ctx.resume().catch(() => {}); };
  return ctx;
}
export function applyEq() { filters.forEach((f, i) => { f.gain.value = cfg.eqOn ? (cfg.eq[i] || 0) : 0; }); }
export const hasGraph = () => false;

// ---------- decoded songs (current, next, previous) ----------
const bufs = new Map(); // id → { p: Promise<AudioBuffer|null>, buf }
function decode(id) {
  const have = bufs.get(id);
  if (have) return have.p;
  const t = getTrack(id);
  if (!id || (t?.duration || 0) > MAX_DECODE) return Promise.resolve(null);
  const e = { buf: null, p: null };
  e.p = (async () => {
    try {
      const blob = await db.blob(id);
      if (!blob) return null;
      const data = await blob.arrayBuffer();
      const buf = await new Promise((res, rej) => ac().decodeAudioData(data, res, rej));
      e.buf = buf;
      // the decoded length is the true one: correct a wrong stored length (broken file headers)
      const tr = getTrack(id);
      if (tr && buf.duration > 1 && (Math.abs((tr.realDur || tr.duration || 0) - buf.duration) > 1)) {
        tr.realDur = buf.duration; tr.duration = Math.round(buf.duration); onMeta(tr); if (id === state.current) emit('time');
      }
      return buf;
    } catch (err) { console.warn('decode', id, err); return null; }
  })();
  bufs.set(id, e);
  trimBufs();
  return e.p;
}
const bufOf = id => bufs.get(id)?.buf || null;
const nextIndex = () => state.repeat === 'one' ? state.index : state.index + 1 < state.queue.length ? state.index + 1 : state.repeat === 'all' ? 0 : -1;
const prevIndex = () => state.index > 0 ? state.index - 1 : state.repeat === 'all' ? state.queue.length - 1 : -1;
// keep the current song, the next one, and the previous one if memory allows (~11 min of audio in all)
function trimBufs() {
  const keep = [state.current, state.queue[nextIndex()], state.queue[prevIndex()]].filter(Boolean);
  let total = 0;
  const ok = new Set(keep.filter(id => { const d = bufOf(id)?.duration || getTrack(id)?.duration || 0; if (id !== state.current && total + d > 660) return false; total += d; return true; }));
  for (const id of [...bufs.keys()]) if (!ok.has(id)) bufs.delete(id);
}
let preT = 0;
function preload() {
  clearTimeout(preT);
  preT = setTimeout(async () => {
    for (const id of [state.queue[nextIndex()], state.queue[prevIndex()]]) {
      if (!id || id === state.current || bufs.has(id)) continue;
      const used = [...bufs.values()].reduce((a, e) => a + (e.buf?.duration || 0), 0);
      if (used + (getTrack(id)?.duration || 240) > 660) continue;
      await decode(id);
    }
    trimBufs();
  }, 600);
}

// ---------- the element (background, lock screen, long files, first moment of a new song) ----------
const media = new Audio();
media.preload = 'auto'; media.setAttribute('playsinline', '');
export const el = media;
let elUrl = null, elId = null;
async function elLoad(id) {
  if (elId === id && media.getAttribute('src')) return true;
  const blob = await db.blob(id);
  if (!blob || state.current !== id) return false;
  if (elUrl) URL.revokeObjectURL(elUrl);
  elUrl = URL.createObjectURL(blob); elId = id;
  media.src = elUrl;
  return true;
}
// unloading cuts the sound at once (a plain pause() fades out on iPhone)
function elKill() {
  if (!media.getAttribute('src')) return;
  media.muted = true;
  try { media.pause(); } catch {}
  media.removeAttribute('src'); media.load();
  elId = null;
  if (elUrl) { URL.revokeObjectURL(elUrl); elUrl = null; }
  media.muted = false;
}
function elSeek(t) { const go = () => { try { media.currentTime = t; } catch {} }; media.readyState >= 1 ? go() : media.addEventListener('loadedmetadata', go, { once: true }); }

// ---------- playback ----------
let mode = 'wa';         // where the current song plays: 'wa' (Web Audio) or 'el' (element)
let want = false;        // the user wants sound
let src = null, startAt = 0, offset = 0; // Web Audio: source node, ctx time of position 0, paused position
let listened = 0, lastPos = 0;

export const position = () => {
  if (mode === 'el') return media.getAttribute('src') ? (media.seeking && seekTarget != null ? seekTarget : media.currentTime) : offset;
  return src ? Math.max(0, ctx.currentTime - startAt) : offset;
};
let seekTarget = null;
export const duration = () => {
  const b = bufOf(state.current);
  if (b) return b.duration;
  const t = getTrack(state.current), d = media.duration;
  if (mode === 'el' && isFinite(d) && d > 0) {
    // a broken header can make the element think the song is far longer: trust a sane stored length
    if (t?.realDur && t.realDur > d * 0.35 && t.realDur < d * 0.97) return t.realDur;
    return d;
  }
  return t?.realDur || t?.duration || 0;
};

function waStop() {
  if (!src) return;
  const s = src; src = null; s.onended = null;
  try { s.stop(); } catch {}
  try { s.disconnect(); } catch {}
}
function waStart(at) {
  const buf = bufOf(state.current);
  if (!buf) return false;
  waStop();
  const c = ac();
  if (c.state !== 'running') c.resume().catch(() => {});
  at = Math.max(0, Math.min(at, buf.duration - 0.05));
  const s = c.createBufferSource();
  s.buffer = buf; s.connect(filters[0]);
  s.onended = () => { if (src !== s) return; src = null; offset = buf.duration; if (want) endOfSong(); };
  s.start(0, at);
  src = s; startAt = c.currentTime - at; offset = at; mode = 'wa';
  return true;
}
// move the song that plays on the element over to Web Audio, at the same spot
// tap: true when called from a tap (iOS lets a tap restart the Web Audio clock)
function toWA(tap = false) {
  if (mode !== 'el' || !bufOf(state.current) || document.hidden) return false;
  if (!tap && want && ac().state !== 'running') return false; // no clock and no tap: stay on the element
  const at = media.getAttribute('src') ? media.currentTime : offset;
  elKill();
  mode = 'wa'; offset = at;
  if (want) waStart(at);
  return true;
}

export function play() {
  const id = state.current;
  if (!id) return;
  want = true; state.playing = true;
  if (mode === 'wa' && bufOf(id) && !document.hidden) waStart(offset);
  else if (!toWA(true)) playOnElement(id);
  emit(); tick();
}
async function playOnElement(id) {
  const at = position();
  mode = 'el';
  if (!(await elLoad(id)) || !want || state.current !== id) return;
  if (Math.abs(media.currentTime - at) > 0.3) elSeek(at);
  media.muted = false;
  media.play().catch(e => { console.warn(e); if (want && state.current === id && mode === 'el') { want = false; state.playing = false; emit(); } });
  // once decoded, carry on through Web Audio (instant controls from then on)
  decode(id).then(b => { if (b && state.current === id && mode === 'el' && !document.hidden) toWA(); });
}
export function pause() {
  want = false; state.playing = false;
  if (mode === 'wa') { offset = position(); waStop(); }
  else if (bufOf(state.current) && !document.hidden) { offset = media.currentTime; elKill(); mode = 'wa'; }
  else { offset = media.currentTime; media.pause(); }
  emit();
}
export function toggle() { state.playing ? pause() : play(); }
export function stop() { want = false; state.playing = false; waStop(); elKill(); emit(); }
export function seek(t) {
  if (!state.current || !isFinite(t)) return;
  t = Math.max(0, Math.min(t, (duration() || Infinity) - 0.05));
  lastPos = t;
  if (mode === 'el' && !toWA(true)) { seekTarget = t; elSeek(t); offset = t; }
  else { offset = t; if (want) waStart(t); }
  emit('time');
}
export function skip(dir) { if (state.current) seek(position() + dir * (+cfg.skipSec || 15)); }

let loadTok = 0;
async function load(i, autoplay = true) {
  const tok = ++loadTok;
  saveListen(); listened = 0;
  state.index = i;
  const id = state.current;
  if (!id) { stop(); return; }
  waStop(); elKill();
  offset = 0; lastPos = 0; seekTarget = null;
  mode = bufOf(id) ? 'wa' : 'el';
  updateSession();
  if (autoplay) play(); else { want = false; state.playing = false; emit(); }
  if (!autoplay) await decode(id).then(b => { if (tok === loadTok && b) mode = 'wa'; });
  preload();
  fixLater([id]);
  if (tok !== loadTok) return;
}

// background / lock screen: the element takes over; back in the app: Web Audio again
document.addEventListener('visibilitychange', () => {
  const id = state.current;
  if (!id) return;
  if (document.hidden) {
    if (mode !== 'wa' || !want) return;
    const at = position();
    mode = 'el';
    elLoad(id).then(ok => {
      if (!ok || state.current !== id || !want) { if (want) { mode = 'wa'; } return; }
      elSeek(at + 0.05);
      media.play().then(() => waStop(), () => { mode = 'wa'; }); // if iOS refuses, Web Audio keeps going
    });
  } else if (mode === 'el' && want) {
    // back in the app: Web Audio again, once its clock runs (iOS may have paused it in the background)
    const c = ac();
    const go = () => { if (c.state === 'running' && state.current === id && mode === 'el') toWA(); };
    Promise.all([decode(id), c.state === 'running' ? null : c.resume().catch(() => {})]).then(go);
  }
});

// ---------- time, listening stats, lock-screen position ----------
let tickT = 0;
function tick() {
  clearInterval(tickT);
  tickT = setInterval(() => {
    if (!state.playing) { clearInterval(tickT); return; }
    const p = position(), d = p - lastPos;
    if (d > 0 && d < 2.5) listened += d;
    lastPos = p;
    emit('time');
    const dur = duration();
    // element with a header that claims extra length (silence after the song): end on time
    if (mode === 'el' && dur && p >= dur - 0.05 && media.duration > dur * 1.04) { endOfSong(); return; }
    if ('mediaSession' in navigator && dur) { try { navigator.mediaSession.setPositionState({ duration: dur, position: Math.min(p, dur), playbackRate: 1 }); } catch {} }
  }, 250);
}
// a play counts when the song was heard for 30 s (or half of a short one), or when it played to its end
// (also after seeking near the end: the user let it finish)
let reachedEnd = false;
function saveListen() {
  const id = state.current, end = reachedEnd;
  reachedEnd = false;
  if (id && (listened > 1 || end)) {
    const t = getTrack(id);
    onPlayed(id, listened, end || listened >= Math.min(30, (t?.duration || 60) * 0.5));
  }
  listened = 0;
}
function endOfSong() { reachedEnd = true; next(true); }
window.addEventListener('pagehide', saveListen);

media.addEventListener('ended', () => { if (mode === 'el' && want) endOfSong(); });
media.addEventListener('seeked', () => { seekTarget = null; });
// paused by iOS itself (headphones out, Bluetooth gone, a call)
media.addEventListener('pause', () => { if (mode === 'el' && want && media.getAttribute('src') && !media.ended && media.paused) { want = false; state.playing = false; offset = media.currentTime; emit(); } });

// ---------- iPhone: unlock sound inside the first tap ----------
function silentWav() {
  const n = 800, b = new ArrayBuffer(44 + n * 2), v = new DataView(b);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 16000, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
let unlocked = false;
export function unlock() {
  const c = ac();
  if (c.state !== 'running' && (want || !unlocked)) c.resume().catch(() => {});
  if (unlocked) return;
  unlocked = true;
  // a silent blip in a tap: iOS lets Web Audio and the element play later without one
  try { const b = c.createBuffer(1, 1, 22050), s = c.createBufferSource(); s.buffer = b; s.connect(c.destination); s.start(0); } catch {}
  if (!media.getAttribute('src')) {
    const u = silentWav(); media.src = u;
    media.play().then(() => { if (media.src === u) { media.pause(); media.removeAttribute('src'); media.load(); } }).catch(() => { unlocked = false; });
  }
}

// ---------- file repair in the background (true lengths, fast seeking on the element) ----------
const fixQ = []; let fixing = false;
export function fixLater(ids) {
  for (const id of ids) { const t = getTrack(id); if (t && !(t.mp3chk >= 4) && !fixQ.includes(id)) fixQ.push(id); }
  if (!fixing) runFix();
}
async function runFix() {
  fixing = true;
  while (fixQ.length) {
    const id = fixQ.shift(), t = getTrack(id);
    if (!t || t.mp3chk >= 4) continue;
    await new Promise(r => setTimeout(r, 500));
    try {
      const blob = await db.blob(id);
      if (!blob) continue;
      const ty = blob.type || t.type || '';
      if (/mp4|m4a|aac|quicktime/.test(ty)) {
        const f = await mp4Flat(blob);
        if (f) { t.realDur = f.dur; t.duration = Math.round(f.dur); t.size = f.blob.size; await db.put('audio', { id, blob: f.blob }); }
      } else if (/mpeg|mp3/.test(ty)) {
        const f = await mp3Fix(blob);
        if (f) { t.realDur = f.dur; t.duration = Math.round(f.dur); if (f.blob) await db.put('audio', { id, blob: f.blob }); }
        else delete t.realDur; // could not read it reliably: don't keep a guessed length
      }
      t.mp3chk = 4; onMeta(t);
      if (id === state.current) emit('time');
    } catch (e) { console.warn('fix', e); }
  }
  fixing = false;
}

// kept for the settings screen (the old diagnostic); playback no longer depends on them
export const getEngine = () => 'wa';
export function setEngine() {}
export function reopen() {}
export const swUrl = id => `__audio/${encodeURIComponent(id)}`;
export const level = () => (state.playing ? 1 : 0);
export const _debug = () => ({ ctx, master, mode, bufs: [...bufs.keys()] });

// ---------- queue ----------
export function setQueue(ids, start = 0, { shuffle } = {}) {
  ids = ids.slice();
  if (shuffle !== undefined) state.shuffle = shuffle;
  state.original = ids.slice();
  if (state.shuffle) {
    const first = ids.splice(start, 1);
    shuffleArr(ids);
    ids = first.concat(ids); start = 0;
  }
  state.queue = ids;
  return load(start, true);
}
export function next(auto = false) {
  if (!state.queue.length) return;
  if (auto && state.repeat === 'one') { saveListen(); lastPos = 0; seek(0); if (!want) play(); else if (mode === 'el') { elSeek(0); media.play().catch(() => {}); } return; }
  let i = state.index + 1;
  if (i >= state.queue.length) {
    if (state.repeat === 'all' || !auto) i = 0;
    else { saveListen(); pause(); offset = 0; waStop(); emit('time'); return; }
  }
  return load(i, true);
}
export function prev() {
  if (position() > 3 || state.index <= 0) { seek(0); if (!state.playing) play(); return; }
  return load(state.index - 1, true);
}
export function jump(i) { return load(i, true); }
// Restore the last queue/position after the app was closed (paused, no autoplay).
export async function restore(queue, index, t) {
  const q = queue.filter(id => getTrack(id));
  if (!q.length) return;
  state.queue = q; state.original = q.slice();
  await load(clampIdx(index, q.length), false);
  if (t > 0) { offset = t; lastPos = t; emit('time'); }
}
const clampIdx = (i, n) => Math.max(0, Math.min(n - 1, i | 0));
export function toggleShuffle() {
  state.shuffle = !state.shuffle;
  const cur = state.current;
  if (state.shuffle) {
    state.original = state.queue.slice();
    const rest = state.queue.filter((_, i) => i !== state.index);
    shuffleArr(rest);
    state.queue = cur ? [cur, ...rest] : rest; state.index = cur ? 0 : -1;
  } else if (state.original.length) {
    const extra = state.queue.filter(id => !state.original.includes(id));
    state.queue = state.original.concat(extra);
    state.index = Math.max(0, state.queue.indexOf(cur));
  }
  emit(); preload();
}
export function setRepeat(v) { state.repeat = v; emit(); preload(); }
export function cycleRepeat() {
  state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
  emit(); preload();
}
export function addToQueue(ids) {
  if (!state.queue.length) return setQueue(ids, 0);
  state.queue.push(...ids); state.original.push(...ids); emit(); preload();
}
export function playNext(ids) {
  if (!state.queue.length) return setQueue(ids, 0);
  state.queue.splice(state.index + 1, 0, ...ids); state.original.push(...ids); emit(); preload();
}
export function removeFromQueue(i) {
  if (i === state.index) return;
  state.queue.splice(i, 1);
  if (i < state.index) state.index--;
  emit(); preload();
}
export function forget(id) {
  // track was deleted from library
  bufs.delete(id);
  const i = state.queue.indexOf(id);
  if (i < 0) return;
  if (i === state.index) { stop(); state.queue.splice(i, 1); state.index = Math.min(i, state.queue.length - 1); if (state.index >= 0) load(state.index, false); else { emit(); } }
  else { state.queue.splice(i, 1); if (i < state.index) state.index--; emit(); }
  state.original = state.original.filter(x => x !== id);
}
function shuffleArr(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

export function updateSession() {
  if (!('mediaSession' in navigator)) return;
  const t = getTrack(state.current);
  if (!t) return;
  const art = coverUrl(t);
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title, artist: t.artist || '', album: t.album || 'Vibra',
      artwork: art ? [{ src: art, sizes: '512x512', type: 'image/jpeg' }] : [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
    });
  } catch {}
}
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const h = (a, f) => { try { ms.setActionHandler(a, f); } catch {} };
  h('play', () => play());
  h('pause', () => pause());
  h('nexttrack', () => next());
  h('previoustrack', () => prev());
  h('seekto', e => seek(e.seekTime));
  // no seekbackward/seekforward: with them iOS shows ±skip instead of next/previous on the lock screen
  h('seekbackward', null);
  h('seekforward', null);
}
