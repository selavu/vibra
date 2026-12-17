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

// A plain player, like Apple Music: no fades anywhere. Pause stops on the tap, play goes on from that spot,
// a new song starts at once. Three <audio> elements: the one playing, and the next and previous songs
// already opened in the other two, so switching is only "play the other element".
const handlers = [];
const mk = () => {
  const a = new Audio(); a.preload = 'auto'; a.setAttribute('playsinline', ''); a.crossOrigin = 'anonymous';
  handlers.forEach(([ev, f]) => a.addEventListener(ev, x => { if (a === audio) f(x); }));
  return a;
};
let els = [mk(), mk(), mk()];
let audio = els[0];
export let el = audio;
const setActive = a => { audio = a; el = a; };
const holds = new Map();   // element → the track id whose audio it has open
const objUrls = new Map(); // element → its object URL

let ctx = null, filters = [], master = null;
let cfg = { eqOn: false, eq: PRESETS.flat.slice(), skipSec: 15 };
let getTrack = () => null;
let onPlayed = () => {};
let onMeta = () => {};
let coverUrl = () => null;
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

let listened = 0, lastT = 0, pausedAt = null, seekTo = null, srcAt = 0, pausedTap = 0;
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// The sound is changed first, the screen right after: emits are gathered and sent in the next frame.
let pend = null;
function emit(kind = 'state') {
  if (pend) { if (kind === 'state') pend = 'state'; return; }
  pend = kind;
  const go = () => { if (!pend) return; const k = pend; pend = null; subs.forEach(f => f(k)); };
  requestAnimationFrame(go); setTimeout(go, 60); // rAF stops in the background: the timer still delivers
}
export function subscribe(f) { subs.add(f); return () => subs.delete(f); }
export function init(opts) {
  getTrack = opts.getTrack; onPlayed = opts.onPlayed; coverUrl = opts.coverUrl; onMeta = opts.onMeta || onMeta;
  Object.assign(cfg, opts.config || {});
  state.shuffle = !!opts.shuffle; state.repeat = opts.repeat || 'off';
}
export function configure(c) {
  Object.assign(cfg, c); applyEq();
  if (ctx && !cfg.eqOn) freshEls(false);             // EQ off: back to the direct, instant path at once
  else if (!ctx && cfg.eqOn && state.current) freshEls(true);
}

// ---------- EQ (Web Audio) — built only while the EQ is on ----------
let graphFailed = false;
function ensureGraph() {
  if (ctx || !cfg.eqOn || graphFailed) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    ctx = new AC();
    filters = BANDS.map((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = i === 0 ? 'lowshelf' : i === BANDS.length - 1 ? 'highshelf' : 'peaking';
      b.frequency.value = f; b.Q.value = 1.1; b.gain.value = 0;
      return b;
    });
    filters.reduce((a, b) => (a.connect(b), b));
    master = ctx.createGain();
    filters[filters.length - 1].connect(master); master.connect(ctx.destination);
    for (const e of els) ctx.createMediaElementSource(e).connect(filters[0]);
    applyEq();
    ctx.onstatechange = () => { if (ctx && ctx.state !== 'running' && state.playing) ctx.resume().catch(() => {}); };
  } catch (e) { console.warn('audio graph failed', e); ctx = null; graphFailed = true; }
}
// An element once wired into Web Audio can't leave it: the song moves to fresh elements at the same spot.
function freshEls(graph) {
  const t = position(), was = state.playing, id = state.current, url = objUrls.get(audio), src = audio.getAttribute('src');
  els.forEach(e => { e.pause(); const u = objUrls.get(e); if (u && u !== url) URL.revokeObjectURL(u); });
  objUrls.clear(); holds.clear();
  if (ctx) { try { ctx.close(); } catch {} }
  ctx = null; filters = []; master = null;
  els = [mk(), mk(), mk()];
  setActive(els[0]);
  if (graph) ensureGraph();
  if (!src || !id) return;
  if (url) objUrls.set(audio, url);
  holds.set(audio, id);
  audio.src = src; srcAt = performance.now(); fresh = true;
  pausedAt = t;
  const a = audio;
  a.addEventListener('loadedmetadata', () => { if (a === audio && Math.abs(a.currentTime - t) > 0.3) try { a.currentTime = t; } catch {} }, { once: true });
  if (was) play(); // still inside the tap that changed the setting: iOS allows the new element to play
  schedulePrime();
}
export function applyEq() {
  if (!filters.length) return;
  filters.forEach((f, i) => { f.gain.value = cfg.eqOn ? (cfg.eq[i] || 0) : 0; });
}
export const hasGraph = () => !!ctx;
const mute = m => { if (master) master.gain.value = m ? 0 : 1; };

