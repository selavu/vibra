import { db } from './db.js';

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

const audio = new Audio();
audio.preload = 'auto';
audio.setAttribute('playsinline', '');
audio.crossOrigin = 'anonymous';

let ctx = null, srcNode = null, filters = [], gainNode = null;
let cfg = { audioFx: true, fadeIn: true, fadeSec: 1.5, eqOn: false, eq: PRESETS.flat.slice() };
let getTrack = () => null;
let onPlayed = () => {};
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

let objUrl = null;
let listened = 0, lastT = 0;

function emit(kind = 'state') { subs.forEach(f => f(kind)); }
export function subscribe(f) { subs.add(f); return () => subs.delete(f); }
export function init(opts) {
  getTrack = opts.getTrack; onPlayed = opts.onPlayed; coverUrl = opts.coverUrl;
  Object.assign(cfg, opts.config || {});
  state.shuffle = !!opts.shuffle; state.repeat = opts.repeat || 'off';
}
export function configure(c) { Object.assign(cfg, c); applyEq(); if (state.playing) ensureGraph(); }
export const el = audio;

// The Web Audio graph (EQ + gain) is needed for EQ and for smooth fades: iOS ignores <audio>.volume.
const wantGraph = () => cfg.audioFx || cfg.fadeIn || cfg.eqOn;
function ensureGraph() {
  if (ctx || !wantGraph()) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    ctx = new AC();
    srcNode = ctx.createMediaElementSource(audio);
    let node = srcNode;
    filters = BANDS.map((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = i === 0 ? 'lowshelf' : i === BANDS.length - 1 ? 'highshelf' : 'peaking';
      b.frequency.value = f; b.Q.value = 1.1; b.gain.value = 0;
      node.connect(b); node = b; return b;
    });
    gainNode = ctx.createGain();
    node.connect(gainNode); gainNode.connect(ctx.destination);
    applyEq();
    // iOS may suspend/interrupt the context (calls, other apps): resume when we should be playing
    ctx.onstatechange = () => { if (ctx.state !== 'running' && state.playing) ctx.resume().catch(() => {}); };
  } catch (e) { console.warn('audio graph failed', e); ctx = null; }
}
export function applyEq() {
  if (!filters.length) return;
  filters.forEach((f, i) => { f.gain.value = cfg.eqOn ? (cfg.eq[i] || 0) : 0; });
}
export const hasGraph = () => !!ctx;

// A tiny silent WAV, used to unlock the <audio> element inside a user gesture (iOS).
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
  if (audio.src) return;
  const u = silentWav();
  audio.src = u;
  audio.play().then(() => { if (audio.src === u) { audio.pause(); } }).catch(() => { unlocked = false; });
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

async function load(i, autoplay = true) {
  if (autoplay && state.playing && !audio.paused && cfg.fadeIn && !endFading) await fadeOut(0.35);
  endFading = false;
  commitListen();
  state.index = i;
  const id = state.current;
  if (!id) { stop(); return; }
  const blob = (pre && pre.id === id) ? await pre.p : await db.blob(id);
  pre = null;
  if (!blob) { console.warn('missing audio', id); return next(true); }
  if (objUrl) URL.revokeObjectURL(objUrl);
  objUrl = URL.createObjectURL(blob);
  audio.src = objUrl;
  lastT = 0;
  updateSession();
  emit();
  if (autoplay) await play(false);
}

