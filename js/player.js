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

// Two <audio> elements: the next track starts on the other one while the current fades out (crossfade).
// Listeners are kept in a list so fresh elements (made when the EQ is switched off, or the output changes)
// get them too; each acts only for the element that is playing now.
const handlers = [];
const mk = () => {
  const a = new Audio(); a.preload = 'auto'; a.setAttribute('playsinline', ''); a.crossOrigin = 'anonymous';
  handlers.forEach(([ev, f]) => a.addEventListener(ev, x => { if (a === audio) f(x); }));
  return a;
};
let els = [mk(), mk()];
let audio = els[0];
export let el = audio;
const setActive = a => { audio = a; el = a; };

let ctx = null, filters = [], gainNode = null;
const gains = new Map(); // element → its own GainNode (fades), both feed the shared EQ
// rise: smooth rise of the sound after pause; xfade: seconds songs blend into each other (0 = off)
let cfg = { rise: true, riseSec: 0.6, xfade: 3, eqOn: false, eq: PRESETS.flat.slice() };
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

const objUrls = new Map();
let listened = 0, lastT = 0;

// The sound is changed first, the screen right after: emits are gathered and sent in the next frame, so a
// tap never waits for the redraw (and several changes in a row redraw once).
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
  if (ctx && !wantGraph()) freshEls(false);           // EQ off: back to the direct, instant path at once
  else if (!ctx && wantGraph() && state.current) freshEls(true);
}

// The Web Audio graph is only built for the EQ: on iPhone it delays pause, play and seeking (the sound
// goes through an extra buffer), so without the EQ the <audio> element plays directly and reacts at once.
// iPhone ignores <audio>.volume: rises and song blends need the graph there too.
// On iPhone the graph makes every button lag (and can break Bluetooth / background play), so there it is
// built only for the EQ. Rise and song blends need volume control: elsewhere the element's own volume.
const wantGraph = () => cfg.eqOn;
// crossfades need volume control: the graph, or a browser whose <audio>.volume works (not iOS)
const canFade = () => +cfg.xfade > 0 && (!!ctx || !isIOS);
const canRise = () => cfg.rise && (!!ctx || !isIOS);
function ensureGraph() {
  if (ctx || !wantGraph() || graphFailed) return;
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
    gainNode = ctx.createGain();
    filters[filters.length - 1].connect(gainNode); gainNode.connect(ctx.destination);
    for (const e of els) {
      const g = ctx.createGain();
      g.gain.value = e === audio ? 1 : 0;
      ctx.createMediaElementSource(e).connect(g); g.connect(filters[0]);
      gains.set(e, g);
    }
    applyEq();
    // iOS may suspend/interrupt the context (calls, other apps): resume when we should be playing
    ctx.onstatechange = () => { if (ctx && ctx.state !== 'running' && state.playing) ctx.resume().catch(() => {}); };
  } catch (e) { console.warn('audio graph failed', e); ctx = null; graphFailed = true; }
}
let graphFailed = false;
// An element once wired into Web Audio can't leave it: to drop (or rebuild) the graph, the song moves
// to fresh <audio> elements at the same spot. Used when the EQ is switched off and when the sound output
// changes (Bluetooth on/off), where iOS can leave an old graph silent.
function freshEls(graph) {
  const cur = audio, t = position(), was = state.playing;
  const url = objUrls.get(cur);
  els.forEach(e => { e.pause(); clearInterval(e._ft); const u = objUrls.get(e); if (u && u !== url) URL.revokeObjectURL(u); objUrls.delete(e); });
  if (ctx) { try { ctx.close(); } catch {} }
  ctx = null; filters = []; gainNode = null; gains.clear();
  els = [mk(), mk()];
  setActive(els[0]);
  if (graph) ensureGraph();
  if (!url) return;
  objUrls.set(audio, url);
  audio.src = url;
  pausedAt = t;
  const a = audio, at = () => { if (a === audio && Math.abs(a.currentTime - t) > 0.3) try { a.currentTime = t; } catch {} };
  a.addEventListener('loadedmetadata', at, { once: true });
  if (was) play(); // still inside the tap that changed the setting: iOS allows the new element to play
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
  // iOS lets an element play without a tap later only if it played once inside a tap: unlock both
  for (const e of els) {
    if (e.src && e === audio) continue;
    const u = silentWav();
    e.src = u;
    e.play().then(() => { if (e.src === u) e.pause(); }).catch(() => { unlocked = false; });
  }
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
  // a download whose file claims to be far longer than the song (silence after it): trust the catalogue
  const c = t?.duration;
  if (!r && c > 20 && t.source !== 'file' && isFinite(d) && d > c * 1.5) return c;
  return isFinite(d) && d ? d : (t?.duration || 0);
};
export const duration = trueDur;