// A tiny silent WAV, used to unlock the <audio> elements inside a user gesture (iOS).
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
  ensureGraph();
  if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
  if (unlocked) return;
  unlocked = true;
  // iOS lets an element play without a tap later only if it played once inside a tap: unlock the spares
  for (const e of els) {
    if (e === audio && e.src) continue;
    const u = silentWav();
    holds.delete(e); objUrls.delete(e);
    e.src = u;
    e.play().then(() => { if (e.src === u) e.pause(); }).catch(() => { unlocked = false; });
  }
  setTimeout(schedulePrime, 300);
}

function commitListen() {
  const id = state.current;
  if (id && listened > 1) {
    const t = getTrack(id);
    const need = Math.min(30, (t?.duration || 60) * 0.5);
    onPlayed(id, listened, listened >= need);
  }
  listened = 0;
}

// The true length: a broken MP3 header can make the browser think the song is twice as long.
const trueDur = () => {
  const d = audio.duration, t = getTrack(state.current);
  const r = t?.realDur;
  if (r && (!isFinite(d) || !d || d > r * 1.04)) return r;
  const c = t?.duration;
  if (!r && c > 20 && t.source !== 'file' && isFinite(d) && d > c * 1.5) return c;
  return isFinite(d) && d ? d : (t?.duration || 0);
};
export const duration = trueDur;

// ---------- file repair, in the background (never holds up playback) ----------
// YouTube's fragmented M4A → plain MP4, MP3 without a seek table → with one: iPhone then seeks at once.
const fixQ = []; let fixing = false;
export function fixLater(ids) {
  for (const id of ids) { const t = getTrack(id); if (t && !(t.mp3chk >= 3) && !fixQ.includes(id)) fixQ.push(id); }
  if (!fixing) runFix();
}
async function runFix() {
  fixing = true;
  while (fixQ.length) {
    const id = fixQ.shift(), t = getTrack(id);
    if (!t || t.mp3chk >= 3) continue;
    await new Promise(r => setTimeout(r, 400));
    try {
      const blob = await db.blob(id);
      if (!blob) continue;
      const ty = blob.type || t.type || '';
      if (/mp4|m4a|aac|quicktime/.test(ty)) {
        const f = await mp4Flat(blob);
        if (f) { t.realDur = f.dur; t.duration = Math.round(f.dur); t.size = f.blob.size; await db.put('audio', { id, blob: f.blob }); }
        else { const d = await mp4Dur(blob); if (d > 1) { t.realDur = d; t.duration = Math.round(d); } }
      } else if (/mpeg|mp3/.test(ty)) {
        const f = await mp3Fix(blob);
        if (f) { t.realDur = f.dur; t.duration = Math.round(f.dur); if (f.blob) await db.put('audio', { id, blob: f.blob }); }
      }
      t.mp3chk = 3; onMeta(t);
      if (id === state.current) emit('time');
    } catch (e) { console.warn('fix', e); }
  }
  fixing = false;
}