// fades: resume/start fade in, pause fades out, track end fades out, switching fades quickly
let fadeToken = 0, endFading = false, pre = null;
// load the next track's audio ahead of time so the transition has no gap
function prefetchNext() {
  const i = state.repeat === 'one' ? state.index : state.index + 1 < state.queue.length ? state.index + 1 : state.repeat === 'all' ? 0 : -1;
  const id = state.queue[i];
  if (id && id !== state.current && (!pre || pre.id !== id)) pre = { id, p: db.blob(id) };
}
const fadeSec = () => Math.max(0.2, +cfg.fadeSec || 1.5);
export async function play(fade = true) {
  if (!state.current) return;
  ensureGraph();
  if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
  const token = ++fadeToken;
  const smooth = cfg.fadeIn;
  if (smooth) fadeTo(0, 0); else fadeTo(1, 0);
  try { await audio.play(); } catch (e) { console.warn(e); state.playing = false; emit(); return; }
  if (token !== fadeToken) { if (!audio.paused && !state.playing) { state.playing = true; emit(); } return; }
  // resume after a pause: the full fade; a new track: a softer, shorter one
  if (smooth) fadeTo(1, fade && audio.currentTime > 0.5 ? fadeSec() : Math.min(0.8, fadeSec()));
  state.playing = true; emit();
}
function fadeTo(v, sec) {
  if (gainNode && ctx) {
    const g = gainNode.gain, now = ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(Math.max(g.value, 0.0001), now);
    if (sec > 0) g.linearRampToValueAtTime(Math.max(v, 0.0001), now + sec);
    else g.setValueAtTime(Math.max(v, 0.0001), now);
  } else {
    // desktop / Android without the graph (iOS ignores element volume)
    clearInterval(fadeTo.t);
    if (!sec) { try { audio.volume = v; } catch {} return; }
    const start = audio.volume, t0 = performance.now();
    fadeTo.t = setInterval(() => {
      const k = Math.min(1, (performance.now() - t0) / (sec * 1000));
      try { audio.volume = start + (v - start) * k; } catch {}
      if (k >= 1) clearInterval(fadeTo.t);
    }, 40);
  }
}
function fadeOut(sec) {
  fadeTo(0, sec);
  return new Promise(r => setTimeout(r, sec * 1000 + 30));
}
export async function pause() {
  const token = ++fadeToken;
  const wasPlaying = !audio.paused;
  state.playing = false; emit();
  if (wasPlaying && cfg.fadeIn) {
    await fadeOut(Math.min(1.2, fadeSec()));
    if (token !== fadeToken) return; // play was pressed during the fade
  }
  audio.pause();
}
export function toggle() { state.playing ? pause() : (state.current ? play() : null); }
export function stop() { ++fadeToken; audio.pause(); state.playing = false; emit(); }
export function seek(t) {
  audio.currentTime = t; lastT = t;
  if (endFading && audio.duration - t > 3) { endFading = false; if (state.playing) fadeTo(1, 0.2); }
  emit('time');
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
  return load(start);
}
export function next(auto = false) {
  if (!state.queue.length) return;
  if (auto && state.repeat === 'one') { endFading = false; audio.currentTime = 0; return play(false); }
  let i = state.index + 1;
  if (i >= state.queue.length) {
    if (state.repeat === 'all' || !auto) i = 0;
    else { commitListen(); stop(); audio.currentTime = 0; return; }
  }
  return load(i);
}
export function prev() {
  if (audio.currentTime > 3 || state.index <= 0) { seek(0); if (!state.playing) play(false); return; }
  return load(state.index - 1);
}
export function jump(i) { return load(i); }
// Restore the last queue/position after the app was closed (paused, no autoplay).
export async function restore(queue, index, t) {
  const q = queue.filter(id => getTrack(id));
  if (!q.length) return;
  state.queue = q; state.original = q.slice();
  await load(clampIdx(index, q.length), false);
  if (t > 0) {
    const set = () => { try { audio.currentTime = t; lastT = t; emit('time'); } catch {} };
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
  emit();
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
  if (i === state.index) { stop(); state.queue.splice(i, 1); state.index = Math.min(i, state.queue.length - 1); if (state.index >= 0) load(state.index, false); else { audio.removeAttribute('src'); emit(); } }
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
  h('seekbackward', e => seek(Math.max(0, audio.currentTime - (e.seekOffset || 10))));
  h('seekforward', e => seek(Math.min(audio.duration || 0, audio.currentTime + (e.seekOffset || 10))));
}

audio.addEventListener('timeupdate', () => {
  const t = audio.currentTime, d = t - lastT;
  if (d > 0 && d < 2.5 && !audio.paused) listened += d;
  lastT = t;
  emit('time');
  if (cfg.fadeIn && state.playing && !endFading && audio.duration && isFinite(audio.duration) && audio.duration > 8) {
    const left = audio.duration - t;
    if (left > 0 && left <= Math.min(fadeSec(), 3)) { endFading = true; fadeTo(0, left); }
  }
  if (state.playing && audio.duration && audio.duration - t < 12) prefetchNext();
  if ('mediaSession' in navigator && audio.duration && isFinite(audio.duration)) {
    try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(t, audio.duration), playbackRate: 1 }); } catch {}
  }
});
audio.addEventListener('ended', () => { if (state.current) next(true); });
audio.addEventListener('pause', () => { if (state.current && state.playing && !audio.ended) { state.playing = false; emit(); } });
audio.addEventListener('play', () => { if (state.current && !state.playing) { state.playing = true; emit(); } });
audio.addEventListener('error', () => { console.warn('audio error', audio.error); });
window.addEventListener('pagehide', commitListen);
export const level = () => (gainNode ? gainNode.gain.value : audio.volume);