async function fixMp3(id, blob) {
  const t = getTrack(id);
  if (!t || t.mp3chk >= 3) return blob;
  const ty = blob.type || t.type || '';
  if (/mp4|m4a|aac|quicktime/.test(ty)) {
    try {
      const f = await mp4Flat(blob); // YouTube's fragmented audio → plain MP4: iPhone seeks it at once
      if (f) { blob = f.blob; t.realDur = f.dur; t.duration = Math.round(f.dur); t.size = blob.size; db.put('audio', { id, blob }).catch(() => {}); }
      else { const d = await mp4Dur(blob); if (d > 1) { t.realDur = d; t.duration = Math.round(d); } }
      t.mp3chk = 3; onMeta(t);
    } catch (e) { console.warn('mp4 fix', e); }
    return blob;
  }
  if (!/mpeg|mp3/.test(ty)) return blob;
  try {
    const f = await mp3Fix(blob);
    t.mp3chk = 3;
    if (f) {
      t.realDur = f.dur; t.duration = Math.round(f.dur);
      if (f.blob) { blob = f.blob; db.put('audio', { id, blob }).catch(() => {}); }
    }
    onMeta(t);
  } catch {}
  return blob;
}

let loadTok = 0;
// xf: crossfade seconds (0 = plain switch)
async function load(i, autoplay = true, xf = 0) {
  const tok = ++loadTok;
  endFading = false; pausedAt = null; seekTo = null;
  commitListen();
  const wasPlaying = state.playing && !audio.paused;
  state.index = i;
  const id = state.current;
  if (!id) { stop(); return; }
  emit(); // the screen changes at once, the sound follows
  let blob = (pre && pre.id === id) ? await pre.p : await db.blob(id);
  pre = null;
  if (tok !== loadTok) return;
  if (!blob) { console.warn('missing audio', id); return next(true); }
  blob = await fixMp3(id, blob);
  if (tok !== loadTok) return;
  const old = audio;
  const cross = autoplay && wasPlaying && xf > 0 && canFade();
  const nx = cross ? els.find(e => e !== old) : old;
  if (!cross && old !== nx) old.pause();
  if (cross) els.forEach(e => { if (e !== old && e !== nx) e.pause(); });
  const prevUrl = objUrls.get(nx);
  const url = URL.createObjectURL(blob);
  objUrls.set(nx, url);
  nx.src = url; srcAt = performance.now();
  if (prevUrl) URL.revokeObjectURL(prevUrl);
  setActive(nx);
  lastT = 0;
  updateSession();
  emit();
  if (!autoplay) return;
  if (!cross) return play(false);
  ++fadeToken;
  fadeTo(0, 0, nx);
  try { await nx.play(); } catch (e) { console.warn(e); old.pause(); return play(false); }
  if (tok !== loadTok) return;
  fadeTo(1, xf, nx); fadeTo(0, xf, old);
  setTimeout(() => { if (old !== audio) old.pause(); }, xf * 1000 + 100);
  state.playing = true; emit();
}