// ---------- loading ----------
// how the file reaches the <audio> element: 'blob' (object URL) or 'sw' (the service worker serves it
// like a normal web file, with byte ranges — what online players do)
let engine = localStorage.getItem('vibra.engine') || 'blob';
export const getEngine = () => engine;
export function reopen() { freshEls(!!cfg.eqOn); }
export function setEngine(v) { engine = v; localStorage.setItem('vibra.engine', v); holds.clear(); }
let srcN = 0;
export const swUrl = (id, n = ++srcN) => `__audio/${encodeURIComponent(id)}?n=${n}`;
function setSrc(e, id, blob) {
  const old = objUrls.get(e);
  if (engine === 'sw' && navigator.serviceWorker?.controller) {
    objUrls.delete(e); holds.set(e, id); e.src = swUrl(id);
    if (old) URL.revokeObjectURL(old);
    return;
  }
  const url = URL.createObjectURL(blob);
  objUrls.set(e, url); holds.set(e, id);
  e.src = url;
  if (old) URL.revokeObjectURL(old);
}
const nextIndex = () => state.repeat === 'one' ? state.index : state.index + 1 < state.queue.length ? state.index + 1 : state.repeat === 'all' ? 0 : -1;
const prevIndex = () => state.index > 0 ? state.index - 1 : state.repeat === 'all' ? state.queue.length - 1 : -1;
// open the next and previous songs in the spare elements
let primeT = 0;
function schedulePrime() { clearTimeout(primeT); primeT = setTimeout(primeAround, 250); }
async function primeAround() {
  const want = [state.queue[nextIndex()], state.queue[prevIndex()]].filter((id, i, a) => id && id !== state.current && a.indexOf(id) === i);
  for (const id of want) {
    const spares = els.filter(e => e !== audio);
    if (spares.some(e => holds.get(e) === id)) continue;
    const e = spares.find(x => !want.includes(holds.get(x)));
    if (!e) break;
    const blob = await db.blob(id);
    if (!blob || e === audio || state.current === id) continue;
    e.pause(); setSrc(e, id, blob);
  }
  fixLater(want);
}

let loadTok = 0;
async function load(i, autoplay = true) {
  const tok = ++loadTok;
  pausedAt = null; seekTo = null;
  commitListen();
  state.index = i;
  const id = state.current;
  if (!id) { stop(); return; }
  const old = audio;
  let e = els.find(x => holds.get(x) === id && x.src);
  if (!e) {
    emit(); // the screen changes at once, the sound follows
    const blob = await db.blob(id);
    if (tok !== loadTok) return;
    if (!blob) { console.warn('missing audio', id); return next(true); }
    e = old;
    setSrc(e, id, blob);
  } else if (e.currentTime > 0.05) { try { e.currentTime = 0; } catch {} }
  if (e !== old) { old.muted = true; old.pause(); }
  setActive(e);
  srcAt = performance.now(); lastT = 0; fresh = true;
  updateSession();
  if (autoplay) play(); else { state.playing = false; emit(); }
  emit();
  schedulePrime();
  fixLater([id]);
}

// iPhone fades the sound out on pause()/seek by itself, and runs every play/pause/seek one after another, so
// fast taps used to pile up and play out later. Here: `muted` cuts the sound on the tap (it acts at once),
// and the element gets only the last wish — taps in a burst are merged, never queued.
let want = false, lastOp = 0, opT = 0, fresh = false; // fresh: a new song was put in, start it
function apply() {
  clearTimeout(opT);
  const gap = performance.now() - lastOp;
  if (gap < 180) { opT = setTimeout(apply, 180 - gap); return; }
  const a = audio;
  if (want && (a.paused || fresh)) {
    lastOp = performance.now(); fresh = false;
    const w = pausedAt;
    if (w != null && Math.abs(a.currentTime - w) > 1) doSeek(w); // iOS reset a paused song to the start
    a.muted = false;
    a.play().then(() => { if (a === audio && want) pausedAt = null; })
      .catch(e => { console.warn(e); if (a === audio && want && a.paused) { want = false; state.playing = false; emit(); } });
  } else if (!want && !a.paused) {
    lastOp = performance.now();
    a.pause();
  }
}
// every tap seeks at once (a newer seek simply replaces a running one): the sound follows each tap
function doSeek(t) {
  try { audio.currentTime = t; } catch {}
  if (!audio.seeking) seekTo = null;
}
function setTime(t) { seekTo = t; lastT = t; doSeek(t); }
// while paused it is exactly where pause was pressed; while a seek runs, where it is going
export const position = () => pausedAt ?? seekTo ?? audio.currentTime;