// fades: resume/start fade in, pause fades out, songs crossfade into each other
let fadeToken = 0, endFading = false, pre = null, pausedAt = null, seekTo = null, srcAt = 0;
let seekWant = null;
function setTime(t) {
  seekTo = seekWant = t; lastT = t;
  // with the graph, mute until the new spot plays (no bit of the old spot after the tap)
  if (ctx && state.playing) fadeTo(0, 0);
  try { audio.currentTime = t; } catch {}
  if (!audio.seeking) { seekTo = null; if (ctx && state.playing) fadeTo(1, 0.05); }
}
// where the song is: while paused it is exactly where pause was pressed (the fade-out doesn't move it)
// while a seek is still running the element reports the old spot: use where it is going
export const position = () => pausedAt ?? seekTo ?? audio.currentTime;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const nextIndex = () => state.repeat === 'one' ? state.index : state.index + 1 < state.queue.length ? state.index + 1 : state.repeat === 'all' ? 0 : -1;
// load the next track's audio ahead of time so the transition has no gap
function prefetchNext() {
  const id = state.queue[nextIndex()];
  if (id && id !== state.current && (!pre || pre.id !== id)) pre = { id, p: db.blob(id) };
}
const xfadeSec = () => Math.min(12, Math.max(0.5, +cfg.xfade || 0));
export async function play(fade = true) {
  if (!state.current) return;
  ensureGraph();
  if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
  const token = ++fadeToken;
  const a = audio;
  // iOS sometimes resets a paused element to the start: only then put it back. Small differences are
  // left alone — re-seeking on every play made fast pause/play jump back and forth.
  const want = pausedAt;
  if (want != null && Math.abs(a.currentTime - want) > 1) setTime(want);
  const rise = fade && canRise();
  fadeTo(rise ? 0 : 1, 0);
  const p = a.play(); // the sound starts first, the screen follows
  state.playing = true; emit();
  els.forEach(e => { if (e !== a) { if (!e.paused) e.pause(); fadeTo(0, 0, e); } });
  try { await p; } catch (e) { console.warn(e); if (token === fadeToken) { state.playing = false; emit(); } return; }
  if (token !== fadeToken || a !== audio) return;
  if (rise) fadeTo(1, Math.max(0.1, +cfg.riseSec || 0.6)); // smooth rise after pause
  if (want != null && Math.abs(a.currentTime - want) > 1.5) setTime(want);
  pausedAt = null;
}
function fadeTo(v, sec, a = audio) {
  const gn = gains.get(a);
  if (gn && ctx) {
    const g = gn.gain, now = ctx.currentTime;
    const cur = g.value;
    g.cancelScheduledValues(now);
    g.setValueAtTime(Math.max(cur, 0.0001), now);
    if (sec > 0) g.linearRampToValueAtTime(Math.max(v, 0.0001), now + sec);
    else g.setValueAtTime(Math.max(v, 0.0001), now);
  } else {
    // desktop / Android without the graph (iOS ignores element volume)
    clearInterval(a._ft);
    if (!sec) { try { a.volume = v; } catch {} return; }
    const start = a.volume, t0 = performance.now();
    a._ft = setInterval(() => {
      const k = Math.min(1, (performance.now() - t0) / (sec * 1000));
      try { a.volume = start + (v - start) * k; } catch {}
      if (k >= 1) clearInterval(a._ft);
    }, 30);
  }
}
let pausedTap = 0;
export function pause() {
  ++fadeToken; pausedTap = performance.now();
  if (ctx) fadeTo(0, 0); // silence at once even if iOS still has sound buffered in the graph
  audio.pause(); // the sound stops on the tap
  if (pausedAt == null) pausedAt = seekTo ?? audio.currentTime;
  els.forEach(e => { if (!e.paused) e.pause(); });
  state.playing = false; emit();
}
export function toggle() { state.playing ? pause() : (state.current ? play() : null); }
export function stop() { ++fadeToken; els.forEach(e => e.pause()); state.playing = false; emit(); }
export function seek(t) {
  if (!state.current || !isFinite(t)) return;
  if (endFading && state.playing) fadeTo(1, 0);
  endFading = false;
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
  return load(start, true, quickX());
}
export function next(auto = false, xf) {
  if (!state.queue.length) return;
  if (auto && state.repeat === 'one') { endFading = false; pausedAt = null; setTime(0); return play(false); }
  if (xf === undefined) xf = 0; // a tap switches at once; the blend is for songs ending on their own
  let i = state.index + 1;
  if (i >= state.queue.length) {
    if (state.repeat === 'all' || !auto) i = 0;
    else { commitListen(); stop(); pausedAt = 0; setTime(0); return; }
  }
  return load(i, true, xf);
}
const quickX = () => 0;
export function prev() {
  if (position() > 3 || state.index <= 0) { seek(0); if (!state.playing) play(false); return; }
  return load(state.index - 1, true, quickX());
}
export function jump(i) { return load(i, true, quickX()); }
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

// listeners on both elements, acting only for the current one
const on = (ev, f) => { handlers.push([ev, f]); els.forEach(e => e.addEventListener(ev, x => { if (e === audio) f(x); })); };
on('seeked', () => {
  seekTo = seekWant = null;
  if (ctx && state.playing && !endFading) fadeTo(1, 0.05);
});
on('timeupdate', () => {
  if (audio.seeking) return;
  const t = audio.currentTime, d = t - lastT;
  if (d > 0 && d < 2.5 && !audio.paused) listened += d;
  lastT = t;
  emit('time');
  const dur = trueDur();
  if (!state.playing || !dur || dur < 8) return;
  const left = dur - t;
  if (left < 15) prefetchNext();
  const ni = nextIndex();
  if (canFade() && !endFading && left > 0) {
    if (ni >= 0 && state.repeat !== 'one' && left <= xfadeSec()) { endFading = true; next(true, Math.max(0.6, left)); return; }
    if (left <= Math.min(xfadeSec(), 3)) { endFading = true; fadeTo(0, left); }
  }
  // the browser thinks the file is longer than the sound in it: end on time
  if (left <= 0.05 && audio.duration > dur * 1.04) { endFading = false; next(true); }
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.setPositionState({ duration: dur, position: Math.min(t, dur), playbackRate: 1 }); } catch {}
  }
});
on('ended', () => { if (state.current) next(true, 0); });
// paused by iOS itself (headphones taken off, Bluetooth gone, a call): keep the spot for resume
// events arrive late: when pause/play is tapped quickly, an old one must not flip the state back
on('pause', () => { if (audio.paused && state.current && state.playing && !audio.ended && !endFading && performance.now() - srcAt > 800) { if (pausedAt == null) pausedAt = audio.currentTime; state.playing = false; emit(); } });
on('play', () => { if (!audio.paused && state.current && !state.playing && performance.now() - pausedTap > 500) { state.playing = true; emit(); } });
on('error', () => { console.warn('audio error', audio.error); });
window.addEventListener('pagehide', commitListen);
export const level = () => (gains.get(audio) ? gains.get(audio).gain.value : audio.volume);