export function play() {
  if (!state.current) return;
  ensureGraph();
  if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
  want = true; state.playing = true;
  mute(false);
  if (!audio.paused) { audio.muted = false; pausedAt = null; } // still going (muted): sound back at once
  els.forEach(e => { if (e !== audio && !e.paused) { e.muted = true; e.pause(); } });
  apply();
  emit();
}
export function pause() {
  pausedTap = performance.now();
  if (pausedAt == null) pausedAt = position();
  want = false; state.playing = false;
  audio.muted = true; mute(true); // silence on the tap
  apply();
  emit();
}
export function toggle() { state.playing ? pause() : (state.current ? play() : null); }
export function stop() { want = false; clearTimeout(opT); els.forEach(e => e.pause()); state.playing = false; emit(); }
export function seek(t) {
  if (!state.current || !isFinite(t)) return;
  t = Math.max(0, t);
  if (!state.playing) pausedAt = t;
  setTime(t);
  emit('time');
}
export function skip(dir) {
  if (!state.current) return;
  const d = trueDur();
  seek(Math.max(0, Math.min(d ? d - 0.3 : Infinity, position() + dir * (+cfg.skipSec || 15))));
}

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
  if (auto && state.repeat === 'one') { pausedAt = null; setTime(0); return play(); }
  let i = state.index + 1;
  if (i >= state.queue.length) {
    if (state.repeat === 'all' || !auto) i = 0;
    else { commitListen(); stop(); pausedAt = 0; setTime(0); return; }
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
  if (t > 0) {
    const set = () => { try { audio.currentTime = t; lastT = t; emit('time'); } catch {} };
    pausedAt = t;
    audio.readyState >= 1 ? set() : audio.addEventListener('loadedmetadata', set, { once: true });
  }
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
  emit(); schedulePrime();
}
export function setRepeat(v) { state.repeat = v; emit(); }
export function cycleRepeat() {
  state.repeat = state.repeat === 'off' ? 'all' : state.repeat === 'all' ? 'one' : 'off';
  emit();
}
export function addToQueue(ids) {
  if (!state.queue.length) return setQueue(ids, 0);
  state.queue.push(...ids); state.original.push(...ids); emit();
}
export function playNext(ids) {
  if (!state.queue.length) return setQueue(ids, 0);
  state.queue.splice(state.index + 1, 0, ...ids); state.original.push(...ids); emit();
}
export function removeFromQueue(i) {
  if (i === state.index) return;
  state.queue.splice(i, 1);
  if (i < state.index) state.index--;
  emit();
}
export function forget(id) {
  // track was deleted from library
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
  // no seekbackward/seekforward: with them iOS shows ±skip instead of next/previous on the lock screen,
  // and headphone / car buttons stop switching songs
  h('seekbackward', null);
  h('seekforward', null);
}

// listeners on every element, acting only for the current one
const on = (ev, f) => { handlers.push([ev, f]); els.forEach(e => e.addEventListener(ev, x => { if (e === audio) f(x); })); };
on('seeked', () => { if (!audio.seeking) seekTo = null; });
// never stay silent by mistake: whenever the song really plays and should be heard, unmute
on('playing', () => { if (want) audio.muted = false; });
on('timeupdate', () => {
  if (audio.seeking) return;
  const t = audio.currentTime, d = t - lastT;
  if (d > 0 && d < 2.5 && !audio.paused) listened += d;
  lastT = t;
  emit('time');
  const dur = trueDur();
  if (!state.playing || !dur) return;
  // the browser thinks the file is longer than the sound in it: end on time
  if (dur - t <= 0.05 && audio.duration > dur * 1.04) { next(true); return; }
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.setPositionState({ duration: dur, position: Math.min(t, dur), playbackRate: 1 }); } catch {}
  }
});
on('ended', () => { if (state.current) next(true); });
// paused by iOS itself (headphones out, Bluetooth gone, a call): keep the spot. Late events from quick
// pause/play taps must not flip the state back: go by what the element does now.
on('pause', () => { if (audio.paused && want && state.current && !audio.ended && performance.now() - srcAt > 800) { if (pausedAt == null) pausedAt = audio.currentTime; want = false; state.playing = false; emit(); } });
on('play', () => { if (!audio.paused && want && !state.playing) { state.playing = true; emit(); } });
on('error', () => { console.warn('audio error', audio.error); });
window.addEventListener('pagehide', commitListen);
export const level = () => (state.playing ? 1 : 0);
