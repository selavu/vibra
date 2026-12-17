import { $, $$, esc, fmtTime, fmtSize, hashHue, icon, sleep, uid, clamp } from './util.js';
import { db } from './db.js';
import { t as T, setLang, getLang, LANGS } from './i18n.js';
import * as P from './player.js';
import { tap, setHaptics, initHaptics } from './haptics.js';
import { makeTrack, kindOf, fetchTikTok, isTikTok, fetchUrl, packBundle, unpackBundle, ext } from './importers.js';
import { searchLyrics, searchByWords, parseLRC, transcribe } from './lyrics.js';
import * as X from './transfer.js';

const VERSION = '1.8.2';

// ---------------- state ----------------
const DEFAULTS = {
  lang: (navigator.language || 'ru').startsWith('ru') || (navigator.language || '').startsWith('uk') ? 'ru' : 'en',
  theme: 'y2016', haptics: true, skipSec: 15, audioFx: false, resume: true, bottomAdj: 0, v: 4,
  eqOn: false, eq: P.PRESETS.flat.slice(), eqPreset: 'flat',
  autoLyrics: true, whisper: 'Xenova/whisper-base', aiLang: 'auto',
  sortKey: 'addedAt', sortDir: 'desc', shuffle: false, repeat: 'all',
};
{ // v1.8: a plain player — no fades at all; the EQ (it slows every button on iPhone) is switched off once;
  // the new 2016 theme becomes the main one
  const o = JSON.parse(localStorage.getItem('vibra.settings') || 'null');
  if (o && (o.v || 0) < 4) {
    for (const k of ['fadeIn', 'fadeSec', 'rise', 'riseSec', 'xfade']) delete o[k];
    o.eqOn = false; o.v = 4;
    if (!o.theme || o.theme === 'dark' || o.theme === 'auto') o.theme = 'y2016';
    localStorage.setItem('vibra.settings', JSON.stringify(o));
  }
}
const S = {
  tracks: new Map(),
  playlists: [],
  set: { ...DEFAULTS, ...JSON.parse(localStorage.getItem('vibra.settings') || '{}') },
  tab: 'tracks',
  stack: [],
  q: '',
  sel: null,           // Set of selected ids when in select mode
  lists: {},           // list key -> ids (for play-from-list)
  full: false,
  fullMode: 'cover',   // cover | lyrics
  statsPeriod: 'd7',
  scroll: {},
};
if (localStorage.getItem('vibra.settings') && (JSON.parse(localStorage.getItem('vibra.settings')).v || 1) < 2) {
  // v2: background playback on iPhone needs the plain audio path; loop by default
  S.set.audioFx = false; S.set.eqOn = false;
  if (S.set.repeat === 'off') S.set.repeat = 'all';
  S.set.v = 2;
  localStorage.setItem('vibra.settings', JSON.stringify(S.set));
}
if (localStorage.getItem('vibra.settings') && (JSON.parse(localStorage.getItem('vibra.settings')).v || 1) < 3) {
  // v3: the AI picks the lyrics language by itself
  S.set.aiLang = 'auto'; S.set.v = 3;
  localStorage.setItem('vibra.settings', JSON.stringify(S.set));
}
const saveSet = () => localStorage.setItem('vibra.settings', JSON.stringify(S.set));
const tr = id => S.tracks.get(id);
const artistOf = t => t?.artist || T('unknownArtist');
const online = () => navigator.onLine !== false;

// ---------------- covers ----------------
const coverCache = new Map();
function coverUrl(t) {
  if (!t || !t.cover) return null;
  const c = coverCache.get(t.id);
  if (c && c.blob === t.cover) return c.url;
  if (c) URL.revokeObjectURL(c.url);
  const url = URL.createObjectURL(t.cover);
  coverCache.set(t.id, { blob: t.cover, url });
  return url;
}
function gradFor(id) {
  const h = hashHue(id || 'x');
  // 2016 theme: only sunset colours (gold, peach, coral, dusty rose), faded like film
  if (document.documentElement.dataset.theme === 'y2016') { const w = [18, 28, 38, 350, 8, 335][h % 6]; return `linear-gradient(135deg,hsl(${w} 70% 66%),hsl(${(w + 340) % 360} 45% 38%))`; }
  return `linear-gradient(135deg,hsl(${h} 70% 48%),hsl(${(h + 55) % 360} 75% 34%))`;
}
// swap a button's icon without removing the rest of it (the haptic switch inside stays)
function setIcon(btn, name) { const sv = btn.querySelector(':scope > svg'); if (sv) sv.outerHTML = icon(name); else btn.insertAdjacentHTML('afterbegin', icon(name)); }
// the play/pause icon changes on the tap itself, not a frame later
function syncPlayIcons() {
  const n = P.state.playing ? 'pause' : 'play', m = $('#mini');
  const tg = m?.querySelector('[data-a=toggle]'); if (tg) { setIcon(tg, n); m._pl = P.state.playing; }
  const b = $('.bigplay'); if (b) setIcon(b, n);
  $('.full')?.classList.toggle('paused', !P.state.playing);
}
function coverHTML(t, cls = '') {
  const u = coverUrl(t);
  if (u) return `<div class="cov ${cls}" style="background:${gradFor(t?.id)}">${icon('music')}<img src="${u}" alt="" decoding="async" onerror="this.remove()"></div>`;
  return `<div class="cov ${cls}" style="background:${gradFor(t?.id)}">${icon('music')}</div>`;
}

// ---------------- theme / settings ----------------
const mq = matchMedia('(prefers-color-scheme: light)');
function applyTheme() {
  let th = S.set.theme;
  if (th === 'system') th = mq.matches ? 'light' : 'dark';
  document.documentElement.dataset.theme = th;
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  $('meta[name=theme-color]').setAttribute('content', bg || '#0b0b10');
}
mq.addEventListener?.('change', () => S.set.theme === 'system' && applyTheme());

// ---------------- toast ----------------
function toast(msg, { ms = 2200, progress = null } = {}) {
  const el = document.createElement('div');
  el.className = 'toast';
  const set = (m, p) => { el.innerHTML = esc(m) + (p != null ? `<div class="meter"><i style="width:${Math.round(clamp(p, 0, 1) * 100)}%"></i></div>` : ''); };
  set(msg, progress);
  $('#toast').appendChild(el);
  let timer = progress == null && ms ? setTimeout(() => el.remove(), ms) : null;
  return {
    update: (m, p) => set(m, p),
    close: (m, after = 1600) => { clearTimeout(timer); if (m) { set(m); setTimeout(() => el.remove(), after); } else el.remove(); },
  };
}

// ---------------- sheets ----------------
function openSheet(html, mount) {
  const root = $('#sheets');
  const bd = document.createElement('div'); bd.className = 'backdrop';
  const sh = document.createElement('div'); sh.className = 'sheet';
  sh.innerHTML = `<div class="grab"></div>${html}`;
  root.append(bd, sh);
  let closed = false;
  const close = () => { if (closed) return; closed = true; bd.remove(); sh.remove(); sh.dispatchEvent(new Event('closed')); };
  bd.onclick = close;
  // swipe down on grab to close
  let y0 = null;
  sh.addEventListener('touchstart', e => { if (sh.scrollTop <= 0) y0 = e.touches[0].clientY; }, { passive: true });
  sh.addEventListener('touchmove', e => { if (y0 == null) return; const dy = e.touches[0].clientY - y0 - 14; if (dy > 0) { sh.style.transition = 'none'; sh.style.transform = `translateY(${dy}px)`; } }, { passive: true });
  sh.addEventListener('touchend', e => { if (y0 == null) return; const dy = e.changedTouches[0].clientY - y0; y0 = null; if (dy > 124) close(); else { sh.style.transition = 'transform .32s cubic-bezier(.2,.9,.3,1)'; sh.style.transform = ''; } });
  mount?.(sh, close);
  return close;
}
function actionSheet(items, head = '') {
  return new Promise(res => {
    const html = head + items.map((it, i) => it ? `<button class="act ${it.danger ? 'danger' : ''} ${it.on ? 'on' : ''}" data-i="${i}">${icon(it.icon || 'check')}<span>${esc(it.label)}</span></button>` : '').join('');
    openSheet(html, (sh, close) => {
      sh.addEventListener('click', e => {
        const b = e.target.closest('.act'); if (!b) return;
        tap(); const it = items[+b.dataset.i]; res(it); close(); it.action?.();
      });
      sh.addEventListener('closed', () => res(null));
    });
  });
}
function confirmSheet(msg, okLabel = T('delete'), danger = true) {
  return new Promise(res => {
    openSheet(`<h3>${esc(msg)}</h3><div class="row2"><button class="btn" data-r="0">${T('cancel')}</button><button class="btn ${danger ? 'danger' : 'primary'}" data-r="1">${esc(okLabel)}</button></div>`, (sh, close) => {
      sh.addEventListener('click', e => { const b = e.target.closest('[data-r]'); if (!b) return; res(b.dataset.r === '1'); close(); });
      sh.addEventListener('closed', () => res(false));
    });
  });
}
function promptSheet(title, value = '', ok = T('save')) {
  return new Promise(res => {
    openSheet(`<h3>${esc(title)}</h3><input class="tinput" id="pin" value="${esc(value)}" autocomplete="off"><div style="height:12px"></div><button class="btn primary block" id="pok">${esc(ok)}</button>`, (sh, close) => {
      const inp = $('#pin', sh);
      setTimeout(() => { inp.focus(); inp.select(); }, 250);
      const done = () => { const v = inp.value.trim(); res(v || null); close(); };
      $('#pok', sh).onclick = done;
      inp.onkeydown = e => { if (e.key === 'Enter') done(); };
      sh.addEventListener('closed', () => res(null));
    });
  });
}
function pickFiles({ accept = '', multiple = true } = {}) {
  return new Promise(res => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.multiple = multiple; if (accept) inp.accept = accept;
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.onchange = () => { res([...inp.files]); inp.remove(); };
    inp.addEventListener('cancel', () => { res([]); inp.remove(); });
    inp.click();
  });
}

// ---------------- library ops ----------------
async function loadAll() {
  const [tracks, pls] = await Promise.all([db.all('tracks'), db.all('playlists')]);
  tracks.forEach(t => S.tracks.set(t.id, t));
  S.playlists = pls.sort((a, b) => a.createdAt - b.createdAt);
}
async function saveTrack(t) { S.tracks.set(t.id, t); await db.put('tracks', t); }
async function savePl(p) { await db.put('playlists', p); }

async function addItems(items) {
  for (const { track, blob } of items) {
    await db.addTrack(track, blob);
    setTimeout(() => P.fixLater([track.id]), 1500);
    S.tracks.set(track.id, track);
  }
  autoLyrics(items.map(i => i.track));
  render();
}

async function importFiles(files, source = 'file') {
  files = [...files];
  if (!files.length) return;
  const tst = toast(T('importing'), { progress: 0 });
  let n = 0, fail = 0;
  const added = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    tst.update(`${T('importing')} ${i + 1}/${files.length} · ${f.name}`, i / files.length);
    const kind = kindOf(f);
    try {
      if (kind === 'bundle') { n += await importBundle(f, false); continue; }
      if (!kind) { fail++; continue; }
      const item = await makeTrack(f, { source });
      await db.addTrack(item.track, item.blob);
      S.tracks.set(item.track.id, item.track);
      added.push(item.track); n++;
    } catch (e) { console.warn(e); fail++; }
  }
  tst.close(T('imported', n) + (fail ? ` · ${T('unsupported')}: ${fail}` : ''), 2500);
  autoLyrics(added);
  render();
}

async function importBundle(file, withToast = true) {
  const tst = withToast ? toast(T('importing'), { progress: 0.3 }) : null;
  try {
    const { name, items } = await unpackBundle(file);
    for (const it of items) { await db.addTrack(it.track, it.blob); S.tracks.set(it.track.id, it.track); }
    const pl = { id: uid(), name: name || T('myPlaylist'), trackIds: items.map(i => i.track.id), createdAt: Date.now(), cover: null };
    S.playlists.push(pl); await savePl(pl);
    tst?.close(T('imported', items.length));
    render();
    return items.length;
  } catch (e) { console.warn(e); tst?.close(T('importFail')); return 0; }
}

async function deleteTracks(ids) {
  for (const id of ids) {
    P.forget(id);
    await db.delTrack(id);
    S.tracks.delete(id);
    const c = coverCache.get(id); if (c) { URL.revokeObjectURL(c.url); coverCache.delete(id); }
  }
  for (const p of S.playlists) {
    const before = p.trackIds.length;
    p.trackIds = p.trackIds.filter(x => S.tracks.has(x));
    if (p.trackIds.length !== before) await savePl(p);
  }
}

async function toggleFav(ids, force) {
  const val = force ?? !ids.every(id => tr(id)?.favorite);
  for (const id of ids) { const t = tr(id); if (t) { t.favorite = val; await saveTrack(t); } }
  tap('medium');
  return val;
}

async function onPlayed(id, seconds, counted) {
  const t = tr(id); if (!t) return;
  statsCache = null;
  await db.put('plays', { trackId: id, at: Date.now(), seconds: Math.round(seconds), counted });
  if (counted) t.playCount = (t.playCount || 0) + 1;
  t.lastPlayed = Date.now();
  await saveTrack(t);
  refreshRowsLight();
  if (S.full && P.state.current === id) { const e = $('#tplays'); if (e) e.textContent = T('playsN', t.playCount || 0); }
}

async function autoLyrics(tracks) {
  if (!S.set.autoLyrics || !online()) return;
  for (const t of tracks) {
    if (t.lyrics || !t.title) continue;
    try {
      const res = await searchLyrics({ title: t.title, artist: t.artist });
      const best = pickBest(res, t);
      if (best) { t.lyrics = best.syncedLyrics || best.plainLyrics; await saveTrack(t); }
    } catch {}
    await sleep(300);
  }
}
function pickBest(list, t) {
  if (!list?.length) return null;
  const norm = s => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const scored = list.map(r => {
    let s = 0;
    if (norm(r.trackName) === norm(t.title)) s += 3;
    if (t.artist && norm(r.artistName).includes(norm(t.artist))) s += 3;
    if (t.duration && r.duration) s += Math.abs(r.duration - t.duration) < 4 ? 3 : Math.abs(r.duration - t.duration) < 15 ? 1 : -2;
    if (r.syncedLyrics) s += 1;
    return { r, s };
  }).sort((a, b) => b.s - a.s);
  return scored[0].s >= 5 ? scored[0].r : null;
}

// ---------------- sorting / lists ----------------
const AI_LANGS = [['auto', '✨ Авто / Auto'], ['russian', 'Русский'], ['english', 'English'], ['ukrainian', 'Українська'], ['belarusian', 'Беларуская'], ['kazakh', 'Қазақша'], ['uzbek', 'Oʻzbek'], ['german', 'Deutsch'], ['spanish', 'Español'], ['french', 'Français'], ['italian', 'Italiano'], ['portuguese', 'Português'], ['turkish', 'Türkçe'], ['polish', 'Polski'], ['japanese', '日本語'], ['korean', '한국어'], ['chinese', '中文'], ['arabic', 'العربية']];
const SORT_KEYS = ['title', 'fileName', 'addedAt', 'artist', 'album', 'duration', 'size', 'lastPlayed', 'playCount'];
const TEXT_KEYS = ['title', 'fileName', 'artist', 'album'];
function sortTracks(list, key, dir) {
  const m = dir === 'asc' ? 1 : -1;
  const coll = new Intl.Collator(getLang(), { numeric: true, sensitivity: 'base' });
  if (TEXT_KEYS.includes(key)) {
    return list.sort((a, b) => {
      const x = a[key] || '', y = b[key] || '';
      if (!x && y) return 1; if (x && !y) return -1;
      return m * coll.compare(x, y) || coll.compare(a.title, b.title);
    });
  }
  return list.sort((a, b) => m * ((a[key] || 0) - (b[key] || 0)) || coll.compare(a.title, b.title));
}
function filterTracks(list, q) {
  q = q.trim().toLowerCase();
  if (!q) return list;
  return list.filter(t => [t.title, t.artist, t.album, t.fileName].some(v => (v || '').toLowerCase().includes(q)));
}

function rowHTML(t, i, opts = {}) {
  const cur = P.state.current === t.id;
  const sel = S.sel?.has(t.id);
  const meta = [];
  if (t.favorite) meta.push(icon('heartf', 'heart'));
  meta.push(esc(artistOf(t)));
  return `<div class="trow ${cur ? 'on' : ''} ${sel ? 'sel' : ''} ${cur && !P.state.playing ? 'paused' : ''}" data-id="${t.id}" data-i="${i}">
    ${S.sel ? `<div class="check">${sel ? icon('check') : ''}</div>` : ''}
    ${coverHTML(t)}
    <div class="tinfo"><div class="tt">${esc(t.title)}</div>
      <div class="ts">${meta.join(' ')}<span>· ${fmtTime(t.duration)}</span>${cur ? '<span class="eqanim"><i></i><i></i><i></i></span>' : ''}</div></div>
    <div class="ts plays" title="${T('plays')}">${icon('play', 'fill')}${t.playCount || 0}</div>
    ${S.sel ? '' : `<button class="tmore" data-a="tmenu" data-id="${t.id}" data-ctx="${opts.ctx || ''}">${icon('more')}</button>`}
  </div>`;
}
function listHTML(key, tracks, opts = {}) {
  S.lists[key] = tracks.map(t => t.id);
  if (!tracks.length) return opts.empty || `<div class="empty">${icon('search')}<div>${T('nothingFound')}</div></div>`;
  return `<div class="list" data-list="${esc(key)}">${tracks.map((t, i) => rowHTML(t, i, opts)).join('')}</div>`;
}
function refreshRowsLight() {
  // update playing highlight & counters without full re-render
  $$('.trow').forEach(r => {
    const id = r.dataset.id, t = tr(id); if (!t) return;
    const cur = P.state.current === id;
    const wasCur = r.classList.contains('on');
    r.classList.toggle('on', cur);
    r.classList.toggle('paused', cur && !P.state.playing);
    const pl = r.querySelector('.plays'); if (pl && pl._n !== (t.playCount || 0)) { pl._n = t.playCount || 0; pl.innerHTML = `${icon('play', 'fill')}${pl._n}`; }
    if (cur !== wasCur) {
      const ts = r.querySelector('.tinfo .ts');
      const anim = ts.querySelector('.eqanim');
      if (cur && !anim) ts.insertAdjacentHTML('beforeend', '<span class="eqanim"><i></i><i></i><i></i></span>');
      if (!cur && anim) anim.remove();
    }
  });
}

// ---------------- views ----------------
const TABS = [['tracks', 'music'], ['playlists', 'list'], ['smart', 'sparkle'], ['import', 'download'], ['settings', 'settings']];
function renderTabs() {
  $('#tabs').innerHTML = TABS.map(([k, ic]) => `<button class="${S.tab === k ? 'on' : ''}" data-a="tab" data-tab="${k}">${icon(ic)}<span>${T(k)}</span></button>`).join('');
}
function viewKey() { const top = S.stack[S.stack.length - 1]; return top ? `${top.type}:${top.id || ''}` : S.tab; }

function render() {
  const view = $('#view');
  const prevKey = view.dataset.key;
  if (prevKey) S.scroll[prevKey] = view.scrollTop;
  const top = S.stack[S.stack.length - 1];
  let html;
  if (top?.type === 'playlist') html = playlistView(top.id);
  else if (top?.type === 'smartlist') html = smartListView(top.id);
  else if (top?.type === 'stats') html = statsView();
  else html = { tracks: tracksView, playlists: playlistsView, smart: smartView, import: importView, settings: settingsView }[S.tab]();
  view.innerHTML = html;
  const key = viewKey();
  view.dataset.key = key;
  view.scrollTop = S.scroll[key] || 0;
  renderTabs();
  renderMini();
  renderSelBar();
  if (S.full) renderFull();
}

function backBtn() { return `<button class="ibtn" data-a="back">${icon('back')}</button>`; }

function tracksView() {
  const all = [...S.tracks.values()];
  if (!all.length) {
    return `<div class="hdr"><div class="logo"><img src="icons/icon.svg" alt=""><h1>Vibra</h1></div></div>
      <div class="empty">${icon('music')}<h3>${T('emptyLib')}</h3><div>${T('emptyLibHint')}</div><div style="height:18px"></div>
      <button class="btn primary" data-a="tab" data-tab="import">${icon('download')} ${T('goImport')}</button></div>`;
  }
  const list = sortTracks(filterTracks(all, S.q), S.set.sortKey, S.set.sortDir);
  const total = list.reduce((a, t) => a + (t.duration || 0), 0);
  return `<div class="hdr">
      ${S.sel ? `<h2>${T('selected')}: ${S.sel.size}</h2><button class="chip" data-a="selAll">${T('all')}</button><button class="chip on" data-a="selDone">${T('done')}</button>`
      : `<div class="logo" style="flex:1"><img src="icons/icon.svg" alt=""><h1>${T('tracks')}</h1></div>
         <button class="ibtn" data-a="select" title="${T('select')}">${icon('select')}</button>
         <button class="ibtn" data-a="sort" title="${T('sort')}">${icon('sort')}</button>`}
    </div>
    <label class="search">${icon('search')}<input id="q" type="search" placeholder="${T('search')}" value="${esc(S.q)}" autocomplete="off"></label>
    ${S.sel ? '' : `<div class="toolbar">
      <button class="chip" data-a="playList" data-list="lib">${icon('play', 'fill')} ${T('playAll')}</button>
      <button class="chip" data-a="shuffleList" data-list="lib">${icon('shuffle')} ${T('shuffle')}</button>
      <button class="chip" data-a="sort">${icon('arrowud')} ${T('s_' + S.set.sortKey)} ${S.set.sortDir === 'asc' ? '↑' : '↓'}</button>
      <span class="chip" style="background:none;color:var(--muted);font-weight:500">${T('tracksN', list.length)} · ${fmtTime(total)}</span>
    </div>`}
    <div id="libwrap">${listHTML('lib', list)}</div>`;
}

function playlistCover(p, big = false) {
  if (p.cover) { const u = plCoverUrl(p); return `<div class="pcov one"><img src="${u}" alt=""></div>`; }
  const ts = p.trackIds.map(tr).filter(Boolean);
  const withCov = ts.filter(t => t.cover);
  if (withCov.length >= 4) return `<div class="pcov">${withCov.slice(0, 4).map(t => `<img src="${coverUrl(t)}" alt="">`).join('')}</div>`;
  if (ts.length) return `<div class="pcov one">${coverHTML(withCov[0] || ts[0])}</div>`;
  return `<div class="pcov one"><div class="cov" style="background:${gradFor(p.id)}">${icon('list')}</div></div>`;
}

const plCovers = new WeakMap();
function plCoverUrl(p) { let u = plCovers.get(p.cover); if (!u) { u = URL.createObjectURL(p.cover); plCovers.set(p.cover, u); } return u; }
function playlistsView() {
  const favN = [...S.tracks.values()].filter(t => t.favorite).length;
  return `<div class="hdr"><h1>${T('playlists')}</h1><button class="ibtn" data-a="newPl">${icon('plus')}</button></div>
    <div class="group">
      <button class="cell" style="width:100%" data-a="open" data-type="stats"><span class="ico">${icon('chart')}</span><span class="lbl"><div>${T('stats')}</div><div class="muted" style="font-size:13px">${T('statsSub')}</div></span>${icon('right', 'chev')}</button>
      <button class="cell" style="width:100%" data-a="open" data-type="smartlist" data-id="fav"><span class="ico">${icon('heartf')}</span><span class="lbl">${T('favorites')}</span><span class="val">${favN}</span></button>
    </div>
    <div class="sec">${T('playlists')}</div>
    <div class="plgrid">
      ${S.playlists.map(p => {
        const dur = p.trackIds.reduce((a, id) => a + (tr(id)?.duration || 0), 0);
        return `<button class="pl" data-a="open" data-type="playlist" data-id="${p.id}" style="text-align:left">${playlistCover(p)}<div class="pn">${esc(p.name)}</div><div class="pm">${T('tracksN', p.trackIds.length)} · ${fmtTime(dur)}</div></button>`;
      }).join('')}
      <button class="pl new" data-a="newPl" style="text-align:left"><div class="pcov">${icon('plus')}</div><div class="pn">${T('newPlaylist')}</div></button>
    </div>`;
}

function playlistView(id) {
  const p = S.playlists.find(x => x.id === id);
  if (!p) { S.stack.pop(); return playlistsView(); }
  const ts = p.trackIds.map(tr).filter(Boolean);
  const dur = ts.reduce((a, t) => a + (t.duration || 0), 0);
  return `<div class="hdr">${backBtn()}<h2></h2><button class="ibtn" data-a="plMenu" data-id="${p.id}">${icon('more')}</button></div>
    <div style="display:flex;gap:16px;align-items:center;margin-bottom:14px" class="pl">
      <div style="width:130px;flex:none">${playlistCover(p)}</div>
      <div style="min-width:0"><div style="font-size:24px;font-weight:800;word-break:break-word">${esc(p.name)}</div>
      <div class="muted">${T('tracksN', ts.length)} · ${fmtTime(dur)}</div></div>
    </div>
    <div class="row2" style="margin-bottom:12px">
      <button class="btn primary" data-a="playList" data-list="pl:${p.id}" ${ts.length ? '' : 'disabled'}>${icon('play', 'fill')} ${T('playAll')}</button>
      <button class="btn" data-a="shuffleList" data-list="pl:${p.id}" ${ts.length ? '' : 'disabled'}>${icon('shuffle')} ${T('shuffle')}</button>
    </div>
    <button class="chip" data-a="plAdd" data-id="${p.id}" style="margin-bottom:8px">${icon('plus')} ${T('addTracks')}</button>
    ${listHTML('pl:' + p.id, ts, { ctx: p.id, empty: `<div class="empty">${icon('list')}<div>${T('emptyPl')}</div></div>` })}`;
}

// ----- smart -----
const SMART = [
  ['recent', 'clock', 'linear-gradient(135deg,#2563eb,#7c3aed)'],
  ['most', 'fire', 'linear-gradient(135deg,#ea580c,#db2777)'],
  ['added', 'inbox', 'linear-gradient(135deg,#059669,#0ea5e9)'],
  ['rec', 'sparkle', 'linear-gradient(135deg,#7c3aed,#ec4899)'],
  ['rare', 'snow', 'linear-gradient(135deg,#475569,#0891b2)'],
  ['fav', 'heartf', 'linear-gradient(135deg,#e11d48,#f97316)'],
];
function smartTracks(key) {
  const all = [...S.tracks.values()];
  const by = (f, d = -1) => all.slice().sort((a, b) => d * (f(a) - f(b)));
  switch (key) {
    case 'recent': return by(t => t.lastPlayed || 0).filter(t => t.lastPlayed).slice(0, 50);
    case 'most': return by(t => t.playCount || 0).filter(t => t.playCount).slice(0, 50);
    case 'added': return by(t => t.addedAt).slice(0, 50);
    case 'rare': return all.slice().sort((a, b) => (a.playCount || 0) - (b.playCount || 0) || (a.lastPlayed || 0) - (b.lastPlayed || 0)).slice(0, 50);
    case 'fav': return all.filter(t => t.favorite).sort((a, b) => b.addedAt - a.addedAt);
    case 'rec': {
      // affinity by artist + favorites + "haven't heard in a while", reshuffled daily
      const art = {};
      all.forEach(t => { if (t.artist) art[t.artist] = (art[t.artist] || 0) + (t.playCount || 0) + (t.favorite ? 5 : 0); });
      const maxA = Math.max(1, ...Object.values(art));
      const day = Math.floor(Date.now() / 864e5);
      const now = Date.now();
      return all.map(t => {
        const since = t.lastPlayed ? (now - t.lastPlayed) / 864e5 : 30;
        let s = (t.favorite ? 3 : 0) + (art[t.artist] || 0) / maxA * 3 + Math.min(since, 30) / 10 + Math.min(t.playCount || 0, 20) / 10;
        if (since < 0.3) s -= 4;
        s += (hashHue(t.id + day) / 360) * 2.5;
        return { t, s };
      }).sort((a, b) => b.s - a.s).slice(0, 30).map(x => x.t);
    }
  }
  return [];
}
function smartView() {
  return `<div class="hdr"><h1>Smart</h1></div><div class="muted" style="margin:-4px 0 14px">${T('smartSub')}</div>
  <div class="smartgrid">${SMART.map(([k, ic, g]) => `<button class="smart" style="background:${g}" data-a="open" data-type="smartlist" data-id="${k}">${icon(ic)}<div><h4>${T('sm_' + k)}</h4><div class="n">${T('tracksN', smartTracks(k).length)}</div></div></button>`).join('')}</div>`;
}
function smartListView(key) {
  const ts = smartTracks(key);
  return `<div class="hdr">${backBtn()}<h2>${T('sm_' + key)}</h2></div>
    <div class="row2" style="margin-bottom:12px">
      <button class="btn primary" data-a="playList" data-list="smart:${key}" ${ts.length ? '' : 'disabled'}>${icon('play', 'fill')} ${T('playAll')}</button>
      <button class="btn" data-a="shuffleList" data-list="smart:${key}" ${ts.length ? '' : 'disabled'}>${icon('shuffle')} ${T('shuffle')}</button>
    </div>
    ${listHTML('smart:' + key, ts, { empty: `<div class="empty">${icon('sparkle')}<div>${T('noStats')}</div></div>` })}`;
}

// ----- stats -----
let statsCache = null;
async function loadStats() {
  const periods = { d7: 7, d30: 30, y1: 365, allTime: 36500 };
  const days = periods[S.statsPeriod];
  const since = Date.now() - days * 864e5;
  const plays = await db.playsSince(since);
  statsCache = { period: S.statsPeriod, plays, days };
  if (viewKey() === 'stats:') render();
}
function statsView() {
  const P_ = ['d7', 'd30', 'y1', 'allTime'];
  const head = `<div class="hdr">${backBtn()}<h2>${T('stats')}</h2></div>
    <div class="toolbar">${P_.map(p => `<button class="chip ${S.statsPeriod === p ? 'on' : ''}" data-a="statsPeriod" data-p="${p}">${T(p)}</button>`).join('')}</div>`;
  if (!statsCache || statsCache.period !== S.statsPeriod) { loadStats(); return head + `<div class="empty">…</div>`; }
  const { plays, days } = statsCache;
  if (!plays.length) return head + `<div class="empty">${icon('chart')}<div>${T('noStats')}</div></div>`;
  const secs = plays.reduce((a, p) => a + (p.seconds || 0), 0);
  const counted = plays.filter(p => p.counted);
  const per = {};
  plays.forEach(p => { per[p.trackId] = per[p.trackId] || { n: 0, s: 0 }; per[p.trackId].s += p.seconds || 0; if (p.counted) per[p.trackId].n++; });
  const fmtDur = s => s >= 3600 ? `${(s / 3600).toFixed(1)} ${T('h')}` : s >= 60 ? `${Math.round(s / 60)} ${T('m')}` : `${Math.round(s)} ${T('sec')}`;
  // chart buckets
  const buckets = [];
  const now = new Date();
  const lang = getLang();
  if (days <= 30) {
    for (let i = days - 1; i >= 0; i--) { const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i); buckets.push({ from: +d, to: +d + 864e5, label: d.toLocaleDateString(lang, { day: 'numeric', month: 'short' }), v: 0 }); }
  } else {
    const first = days > 400 ? new Date(Math.min(...plays.map(p => p.at))) : new Date(now.getFullYear(), now.getMonth() - 11, 1);
    let d = new Date(first.getFullYear(), first.getMonth(), 1);
    while (d <= now) { const n = new Date(d.getFullYear(), d.getMonth() + 1, 1); buckets.push({ from: +d, to: +n, label: d.toLocaleDateString(lang, { month: 'short' }), v: 0 }); d = n; }
  }
  plays.forEach(p => { const b = buckets.find(b => p.at >= b.from && p.at < b.to); if (b) b.v += p.seconds || 0; });
  const max = Math.max(1, ...buckets.map(b => b.v));
  const top = Object.entries(per).filter(([id]) => tr(id)).sort((a, b) => b[1].n - a[1].n || b[1].s - a[1].s).slice(0, 10);
  const topMax = Math.max(1, ...top.map(x => x[1].n));
  const arts = {};
  Object.entries(per).forEach(([id, v]) => { const t = tr(id); if (!t) return; const a = artistOf(t); arts[a] = (arts[a] || 0) + v.s; });
  const topA = Object.entries(arts).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const topAMax = Math.max(1, ...topA.map(x => x[1]));
  return head + `
    <div class="stats-top">
      <div class="stat"><b>${fmtDur(secs)}</b><span>${T('listenTime')}</span></div>
      <div class="stat"><b>${counted.length}</b><span>${T('playsC')}</span></div>
      <div class="stat"><b>${Object.keys(per).length}</b><span>${T('uniq')}</span></div>
    </div>
    <div class="card"><h3>${days <= 30 ? T('byDay') : T('byMonth')}</h3>
      <div class="chart">${buckets.map(b => `<div class="b" style="height:${Math.max(1.5, b.v / max * 100)}%" title="${esc(b.label)}: ${fmtDur(b.v)}"></div>`).join('')}</div>
      <div class="chart-l"><span>${esc(buckets[0]?.label || '')}</span><span>${esc(buckets[buckets.length - 1]?.label || '')}</span></div>
    </div>
    <div class="sec">${T('topTracks')}</div>
    <div>${top.map(([id, v], i) => { const t = tr(id); return `<div class="rank trow" data-id="${id}" data-i="${i}" data-solo="1"><span class="num">${i + 1}</span>${coverHTML(t)}<div class="tinfo"><div class="tt">${esc(t.title)}</div><div class="ts">${esc(artistOf(t))} · ${T('playsN', v.n)}</div><div class="meter"><i style="width:${v.n / topMax * 100}%"></i></div></div></div>`; }).join('')}</div>
    <div class="sec">${T('topArtists')}</div>
    <div class="card">${topA.map(([a, s], i) => `<div class="rank"><span class="num">${i + 1}</span><div class="tinfo"><div class="tt">${esc(a)}</div><div class="meter"><i style="width:${s / topAMax * 100}%"></i></div></div><span class="muted" style="font-size:13px">${fmtDur(s)}</span></div>`).join('')}</div>
    <div style="height:10px"></div><button class="btn block danger" data-a="resetStats">${T('resetStats')}</button>`;
}

// ----- import -----
function importView() {
  const hist = JSON.parse(localStorage.getItem('vibra.heard') || '[]');
  return `<div class="hdr"><h1>${T('import')}</h1></div>
  <div class="card shazam-card">
    <h3>${icon('shazam')} ${T('recTitle')}</h3><p>${T('shzSteps')}</p>
    <div class="row2"><a class="btn" href="shazam://" data-nohap style="text-decoration:none">${icon('shazam')} ${T('shzOpen')}</a><button class="btn primary" data-a="shzPaste">${icon('download')} ${T('shzPaste')}</button></div>
    ${S.set.auddToken ? `<button class="btn block" data-a="recMic" id="recbtn" style="margin-top:10px">${icon('mic')} ${T('recListen')}</button>` : ''}
    ${hist.length ? `<div class="sec" style="margin:14px 0 4px">${T('recHistory')}</div>${hist.slice(0, 8).map((h, i) => `<button class="rank" data-a="recShow" data-i="${i}" style="width:100%;text-align:left">${h.art ? `<div class="cov"><img src="${esc(h.art)}" alt=""></div>` : `<div class="cov" style="background:${gradFor(h.title)}">${icon('music')}</div>`}<div class="tinfo"><div class="tt">${esc(h.title)}</div><div class="ts">${esc(h.artist)}</div></div></button>`).join('')}` : ''}
  </div>
  <div class="card">
    <h3>${icon('link')} ${T('imp_link')}</h3><p>${T('imp_linkSub')}</p>
    <div style="display:flex;gap:8px;margin-bottom:10px"><input class="tinput" id="tkurl" placeholder="${T('linkPh')}" inputmode="url" autocomplete="off"><button class="btn" data-a="pasteTk">${T('paste')}</button></div>
    <button class="btn primary block" data-a="linkGo">${icon('wave')} ${T('extract')}</button>
    <div class="muted" style="font-size:12.5px;margin-top:8px">${icon('tiktok')} TikTok · ${icon('video')} YouTube · Instagram · SoundCloud · VK · X · mp3</div>
  </div>
  <div class="card">
    <h3>${icon('mic')} ${T('podcasts')}</h3><p>${T('podcastsSub')}</p>
    <div style="display:flex;gap:8px"><input class="tinput" id="pdq" placeholder="${T('podcastPh')}" autocomplete="off" enterkeyhint="search"><button class="btn" data-a="podSearch">${icon('search')}</button></div>
  </div>
  <div class="card"><h3>${icon('folder')} ${T('imp_files')}</h3><p>${T('imp_filesSub')}</p>
    <button class="btn primary block" data-a="impFiles">${icon('file')} ${T('chooseFiles')}</button></div>
  <div class="card"><h3>${icon('video')} ${T('imp_video')}</h3><p>${T('imp_videoSub')}</p>
    <button class="btn primary block" data-a="impVideo">${icon('video')} ${T('chooseVideo')}</button></div>
  <div class="card"><h3>${icon('wifi')} ${T('imp_wifi')}</h3><p>${T('imp_wifiSub')}</p>
    <button class="btn primary block" data-a="receive">${icon('receive')} ${T('receive')}</button></div>
  <div class="card"><h3>${icon('phone')} ${T('imp_dev')}</h3><p>${T('imp_devSub')}</p>
    <div class="row2"><button class="btn primary" data-a="receive">${icon('receive')} ${T('receive')}</button><button class="btn" data-a="sendLib">${icon('send')} ${T('sendTo')}</button></div></div>
  <div class="card"><h3>${icon('list')} ${T('imp_bundle')}</h3><p>${T('imp_bundleSub')}</p>
    <button class="btn block" data-a="impBundle">${icon('file')} ${T('chooseFile')}</button></div>
  <div class="card"><h3>${icon('apple')} ${T('imp_am')}</h3><p style="margin:0">${T('amText')}</p></div>`;
}

// ----- recognition (Shazam-like) -----
let recBusy = false;
function saveHeard(r) {
  const h = JSON.parse(localStorage.getItem('vibra.heard') || '[]').filter(x => !(x.title === r.title && x.artist === r.artist));
  h.unshift({ ...r, at: Date.now() });
  localStorage.setItem('vibra.heard', JSON.stringify(h.slice(0, 30)));
}
function recErr(e) {
  if (e?.name === 'NotAllowedError') return T('micDenied');
  if ((e?.code === 901 || e?.code === 902) && !S.set.auddToken) { setTimeout(() => keySheet(), 600); return T('recLimit'); }
  if (e?.code === 901 || e?.code === 902 || /limit|token/i.test(e?.message || '')) return T('recLimit');
  return T('recFail') + (e?.message ? ': ' + e.message : '');
}
function recResultSheet(r, track) {
  openSheet(`<div style="text-align:center">
      ${r.art ? `<img src="${esc(r.art)}" alt="" style="width:200px;height:200px;border-radius:18px;box-shadow:0 12px 40px rgba(0,0,0,.4);object-fit:cover">` : `<div class="cov" style="width:200px;height:200px;margin:0 auto;border-radius:18px;background:${gradFor(r.title)}">${icon('music')}</div>`}
      <div style="font-size:22px;font-weight:800;margin-top:14px">${esc(r.title)}</div>
      <div class="muted" style="font-size:16px">${esc(r.artist)}${r.album ? ' — ' + esc(r.album) : ''}</div>
      ${r.release ? `<div class="muted" style="font-size:13px;margin-top:2px">${esc(r.release)}</div>` : ''}
    </div><div style="height:16px"></div>
    <div style="display:flex;flex-direction:column;gap:10px">
      ${track ? `<button class="btn primary" id="rapply">${icon('check')} ${T('recApply')}</button>` : ''}
      ${track ? '' : `<button class="btn primary" id="rdl">${icon('download')} ${T('songDownload')}</button>`}
      ${r.link ? `<a class="btn" href="${esc(r.link)}" target="_blank" rel="noopener" style="text-decoration:none">${icon('link')} ${T('recOpen')}</a>` : ''}
      <button class="btn" id="rcopy">${icon('share')} ${T('share')}</button>
    </div>`, (sh, close) => {
    if ($('#rdl', sh)) $('#rdl', sh).onclick = () => { close(); downloadSong({ title: r.title, artist: r.artist, album: r.album, art: r.art }); };
    $('#rcopy', sh).onclick = async () => { const text = `${r.artist} — ${r.title}${r.link ? '\n' + r.link : ''}`; try { await navigator.share({ text }); } catch { try { await navigator.clipboard.writeText(text); toast('✓'); } catch {} } };
    if (track) $('#rapply', sh).onclick = async () => {
      track.title = r.title; track.artist = r.artist; if (r.album) track.album = r.album;
      if (r.art && !track.cover) { try { const c = await fetch(r.art); if (c.ok) { const { squareImage } = await import('./meta.js'); track.cover = await squareImage(await c.blob()); } } catch {} }
      await saveTrack(track); close(); tap(); toast('✓ ' + r.title);
      if (P.state.current === track.id) P.updateSession();
      render(); autoLyrics([track]);
    };
  });
}
function keySheet(after) {
  openSheet(`<h3>${T('recTitle')}</h3>
    <p class="muted" style="font-size:14px">${T('keyText')}</p>
    <a class="btn block" href="https://dashboard.audd.io/" target="_blank" rel="noopener" style="text-decoration:none;margin-bottom:12px">${icon('link')} ${T('keyGet')}</a>
    <label class="field"><span>${T('auddKey')}</span><input id="adkey" value="${esc(S.set.auddToken || '')}" autocomplete="off"></label>
    <button class="btn primary block" id="adsave">${T('save')}</button>`, (sh, close) => {
    $('#adsave', sh).onclick = () => { const v = $('#adkey', sh).value.trim(); if (!v) return; S.set.auddToken = v; saveSet(); close(); after?.(); };
  });
}
async function recMic() {
  if (recBusy) return;

  if (!online()) { toast(T('offline')); return; }
  recBusy = true; tap('medium');
  const btn = () => $('#recbtn');
  const setBtn = (html, p) => { const b = btn(); if (b) { b.innerHTML = html; b.style.background = p != null ? `linear-gradient(90deg, var(--accent) ${p * 100}%, var(--bg3) ${p * 100}%)` : ''; } };
  const tst = toast(T('recListening'), { progress: 0 });
  try {
    const { recordMic, recognize } = await import('./recognize.js');
    if (P.state.playing) { P.stop(); }
    P.setRecording(true);
    let blob;
    try { blob = await recordMic(10, p => { tst.update(T('recListening'), p); setBtn(`${icon('mic')} ${T('recListening')}`, p); }); }
    finally { P.setRecording(false); }
    tst.update(T('recSearching'), null); setBtn(`${icon('search')} ${T('recSearching')}`);
    const r = await recognize(blob, S.set.auddToken);
    if (!r) { tst.close(T('recNone'), 3000); return; }
    tst.close(); tap('heavy'); saveHeard(r); render(); recResultSheet(r);
  } catch (e) { console.warn(e); tst.close(recErr(e), 4000); }
  finally { recBusy = false; setBtn(`${icon('mic')} ${T('recListen')}`); }
}
async function recTrack(id) {
  if (recBusy) return;

  if (!online()) { toast(T('offline')); return; }
  recBusy = true;
  const t = tr(id);
  const tst = toast(T('recSearching'), { progress: 0.3 });
  try {
    const { clipFromTrack, recognize } = await import('./recognize.js');
    const clip = await clipFromTrack(await db.blob(id));
    tst.update(T('recSearching'), 0.7);
    const r = await recognize(clip, S.set.auddToken);
    if (!r) { tst.close(T('recNone'), 3000); return; }
    tst.close(); saveHeard(r); recResultSheet(r, t);
  } catch (e) { console.warn(e); tst.close(recErr(e), 4000); }
  finally { recBusy = false; }
}

// ----- podcasts -----
async function podcastSearch(q) {
  if (!q) return;
  if (!online()) { toast(T('offline')); return; }
  const { searchPodcasts } = await import('./importers.js');
  const tst = toast(T('searching'));
  let list = [];
  try { list = await searchPodcasts(q); } catch {}
  tst.close();
  if (!list.length) { toast(T('nothingFound')); return; }
  openSheet(`<h3>${T('podcasts')}</h3>${list.map((p, i) => `<button class="rank" data-pi="${i}" style="width:100%;text-align:left"><div class="cov"><img src="${esc(p.art)}" alt=""></div><div class="tinfo"><div class="tt">${esc(p.name)}</div><div class="ts">${esc(p.author)}${p.count ? ' · ' + p.count : ''}</div></div>${icon('right', 'chev')}</button>`).join('')}`, (sh, close) => {
    sh.addEventListener('click', e => { const b = e.target.closest('[data-pi]'); if (!b) return; tap(); close(); podcastShow(list[+b.dataset.pi]); });
  });
}
async function podcastShow(show) {
  const { podcastEpisodes, downloadEpisode } = await import('./importers.js');
  const tst = toast(T('searching'));
  let eps = [];
  try { eps = await podcastEpisodes(show.feed, show.id); } catch (e) { tst.close(T('importFail') + ': ' + (e.message || ''), 3500); return; }
  tst.close();
  const lang = getLang();
  openSheet(`<div class="head"><div class="cov" style="width:64px;height:64px"><img src="${esc(show.art)}" alt=""></div><div class="tinfo"><div class="tt" style="white-space:normal">${esc(show.name)}</div><div class="ts">${esc(show.author)} · ${eps.length}</div></div></div>
    ${eps.slice(0, 100).map((ep, i) => `<div class="res"><div class="tt" style="white-space:normal">${esc(ep.title)}</div>
      <div class="ts">${ep.date ? new Date(ep.date).toLocaleDateString(lang, { day: 'numeric', month: 'short', year: 'numeric' }) : ''}${ep.duration ? ' · ' + fmtTime(ep.duration) : ''}${ep.size ? ' · ' + fmtSize(ep.size) : ''}</div>
      ${ep.desc ? `<div class="muted" style="font-size:13px;margin:5px 0;max-height:2.7em;overflow:hidden">${esc(ep.desc)}</div>` : ''}
      <button class="btn primary" data-ei="${i}" style="height:36px;margin-top:4px">${icon('download')} ${T('download')}</button></div>`).join('')}`, sh => {
    sh.addEventListener('click', async e => {
      const b = e.target.closest('[data-ei]'); if (!b || b.disabled) return;
      b.disabled = true; tap();
      const ep = eps[+b.dataset.ei];
      const t2 = toast(ep.title, { progress: 0 });
      try {
        const item = await downloadEpisode(ep, show, (p, got) => t2.update(`${ep.title} · ${fmtSize(got)}`, p));
        await addItems([item]); t2.close('✓ ' + ep.title); b.innerHTML = icon('check') + ' ' + T('done');
      } catch (err) {
        console.warn(err);
        if (err.step === 'cors') {
          // the file can still be opened in Safari → Share → Save to Files → import it from Files
          t2.close(T('podNoCors'), 6000);
          b.outerHTML = `<a class="btn" href="${esc(ep.url.replace(/^http:\/\//, 'https://'))}" target="_blank" rel="noopener" data-nohap style="height:36px;margin-top:4px">${icon('share')} ${T('podOpenFile')}</a>`;
        } else { t2.close(T('importFail') + ': ' + (err.message || ''), 3500); b.disabled = false; }
      }
    });
  });
}

// ----- links (TikTok / YouTube / Instagram / direct) -----
async function importLink(raw) {
  raw = (raw || '').trim();
  if (!raw) { toast(T('linkBad')); return; }
  const m = raw.match(/https?:\/\/\S+/);
  const url = m ? m[0].replace(/[)\]}>,.]+$/, '') : '';
  if (!online()) { toast(T('offline')); return; }
  const I = await import('./importers.js');
  tap();
  // a song name, or a Shazam / Apple Music / Spotify share → find the full track
  if (!url || I.isShazam(url) || I.isAppleMusic(url) || I.isSpotify(url)) return downloadSong(raw);
  const tst = toast(T('tiktokFetching'), { progress: 0.1 });
  const onStatus = (s, p, got) => s === 'fetch' ? tst.update(T('tiktokFetching'), 0.15)
    : tst.update(T('tiktokDownloading') + (got ? ' · ' + fmtSize(got) : ''), p == null ? 0.5 : 0.2 + p * 0.8);
  try {
    let item;
    if (I.isTikTok(url)) item = await I.fetchTikTok(url, onStatus);
    else if (I.isYouTube(url)) item = I.markSource(await I.fetchYouTube(url, onStatus), 'YT');
    else if (I.isInstagram(url)) item = await I.fetchViaCobalt(url, onStatus);
    else { try { item = await I.fetchUrl(url); } catch { item = await I.fetchViaCobalt(url, onStatus); } }
    await addItems([item]);
    const inp = $('#tkurl'); if (inp) inp.value = '';
    tst.close(`✓ ${item.track.title}`); tap('heavy');
  } catch (e) {
    console.warn(e);
    const why = e.step === 'content' ? T('errContent') : e.step === 'download' ? T('errDownload') : T('errApi');
    tst.close(`${T('importFail')}: ${why}${e.message ? ` (${e.message})` : ''}`, 6000);
  }
}
async function downloadSong(textOrSong) {
  const I = await import('./importers.js');
  const tst = toast(T('songSearching'), { progress: 0.08 });
  try {
    const item = await I.findSong(textOrSong, (st, p, got) => st === 'search' ? tst.update(T('songSearching'), 0.08)
      : st === 'fetch' ? tst.update(T('tiktokFetching'), 0.15)
      : tst.update(T('tiktokDownloading') + (got ? ' · ' + fmtSize(got) : ''), p == null ? 0.5 : 0.2 + p * 0.8));
    await addItems([item]);
    const inp = $('#tkurl'); if (inp) inp.value = '';
    tst.close(`✓ ${item.track.artist ? item.track.artist + ' — ' : ''}${item.track.title}`, 3000); tap('heavy');
  } catch (e) {
    console.warn(e);
    tst.close(`${T('importFail')}: ${e.step === 'notfound' ? T('songNotFound') : e.step === 'content' ? T('errContent') : T('errApi')}`, 5000);
  }
}
function serverSheet() {
  openSheet(`<h3>${T('ownServer')}</h3>
    <p class="muted" style="font-size:14px">${T('serverText')}</p>
    <label class="field"><span>${T('serverUrl')}</span><input id="cburl" placeholder="https://cobalt.example.com" value="${esc(S.set.cobalt || '')}" inputmode="url" autocomplete="off"></label>
    <button class="btn primary block" id="cbsave">${T('save')}</button>`, (sh, close) => {
    $('#cbsave', sh).onclick = () => { S.set.cobalt = $('#cburl', sh).value.trim(); saveSet(); close(); render(); };
  });
}

// ----- settings -----
function sw(key, label, ic, sub = '') {
  return `<label class="cell"><span class="ico">${icon(ic)}</span><span class="lbl">${label}${sub ? `<div class="muted sub">${sub}</div>` : ''}</span>
    <span class="switch"><input type="checkbox" switch data-set="${key}" ${S.set[key] ? 'checked' : ''}><span></span></span></label>`;
}
function seg(key, opts) {
  return `<div class="seg">${opts.map(([v, l]) => `<button class="${String(S.set[key]) === String(v) ? 'on' : ''}" data-a="setSeg" data-k="${key}" data-v="${v}">${esc(l)}</button>`).join('')}</div>`;
}
function settingsView() {
  const sel = (key, opts) => `<span class="selwrap"><select data-set="${key}">${opts.map(([v, l]) => `<option value="${v}" ${String(S.set[key]) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>${icon('down')}</span>`;
  const st = S.set;
  setTimeout(fillStorage, 0);
  return `<div class="hdr"><h1>${T('settings')}</h1></div>
  <div class="sec">${T('look')}</div>
  <div class="group">
    <div class="cell col"><div class="row"><span class="ico">${icon('globe')}</span><span class="lbl">${T('language')}</span></div>${seg('lang', LANGS)}</div>
    <div class="cell col"><div class="row"><span class="ico">${icon('moon')}</span><span class="lbl">${T('theme')}</span></div>${seg('theme', [['y2016', '2016'], ['dark', T('th_dark')], ['light', T('th_light')], ['mono', T('th_monoS')], ['system', T('th_auto')]])}</div>
    ${sw('haptics', T('haptics'), 'vibrate', T('hapticsSub'))}
  </div>
  <div class="sec">${T('playback')}</div>
  <div class="group">
    <div class="cell col"><div class="row"><span class="ico">${icon('repeat')}</span><span class="lbl">${T('repeatMode')}<div class="muted sub">${T('repeatSub')}</div></span></div>${seg('repeat', [['off', T('rp_off')], ['all', T('rp_all')], ['one', T('rp_one')]])}</div>
    ${sw('resume', T('resumeOpt'), 'play', T('resumeSub'))}
    <div class="cell col"><div class="row"><span class="ico">${skipIcon(1)}</span><span class="lbl">${T('skipSec')}<div class="muted sub">${T('skipSub')}</div></span></div>${seg('skipSec', [5, 10, 15, 20, 30].map(v => [v, v + ' ' + T('sec')]))}
      <div class="row" style="gap:10px;margin-top:8px"><span class="muted" style="font-size:14px">${T('skipOwn')}</span><input class="tinput" type="number" inputmode="numeric" min="1" max="600" data-set="skipSec" value="${st.skipSec}" style="width:90px;text-align:center"></div></div>
  </div>
  <div class="sec">${T('soundSec')}</div>
  <div class="group">
    <button class="cell" data-a="eq"><span class="ico">${icon('eq')}</span><span class="lbl">${T('eq')}</span><span class="val">${st.eqOn ? T('pr_' + st.eqPreset) : T('off')}</span>${icon('right', 'chev')}</button>
    <button class="cell" data-a="diag"><span class="ico">${icon('clock')}</span><span class="lbl">Проверка плеера<div class="muted sub">Замер задержек паузы и перемотки на этом телефоне</div></span>${icon('right', 'chev')}</button>
  </div>
  <div class="sec">${T('screenSec')}</div>
  <div class="group">
    <div class="cell col"><div class="row"><span class="ico">${icon('phone')}</span><span class="lbl">${T('bottomAdj')}<div class="muted sub">${T('bottomAdjSub')}</div></span><span class="val" id="badjval">${st.bottomAdj > 0 ? '+' : ''}${st.bottomAdj} px</span></div>
      <input type="range" min="-40" max="40" step="1" value="${st.bottomAdj}" data-set="bottomAdj" style="--p:${(st.bottomAdj + 40) / 80 * 100}%">
      <button class="chip" data-a="bottomAuto" style="align-self:flex-start">${T('auto')}</button></div>
  </div>
  <div class="sec">${T('lyricsSec')}</div>
  <div class="group">
    ${sw('autoLyrics', T('autoLyrics'), 'lyrics', T('autoLyricsSub'))}
    <label class="cell"><span class="ico">${icon('mic')}</span><span class="lbl">${T('aiLang')}</span>${sel('aiLang', AI_LANGS)}</label>
  </div>
  <div class="sec">${T('servicesSec')}</div>
  <div class="group">
    <label class="cell col"><div class="row"><span class="ico">${icon('shazam')}</span><span class="lbl">${T('auddKey')}<div class="muted sub">${T('auddKeySub')}</div></span></div><input class="tinput" data-set="auddToken" value="${esc(st.auddToken || '')}" placeholder="API token" autocomplete="off"></label>
    <button class="cell" data-a="serverSheet"><span class="ico">${icon('video')}</span><span class="lbl">${T('ownServer')}<div class="muted sub">${st.cobalt ? esc(st.cobalt) : T('ownServerSub')}</div></span>${icon('right', 'chev')}</button>
    <label class="cell"><span class="ico">${icon('ai')}</span><span class="lbl">${T('whisperModel')}</span>${sel('whisper', [['Xenova/whisper-tiny', T('wm_tiny')], ['Xenova/whisper-base', T('wm_base')], ['Xenova/whisper-small', T('wm_small')]])}</label>
  </div>
  <div class="sec">${T('storage')}</div>
  <div class="group">
    <div class="cell"><span class="ico">${icon('disk')}</span><span class="lbl">${T('used')}</span><span class="val" id="stUsed">…</span></div>
    <button class="cell" data-a="persist"><span class="ico">${icon('check')}</span><span class="lbl">${T('persist')}</span><span class="val" id="stPersist"></span></button>
    <button class="cell" data-a="exportAll"><span class="ico">${icon('share')}</span><span class="lbl">${T('exportAll')}</span>${icon('right', 'chev')}</button>
    <button class="cell" style="color:var(--danger)" data-a="clearLib"><span class="ico">${icon('trash')}</span><span class="lbl">${T('clearLib')}</span></button>
  </div>
  <div class="sec">${T('about')}</div>
  <div class="card"><div class="logo" style="margin-bottom:10px"><img src="icons/icon.svg" alt=""><b style="font-size:20px">Vibra</b><span class="pill">${T('version')} ${VERSION}</span></div>
    <p>${T('aboutText')}</p><h3>${icon('phone')} ${T('install')}</h3><p style="margin:0">${T('installText')}</p></div>`;
}
// ---------------- player check: real numbers from this phone ----------------
function diagSheet() {
  const engBtns = () => [['blob', 'Способ A'], ['sw', 'Способ B']].map(([v, l]) => `<button class="${P.getEngine() === v ? 'on' : ''}" data-eng="${v}">${l}</button>`).join('');
  openSheet(`<h3>Проверка плеера</h3>
    <p class="muted" style="margin:0 0 10px;font-size:14px">Способ воспроизведения. Переключи и сравни паузу и перемотку на слух:</p>
    <div class="seg" id="engSeg">${engBtns()}</div>
    <p class="muted" style="margin:10px 0;font-size:13px">A — как сейчас. B — песня отдаётся плееру как файл из интернета (так работают онлайн-плееры).</p>
    <button class="btn primary" id="diagRun" style="width:100%">Запустить замер (≈20 с, будет играть музыка)</button>
    <pre id="diagOut" style="white-space:pre-wrap;font-size:12.5px;line-height:1.4;margin:12px 0;user-select:text;-webkit-user-select:text"></pre>
    <button class="btn" id="diagCopy" style="width:100%;display:none">Скопировать результат</button>`, (sh) => {
    $('#engSeg', sh).onclick = e => { const b = e.target.closest('[data-eng]'); if (!b) return; tap(); P.setEngine(b.dataset.eng); P.reopen(); $('#engSeg', sh).innerHTML = engBtns(); };
    $('#diagRun', sh).onclick = () => runDiag(sh);
    $('#diagCopy', sh).onclick = async () => { try { await navigator.clipboard.writeText($('#diagOut', sh).textContent); toast('Скопировано'); } catch {} };
  });
}
async function runDiag(sh) {
  const out = $('#diagOut', sh), btn = $('#diagRun', sh); btn.disabled = true;
  const log = s => { out.textContent += s + '\n'; };
  out.textContent = '';
  const id = P.state.current || [...S.tracks.keys()][0];
  if (!id) { log('Нет треков'); btn.disabled = false; return; }
  P.pause();
  const blob = await db.blob(id);
  // both test players are started inside this tap (iPhone allows play only from a tap)
  const mkA = src => { const a = new Audio(); a.setAttribute('playsinline', ''); a.preload = 'auto'; a.src = src; return a; };
  const bu = URL.createObjectURL(blob);
  const A = mkA(bu), B = navigator.serviceWorker?.controller ? mkA(P.swUrl(id)) : null;
  const starts = [A, B].filter(Boolean).map(a => { const t0 = performance.now(); return a.play().then(() => performance.now() - t0, e => 'ошибка ' + e.name); });
  const ev = (a, name, ms = 4000) => new Promise(r => { const t0 = performance.now(); const f = () => { a.removeEventListener(name, f); r(Math.round(performance.now() - t0)); }; a.addEventListener(name, f); setTimeout(() => { a.removeEventListener(name, f); r('>' + ms); }, ms); });
  const moved = (a, from, ms = 4000) => new Promise(r => { const t0 = performance.now(); const k = () => { if (a.currentTime > from + 0.05 && !a.seeking) return r(Math.round(performance.now() - t0)); if (performance.now() - t0 > ms) return r('>' + ms); setTimeout(k, 10); }; k(); });
  const med = xs => { const n = xs.filter(x => typeof x === 'number').sort((a, b) => a - b); return n.length ? n[n.length >> 1] + ' мс' : String(xs[0]); };
  const st = await Promise.all(starts);
  const ver = navigator.userAgent.match(/OS (\d+[_\d]*)/)?.[1]?.replace(/_/g, '.') || '';
  log(`Vibra ${VERSION} · iOS ${ver} · ${P.getEngine()} · EQ ${S.set.eqOn ? 'вкл' : 'выкл'} · ${(blob.type || '?')} ${fmtSize(blob.size)}`);
  for (const [name, a, s0] of [['A (blob)', A, st[0]], ['B (как файл)', B, st[1]]]) {
    if (!a) { log(`${name}: нет service worker`); continue; }
    (a === A ? B : A)?.pause();
    log(`\n${name}\nзапуск: ${typeof s0 === 'number' ? Math.round(s0) + ' мс' : s0}`);
    if (typeof s0 !== 'number') continue;
    if (a.paused) { const p = a.play(); await p.catch(() => {}); }
    await new Promise(r => setTimeout(r, 600));
    const d = a.duration || 60;
    const seeks = [], sounds = [];
    for (let k = 0; k < 4; k++) {
      const to = Math.min(d - 5, 10 + k * 15); const s1 = ev(a, 'seeked'); a.currentTime = to;
      seeks.push(await s1); sounds.push(await moved(a, to)); await new Promise(r => setTimeout(r, 250));
    }
    log(`перемотка: готово за ${med(seeks)}, звук пошёл через ${med(sounds)}`);
    let to = 5; const t0 = performance.now();
    for (let k = 0; k < 6; k++) { to = Math.min(d - 5, to + 7); a.currentTime = to; await new Promise(r => setTimeout(r, 60)); }
    const last = await moved(a, to); log(`6 перемоток подряд: звук с последнего места через ${typeof last === 'number' ? last : last} мс после последней (всего ${Math.round(performance.now() - t0)} мс)`);
    const pz = []; const pl = [];
    for (let k = 0; k < 3; k++) {
      const p1 = ev(a, 'pause'); const t1 = performance.now(); a.pause(); await p1; pz.push(Math.round(performance.now() - t1));
      await new Promise(r => setTimeout(r, 300));
      const at = a.currentTime; const t2 = performance.now(); a.play().catch(() => {}); const m = await moved(a, at); pl.push(m); void t2;
      await new Promise(r => setTimeout(r, 300));
    }
    log(`пауза (событие): ${med(pz)} · после «играть» звук через ${med(pl)}`);
    const tg0 = performance.now(); for (let k = 0; k < 12; k++) { k % 2 ? a.play().catch(() => {}) : a.pause(); await new Promise(r => setTimeout(r, 50)); }
    const settle = await moved(a, a.currentTime, 5000);
    log(`12 быстрых пауза/плей: после последнего звук через ${settle} мс (всего ${Math.round(performance.now() - tg0)} мс)`);
    a.pause();
  }
  [A, B].forEach(a => { if (a) { a.pause(); a.removeAttribute('src'); a.load(); } });
  URL.revokeObjectURL(bu);
  log('\nГотово. Нажми «Скопировать» и пришли мне.');
  $('#diagCopy', sh).style.display = ''; btn.disabled = false;
}
async function fillStorage() {
  const used = $('#stUsed'); if (!used) return;
  try { const e = await navigator.storage.estimate(); used.textContent = `${fmtSize(e.usage)} / ${fmtSize(e.quota)}`; } catch { used.textContent = '—'; }
  try { $('#stPersist').textContent = (await navigator.storage.persisted()) ? '✓' : ''; } catch {}
}

// ---------------- mini & full player ----------------
function renderMini() {
  const t = tr(P.state.current);
  const m = $('#mini');
  if (S.sel) { renderSelBar(); return; }
  if (!t) { m.innerHTML = ''; m._id = null; return; }
  // same song: only the play/pause icon changes (no rebuild, the tap is answered at once)
  const tg = m.querySelector('[data-a=toggle]');
  if (tg && m._id === t.id && m._cov === t.cover && m._tt === t.title + '\n' + artistOf(t)) {
    if (m._pl !== P.state.playing) { m._pl = P.state.playing; setIcon(tg, P.state.playing ? 'pause' : 'play'); }
    return;
  }
  Object.assign(m, { _id: t.id, _cov: t.cover, _tt: t.title + '\n' + artistOf(t), _pl: P.state.playing });
  m.innerHTML = `<div class="mini" data-a="openFull">${coverHTML(t)}
    <div class="tinfo"><div class="tt">${esc(t.title)}</div><div class="ts">${esc(artistOf(t))}</div></div>
    <button class="ibtn plain" data-a="toggle">${icon(P.state.playing ? 'pause' : 'play')}</button>
    <button class="ibtn plain" data-a="next">${icon('next')}</button>
    <div class="bar" id="minibar"></div></div>`;
  updateTime();
}
function renderSelBar() {
  if (!S.sel) return;
  const n = S.sel.size, dis = n ? '' : 'disabled';
  const ctxPl = S.stack[S.stack.length - 1]?.type === 'playlist' ? S.stack[S.stack.length - 1].id : '';
  $('#mini').innerHTML = (`<div class="selbar">
    <button data-a="selPl" ${dis}>${icon('list')}<span>${T('addToPlaylist')}</span></button>
    <button data-a="selQueue" ${dis}>${icon('queue')}<span>${T('addToQueue')}</span></button>
    <button data-a="selFav" ${dis}>${icon('heart')}<span>${T('favorites')}</span></button>
    <button data-a="selShare" ${dis}>${icon('share')}<span>${T('share')}</span></button>
    <button data-a="selDel" class="danger" ${dis}>${icon('trash')}<span>${ctxPl ? T('removeFromPl').split(' ')[0] : T('delete')}</span></button>
  </div>`);
}

let lyr = null, lyrIdx = -1, lyrTouch = 0;
// circular arrow with the number of seconds inside
function skipIcon(dir) {
  const n = S.set.skipSec || 15;
  const arc = dir < 0 ? '<path d="M4.5 9A8 8 0 1 1 4 13"/><path d="M4 4.5V9h4.5"/>' : '<path d="M19.5 9A8 8 0 1 0 20 13"/><path d="M20 4.5V9h-4.5"/>';
  return `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${arc}<text x="12" y="15.6" text-anchor="middle" font-size="${n > 99 ? 6 : 8}" font-weight="700" fill="currentColor" stroke="none" font-family="-apple-system,system-ui,sans-serif">${n}</text></svg>`;
}
function renderFull(swap) {
  const t = tr(P.state.current);
  if (!t) { closeFull(); return; }
  const u = coverUrl(t);
  const st = P.state;
  const lyricsMode = S.fullMode === 'lyrics';
  $('#full').innerHTML = `<div class="full ${st.playing ? '' : 'paused'} ${swap ? 'swap ' + swap : ''}">
    ${u ? `<div class="bgblur" style="background-image:url(${u})"></div>` : `<div class="bgblur" style="background:${gradFor(t.id)}"></div>`}
    <div class="top"><button class="ibtn plain" data-a="closeFull">${icon('down')}</button>
      <div style="font-size:12px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;opacity:.75">${T('nowPlaying')}</div>
      <span style="display:flex;gap:2px"><button class="ibtn plain" data-a="queue">${icon('queue')}</button><button class="ibtn plain" data-a="tmenu" data-id="${t.id}">${icon('more')}</button></span></div>
    <div class="stage" id="stage">${lyricsMode ? lyricsHTML(t) : coverHTML(t, 'bigcov')}</div>
    <div class="meta"><div class="tinfo"><div class="tt">${esc(t.title)}</div><div class="ts">${esc(artistOf(t))}${t.album ? ' — ' + esc(t.album) : ''}</div></div>
      <button class="ibtn" data-a="favCur">${icon(t.favorite ? 'heartf' : 'heart')}</button></div>
    <input type="range" id="seek" min="0" max="${P.duration() || t.duration || 0}" step="0.1" value="0">
    <div class="times"><span id="tcur">0:00</span><span class="muted" id="tplays">${T('playsN', t.playCount || 0)}</span><span id="tleft">-0:00</span></div>
    <div class="ctrls">
      <button class="ibtn small ${st.shuffle ? 'on' : ''}" data-a="shuffle">${icon('shuffle')}</button>
      <button class="ibtn small skipb" data-a="skipB">${skipIcon(-1)}</button>
      <button class="ibtn" data-a="prev">${icon('prev')}</button>
      <button class="bigplay" data-a="toggle">${icon(st.playing ? 'pause' : 'play')}</button>
      <button class="ibtn" data-a="next">${icon('next')}</button>
      <button class="ibtn small skipb" data-a="skipF">${skipIcon(1)}</button>
      <button class="ibtn small ${st.repeat !== 'off' ? 'on' : ''}" data-a="repeat" style="position:relative">${icon('repeat')}${st.repeat === 'one' ? '<span class="badge1">1</span>' : ''}</button>
    </div>
    <div class="bottom">
      <button class="ibtn ${lyricsMode ? 'on' : ''}" data-a="lyricsMode">${icon('lyrics')}</button>
      <button class="ibtn ${S.set.eqOn ? 'on' : ''}" data-a="eq">${icon('eq')}</button>
      <button class="ibtn" data-a="queue">${icon('queue')}</button>
      <button class="ibtn" data-a="shareCur">${icon('share')}</button>
    </div></div>`;
  const seek = $('#seek');
  seek.oninput = () => { seek.dragging = true; seek.style.setProperty('--p', (seek.value / (seek.max || 1) * 100) + '%'); $('#tcur').textContent = fmtTime(seek.value); };
  seek.onchange = () => { seek.dragging = false; P.seek(+seek.value); };
  const lyrBox = $('.lyrics');
  if (lyrBox) {
    lyrBox.addEventListener('touchstart', () => lyrTouch = Date.now(), { passive: true });
    lyrBox.addEventListener('wheel', () => lyrTouch = Date.now(), { passive: true });
    lyrBox.addEventListener('click', e => { const p = e.target.closest('p[data-t]'); if (p) { P.seek(+p.dataset.t); lyrTouch = 0; } });
  }
  lyrIdx = -1;
  // swipe down to close
  const full = $('.full');
  let y0 = null;
  full.addEventListener('touchstart', e => { if (e.target.closest('input,.lyrics')) return; y0 = e.touches[0].clientY; }, { passive: true });
  full.addEventListener('touchmove', e => { if (y0 == null) return; const dy = e.touches[0].clientY - y0 - 14; if (dy > 0) { full.style.animation = 'none'; full.style.transition = 'none'; full.style.transform = `translateY(${dy}px)`; } }, { passive: true });
  full.addEventListener('touchend', e => { if (y0 == null) return; const dy = e.changedTouches[0].clientY - y0; y0 = null; if (dy > 144) closeFull(); else { full.style.transition = 'transform .32s cubic-bezier(.2,.9,.3,1)'; full.style.transform = ''; } });
  updateTime();
  if (swap) setTimeout(() => $('.full')?.classList.remove('swap', 'next', 'prev'), 500);
}
function lyricsHTML(t) {
  lyr = parseLRC(t.lyrics);
  if (lyr) return `<div class="lyrics">${lyr.map((l, i) => `<p data-t="${l.t}" data-i="${i}">${esc(l.text) || '♪'}</p>`).join('')}</div>`;
  if (t.lyrics) return `<div class="lyrics plain">${t.lyrics.split(/\n{2,}/).map(par => `<p>${esc(par)}</p>`).join('')}</div>`;
  return `<div class="lyrics" style="padding-bottom:20px"><div class="empty" style="padding:20px 0">${icon('lyrics')}<h3>${T('noLyrics')}</h3></div>
    <div class="lact">
      <button class="btn primary" data-a="findLyrics">${icon('search')} ${T('findLyrics')}</button>
      <button class="btn" data-a="aiLyrics">${icon('ai')} ${T('aiLyrics')}</button>
      <button class="btn" data-a="editCur">${icon('edit')} ${T('typeLyrics')}</button>
      <div class="muted" style="font-size:12.5px;text-align:center">${T('aiHint')}</div>
    </div></div>`;
}
function updateTime() {
  const d = P.duration() || 0, c = Math.min(P.position() || 0, d || Infinity);
  const bar = $('#minibar'); if (bar) bar.style.width = (d ? c / d * 100 : 0) + '%';
  if (!S.full) return;
  const seek = $('#seek');
  if (seek && !seek.dragging) {
    if (d && +seek.max !== d) seek.max = d;
    seek.value = c; seek.style.setProperty('--p', (d ? c / d * 100 : 0) + '%');
    $('#tcur').textContent = fmtTime(c); $('#tleft').textContent = '-' + fmtTime(d - c);
  }
  if (lyr && S.fullMode === 'lyrics') {
    let i = -1;
    for (let k = 0; k < lyr.length; k++) { if (lyr[k].t <= c + 0.25) i = k; else break; }
    if (i !== lyrIdx) {
      lyrIdx = i;
      $$('.lyrics p[data-i]').forEach(p => { const k = +p.dataset.i; p.classList.toggle('cur', k === i); p.classList.toggle('done', k < i); });
      const cur = $(`.lyrics p[data-i="${i}"]`);
      if (cur && Date.now() - lyrTouch > 3500) cur.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }
}
function openFull() { S.full = true; renderFull(); const f = $('.full'); if (f) { f.classList.add('opening'); setTimeout(() => f.classList.remove('opening'), 350); } }
function closeFull() { S.full = false; $('#full').innerHTML = ''; lyr = null; }

// ---------------- sheets: track menu etc ----------------
function trackHead(t) {
  return `<div class="head">${coverHTML(t)}<div class="tinfo"><div class="tt">${esc(t.title)}</div><div class="ts">${esc(artistOf(t))} · ${fmtTime(t.duration)} · ${T('playsN', t.playCount || 0)}</div></div></div>`;
}
async function trackMenu(id, ctxPl) {
  const t = tr(id); if (!t) return;
  const items = [
    { icon: 'playnext', label: T('playNext'), action: () => { P.playNext([id]); toast(T('willPlayNext')); } },
    { icon: 'queue', label: T('addToQueue'), action: () => { P.addToQueue([id]); toast(T('queued')); } },
    { icon: 'list', label: T('addToPlaylist'), action: () => addToPlaylistSheet([id]) },
    { icon: t.favorite ? 'heartf' : 'heart', label: t.favorite ? T('unfavorite') : T('favorite'), action: async () => { await toggleFav([id]); render(); } },
    { icon: 'lyrics', label: T('lyricsT'), action: () => lyricsSheet(id) },
    ...(S.set.auddToken ? [{ icon: 'shazam', label: T('recTrack'), action: () => recTrack(id) }] : []),
    { icon: 'edit', label: T('edit'), action: () => editSheet(id) },
    { icon: 'share', label: T('share'), action: () => shareTracks([id]) },
    { icon: 'info', label: T('info'), action: () => infoSheet(id) },
    ctxPl ? { icon: 'close', label: T('removeFromPl'), danger: true, action: async () => { const p = S.playlists.find(x => x.id === ctxPl); p.trackIds = p.trackIds.filter(x => x !== id); await savePl(p); render(); } } : null,
    { icon: 'trash', label: T('delete'), danger: true, action: async () => { if (await confirmSheet(T('deleteConfirm', 1))) { await deleteTracks([id]); toast(T('deleted')); render(); } } },
  ];
  actionSheet(items, trackHead(t));
}
function infoSheet(id) {
  const t = tr(id); const lang = getLang();
  const d = ts => ts ? new Date(ts).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' }) : T('never');
  const rows = [[T('title'), t.title], [T('artist'), artistOf(t)], [T('album'), t.album || T('unknownAlbum')], [T('s_fileName'), t.fileName], [T('format'), t.format], [T('size'), fmtSize(t.size)], [T('s_duration'), fmtTime(t.duration)], [T('playsC'), t.playCount || 0], [T('added'), d(t.addedAt)], [T('lastPlayed'), d(t.lastPlayed)], [T('source'), T('src_' + t.source)]];
  openSheet(trackHead(t) + `<div class="group">${rows.map(([k, v]) => `<div class="cell"><span class="lbl muted">${esc(k)}</span><span style="text-align:right;max-width:60%;word-break:break-word">${esc(v)}</span></div>`).join('')}</div>`);
}
function addToPlaylistSheet(ids) {
  const html = `<h3>${T('addToPlaylist')}</h3>
    <button class="act" data-new="1">${icon('plus')}<span>${T('newPlaylist')}</span></button>
    ${S.playlists.map(p => `<button class="act" data-id="${p.id}">${icon('list')}<span>${esc(p.name)} <span class="muted">· ${p.trackIds.length}</span></span></button>`).join('')}`;
  openSheet(html, (sh, close) => {
    sh.addEventListener('click', async e => {
      const b = e.target.closest('.act'); if (!b) return;
      let p;
      if (b.dataset.new) {
        close();
        const name = await promptSheet(T('playlistName'), T('myPlaylist'), T('create'));
        if (!name) return;
        p = { id: uid(), name, trackIds: [], createdAt: Date.now(), cover: null };
        S.playlists.push(p);
      } else { p = S.playlists.find(x => x.id === b.dataset.id); close(); }
      for (const id of ids) if (!p.trackIds.includes(id)) p.trackIds.push(id);
      await savePl(p); tap(); toast(T('addedToPl', p.name));
      exitSelect(); render();
    });
  });
}
function editSheet(id) {
  const t = tr(id);
  let newCover = undefined;
  const html = `<h3>${T('editTrack')}</h3>
    <div style="display:flex;gap:14px;align-items:center;margin-bottom:14px">
      <div id="ecov" style="width:92px">${coverHTML(t)}</div>
      <div style="display:flex;flex-direction:column;gap:8px;flex:1">
        <button class="btn" id="ecc">${icon('image')} ${T('changeCover')}</button>
        <button class="btn danger" id="ecr">${T('removeCover')}</button></div></div>
    <label class="field"><span>${T('title')}</span><input id="et" value="${esc(t.title)}"></label>
    <label class="field"><span>${T('artist')}</span><input id="ea" value="${esc(t.artist)}" placeholder="${T('unknownArtist')}"></label>
    <label class="field"><span>${T('album')}</span><input id="eal" value="${esc(t.album)}"></label>
    <label class="field"><span>${T('lyricsT')} (LRC [mm:ss.xx] ${getLang() === 'ru' ? 'или обычный текст' : 'or plain text'})</span><textarea id="ely">${esc(t.lyrics)}</textarea></label>
    <button class="btn primary block" id="esave">${T('save')}</button>`;
  openSheet(html, (sh, close) => {
    const cov = $('#ecov', sh);
    cov.querySelector('.cov').style.cssText += ';width:92px;height:92px;border-radius:14px';
    $('#ecc', sh).onclick = async () => {
      const [f] = await pickFiles({ accept: 'image/*', multiple: false });
      if (!f) return;
      const { squareImage } = await import('./meta.js');
      newCover = await squareImage(f);
      cov.innerHTML = `<div class="cov" style="width:92px;height:92px;border-radius:14px"><img src="${URL.createObjectURL(newCover)}"></div>`;
    };
    $('#ecr', sh).onclick = () => { newCover = null; cov.innerHTML = `<div class="cov" style="width:92px;height:92px;border-radius:14px;background:${gradFor(t.id)}">${icon('music')}</div>`; };
    $('#esave', sh).onclick = async () => {
      t.title = $('#et', sh).value.trim() || t.title;
      t.artist = $('#ea', sh).value.trim();
      t.album = $('#eal', sh).value.trim();
      t.lyrics = $('#ely', sh).value;
      if (newCover !== undefined) t.cover = newCover;
      await saveTrack(t); tap(); close();
      if (P.state.current === id) P.updateSession();
      render();
    };
  });
}

function sortSheet() {
  const items = SORT_KEYS.map(k => ({ icon: k === S.set.sortKey ? 'check' : 'sort', on: k === S.set.sortKey, label: T('s_' + k), action: () => {
    if (S.set.sortKey === k) S.set.sortDir = S.set.sortDir === 'asc' ? 'desc' : 'asc';
    else { S.set.sortKey = k; S.set.sortDir = TEXT_KEYS.includes(k) ? 'asc' : 'desc'; }
    saveSet(); render();
  } }));
  items.push(
    { icon: 'arrowud', label: '↑ ' + T('asc'), on: S.set.sortDir === 'asc', action: () => { S.set.sortDir = 'asc'; saveSet(); render(); } },
    { icon: 'arrowud', label: '↓ ' + T('desc'), on: S.set.sortDir === 'desc', action: () => { S.set.sortDir = 'desc'; saveSet(); render(); } },
  );
  actionSheet(items, `<h3>${T('sort')}</h3>`);
}

function eqSheet() {
  const s = S.set;
  const pct = v => ((v + 12) / 24 * 100) + '%';
  const html = `<h3>${T('eq')}</h3>
    <div class="card" style="font-size:13.5px">${T('eqNoFx')}</div>
    <label class="cell" style="padding:8px 0"><span class="lbl">${T('eqOn')}</span><span class="switch"><input type="checkbox" switch id="eqon" ${s.eqOn ? 'checked' : ''}><span></span></span></label>
    <div class="sec" style="margin-top:8px">${T('presets')}</div>
    <div class="toolbar" id="eqpr">${Object.keys(P.PRESETS).map(k => `<button class="chip ${s.eqPreset === k ? 'on' : ''}" data-p="${k}">${T('pr_' + k)}</button>`).join('')}</div>
    <div id="eqb">${P.BANDS.map((f, i) => `<div class="eqrow"><label>${f >= 1000 ? f / 1000 + 'k' : f}</label><input type="range" min="-12" max="12" step="0.5" value="${s.eq[i]}" data-b="${i}" style="--p:${pct(s.eq[i])}"><output>${s.eq[i] > 0 ? '+' : ''}${s.eq[i]}</output></div>`).join('')}</div>`;
  openSheet(html, sh => {
    const apply = () => { saveSet(); P.configure({ eqOn: s.eqOn, eq: s.eq }); };
    const needFx = () => {};
    $('#eqon', sh).onchange = e => { s.eqOn = e.target.checked; if (s.eqOn) needFx(); tap(); apply(); if (S.full) renderFull(); };
    $('#eqpr', sh).onclick = e => {
      const b = e.target.closest('[data-p]'); if (!b) return;
      s.eqPreset = b.dataset.p; s.eq = P.PRESETS[b.dataset.p].slice(); s.eqOn = true; needFx(); tap();
      $('#eqon', sh).checked = true;
      $$('#eqpr .chip', sh).forEach(c => c.classList.toggle('on', c === b));
      $$('#eqb input', sh).forEach((r, i) => { r.value = s.eq[i]; r.style.setProperty('--p', pct(s.eq[i])); r.nextElementSibling.textContent = (s.eq[i] > 0 ? '+' : '') + s.eq[i]; });
      apply();
    };
    $('#eqb', sh).oninput = e => {
      const r = e.target; if (!r.dataset.b) return;
      const v = +r.value; s.eq[+r.dataset.b] = v; s.eqPreset = 'custom'; s.eqOn = true; needFx(); $('#eqon', sh).checked = true;
      $$('#eqpr .chip', sh).forEach(c => c.classList.remove('on'));
      r.style.setProperty('--p', pct(v)); r.nextElementSibling.textContent = (v > 0 ? '+' : '') + v;
      apply();
    };
  });
}

function queueSheet() {
  const draw = () => {
    const st = P.state;
    return `<h3>${T('queue')} · ${st.queue.length}</h3>${st.queue.map((id, i) => {
      const t = tr(id); if (!t) return '';
      return `<div class="trow ${i === st.index ? 'on' : ''}" data-qi="${i}" style="${i < st.index ? 'opacity:.5' : ''}">${coverHTML(t)}<div class="tinfo"><div class="tt">${esc(t.title)}</div><div class="ts">${esc(artistOf(t))} · ${fmtTime(t.duration)}</div></div>${i !== st.index ? `<button class="tmore" data-rm="${i}">${icon('close')}</button>` : ''}</div>`;
    }).join('')}`;
  };
  openSheet(draw(), (sh) => {
    sh.innerHTML = '<div class="grab"></div>' + draw();
    setTimeout(() => sh.querySelector('.trow.on')?.scrollIntoView({ block: 'center' }), 50);
    sh.addEventListener('click', e => {
      const rm = e.target.closest('[data-rm]');
      if (rm) { P.removeFromQueue(+rm.dataset.rm); sh.innerHTML = '<div class="grab"></div>' + draw(); return; }
      const r = e.target.closest('[data-qi]');
      if (r) { tap(); P.jump(+r.dataset.qi); setTimeout(() => { sh.innerHTML = '<div class="grab"></div>' + draw(); }, 100); }
    });
  });
}

// ----- lyrics search / AI -----
function lyricsSheet(id) {
  const t = tr(id);
  const parsed = parseLRC(t.lyrics);
  const items = [
    { icon: 'search', label: T('findLyrics'), action: () => findLyricsSheet(id) },
    { icon: 'ai', label: T('aiLyrics'), action: () => aiLyrics(id) },
    { icon: 'edit', label: T('typeLyrics'), action: () => editSheet(id) },
  ];
  if (t.lyrics) items.unshift({ icon: 'lyrics', label: `${T('lyrics')} (${parsed ? T('synced') : T('plain')})`, action: () => { if (P.state.current !== id) { const ids = S.lists.lib || [id]; P.setQueue(ids.includes(id) ? ids : [id], Math.max(0, ids.indexOf(id))); } S.fullMode = 'lyrics'; openFull(); } });
  if (t.lyrics) items.push({ icon: 'trash', danger: true, label: T('deleteLyrics'), action: async () => { t.lyrics = ''; await saveTrack(t); if (S.full) renderFull(); } });
  actionSheet(items, trackHead(t));
}
function findLyricsSheet(id) {
  const t = tr(id);
  const html = `<h3>${T('findLyrics')}</h3>
    <div style="display:flex;gap:8px;margin-bottom:8px"><input class="tinput" id="lq" value="${esc([t.artist, t.title].filter(Boolean).join(' — '))}"><button class="btn" id="lgo">${icon('search')}</button></div>
    <label class="cell" style="padding:6px 0"><span class="lbl" style="font-size:14px">${T('applyMeta')}</span><span class="switch"><input type="checkbox" switch id="lmeta" ${t.artist ? '' : 'checked'}><span></span></span></label>
    <div id="lres"><div class="empty" style="padding:30px">${T('searching')}</div></div>`;
  openSheet(html, (sh, close) => {
    let results = [];
    const run = async () => {
      if (!online()) { $('#lres', sh).innerHTML = `<div class="empty" style="padding:30px">${T('offline')}</div>`; return; }
      $('#lres', sh).innerHTML = `<div class="empty" style="padding:30px">${T('searching')}</div>`;
      const q = $('#lq', sh).value;
      const [a, b] = q.includes(' — ') ? q.split(' — ') : ['', q];
      try { results = await searchLyrics({ title: b.trim(), artist: a.trim() }); } catch { results = []; }
      $('#lres', sh).innerHTML = results.length ? results.map((r, i) => `<div class="res">
        <div class="tt">${esc(r.trackName)}</div><div class="ts">${esc(r.artistName)}${r.albumName ? ' · ' + esc(r.albumName) : ''} · ${fmtTime(r.duration)} ${r.syncedLyrics ? `<span class="pill">${T('synced')}</span>` : ''}</div>
        <div class="muted" style="font-size:13px;margin:6px 0;max-height:3.9em;overflow:hidden">${esc((r.plainLyrics || '').slice(0, 200))}</div>
        <button class="btn primary" data-use="${i}" style="height:36px">${T('useThis')}</button></div>`).join('') : `<div class="empty" style="padding:30px">${T('notFound')}</div>`;
    };
    $('#lgo', sh).onclick = run;
    $('#lq', sh).onkeydown = e => e.key === 'Enter' && run();
    sh.addEventListener('click', async e => {
      const b = e.target.closest('[data-use]'); if (!b) return;
      const r = results[+b.dataset.use];
      t.lyrics = r.syncedLyrics || r.plainLyrics;
      if ($('#lmeta', sh).checked) { t.title = r.trackName; t.artist = r.artistName; if (r.albumName && !t.album) t.album = r.albumName; }
      await saveTrack(t); tap(); close(); toast(T('lyricsFound') + ' ✓');
      if (P.state.current === id) P.updateSession();
      render();
    });
    run();
  });
}
let aiBusy = false;
async function aiLyrics(id) {
  if (aiBusy) return;
  const t = tr(id);
  aiBusy = true;
  const tst = toast(T('aiLoading'), { progress: 0 });
  try {
    const blob = await db.blob(id);
    const res = await transcribe(blob, {
      model: S.set.whisper, language: S.set.aiLang,
      onStatus: (s, p) => tst.update(s === 'model' ? T('aiLoading') : s === 'decode' ? T('aiDecoding') : s === 'detect' ? T('aiDetect') : T('aiRunning') + (p ? ` · ${p.toUpperCase()}` : ''), s === 'model' ? p : s === 'decode' ? 1 : null),
    });
    if (!res.text) throw new Error('empty');
    t.lyrics = res.lrc || res.text;
    await saveTrack(t);
    tst.close(T('aiDone') + ' ✓');
    if (S.full) renderFull();
    // maybe we can recognise the song by its words
    if (online()) {
      const hits = await searchByWords(res.text);
      if (hits.length) {
        const items = hits.map(h => ({ icon: 'music', label: `${h.artistName} — ${h.trackName}`, action: async () => {
          t.title = h.trackName; t.artist = h.artistName; if (h.albumName) t.album = h.albumName;
          t.lyrics = h.syncedLyrics || h.plainLyrics || t.lyrics;
          await saveTrack(t); P.updateSession(); render();
        } }));
        items.push({ icon: 'close', label: T('cancel') });
        actionSheet(items, `<h3>${T('aiMatched')}</h3>`);
      }
    }
  } catch (e) {
    console.warn(e);
    tst.close(T('aiFail') + (online() ? '' : ' · ' + T('offline')), 3500);
  } finally { aiBusy = false; }
}

// ----- share -----
const safeName = s => (s || 'track').replace(/[\\/:*?"<>|]/g, '').slice(0, 120);
async function shareTracks(ids) {
  const files = [];
  for (const id of ids) {
    const t = tr(id), b = await db.blob(id); if (!b) continue;
    const e = ext(t.fileName) || (t.format || 'mp3').toLowerCase();
    files.push(new File([b], `${safeName(t.artist ? t.artist + ' - ' + t.title : t.title)}.${e}`, { type: b.type || 'audio/mpeg' }));
  }
  await shareFiles(files, ids.length === 1 ? tr(ids[0]).title : 'Vibra');
}
async function shareFiles(files, title) {
  try {
    if (navigator.canShare?.({ files })) { await navigator.share({ files, title }); return; }
  } catch (e) { if (e.name === 'AbortError') return; console.warn(e); }
  for (const f of files) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }
}
async function sharePlaylist(p) {
  const ts = p.trackIds.map(tr).filter(Boolean);
  actionSheet([
    { icon: 'file', label: T('sharePlFile'), action: async () => {
      const tst = toast('…', { progress: 0.5 });
      const f = await packBundle(p.name, ts, db.blob); tst.close();
      await shareFiles([f], p.name);
    } },
    { icon: 'list', label: T('sharePlText'), action: async () => {
      const text = `${p.name}\n\n` + ts.map((t, i) => `${i + 1}. ${t.artist ? t.artist + ' — ' : ''}${t.title} (${fmtTime(t.duration)})`).join('\n');
      try { await navigator.share({ title: p.name, text }); } catch { try { await navigator.clipboard.writeText(text); toast('✓ Copied'); } catch {} }
    } },
  ], `<h3>${T('sharePl')}</h3>`);
}

// ----- track picker -----
function pickTracksSheet(title, preselected = []) {
  return new Promise(res => {
    const chosen = new Set(preselected);
    const all = sortTracks([...S.tracks.values()], 'title', 'asc');
    const draw = q => filterTracks(all, q).map(t => `<div class="trow ${chosen.has(t.id) ? 'sel' : ''}" data-pid="${t.id}"><div class="check">${chosen.has(t.id) ? icon('check') : ''}</div>${coverHTML(t)}<div class="tinfo"><div class="tt">${esc(t.title)}</div><div class="ts">${esc(artistOf(t))}</div></div></div>`).join('');
    openSheet(`<h3>${esc(title)}</h3><label class="search">${icon('search')}<input id="pq" type="search" placeholder="${T('search')}"></label>
      <div id="plist" style="max-height:52vh;overflow-y:auto">${draw('')}</div><div style="height:10px"></div>
      <button class="btn primary block" id="pdone">${T('done')} (<span id="pn">${chosen.size}</span>)</button>`, (sh, close) => {
      $('#pq', sh).oninput = e => { $('#plist', sh).innerHTML = draw(e.target.value); };
      $('#plist', sh).onclick = e => {
        const r = e.target.closest('[data-pid]'); if (!r) return;
        const id = r.dataset.pid; chosen.has(id) ? chosen.delete(id) : chosen.add(id); tap();
        r.classList.toggle('sel'); r.querySelector('.check').innerHTML = chosen.has(id) ? icon('check') : '';
        $('#pn', sh).textContent = chosen.size;
      };
      let ok = false;
      $('#pdone', sh).onclick = () => { ok = true; close(); res([...chosen]); };
      sh.addEventListener('closed', () => { if (!ok) res(null); });
    });
  });
}

// ----- transfer -----
function appUrl() { return location.origin + location.pathname.replace(/index\.html$/, ''); }
function receiveSheet() {
  const code = X.newCode();
  let stop = () => {}, got = 0;
  const html = `<h3>${T('rcvTitle')}</h3>
    <div class="muted" style="text-align:center;font-size:14px">${T('rcvHow')}</div>
    <div class="mono-txt" style="text-align:center;margin:8px 0;color:var(--accent)">${esc(appUrl())}#send</div>
    <div class="code">${code}</div>
    <div id="rst" style="text-align:center;margin:8px 0 4px">${online() ? T('rcvWaiting') : T('offline')}</div>
    <div class="meter" style="margin:10px 0"><i id="rbar" style="width:0"></i></div>
    <div class="muted" style="font-size:12px;text-align:center;margin-bottom:12px">${T('transferNote')}</div>
    <button class="btn block" id="rclose">${T('close')}</button>`;
  openSheet(html, async (sh, close) => {
    $('#rclose', sh).onclick = close;
    sh.addEventListener('closed', () => { stop(); render(); });
    const st = m => { const e = $('#rst', sh); if (e) e.textContent = m; };
    try {
      stop = await X.receive(code, {
        onStatus: (k, d) => {
          if (k === 'waiting') st(T('rcvWaiting'));
          else if (k === 'connected') st(T('rcvConnected'));
          else if (k === 'progress') { st(`${d.name || ''}`); const b = $('#rbar', sh); if (b) b.style.width = (d.got / (d.size || 1) * 100) + '%'; }
          else if (k === 'done') { st(T('rcvGot', got) + ' ✓'); tap('heavy'); }
          else if (k === 'error') st(T('connFail') + ' ' + (d?.type || ''));
        },
        onFile: async ({ meta, blob, cover }) => {
          let item;
          if (meta.raw) item = await makeTrack(new File([blob], meta.fileName, { type: blob.type }), { source: 'wifi' });
          else {
            const { size, type, raw, ...m } = meta;
            item = { track: { ...m, id: uid(), cover, size: blob.size, type: blob.type, addedAt: Date.now(), playCount: 0, lastPlayed: 0, favorite: false, source: 'wifi' }, blob };
          }
          await db.addTrack(item.track, item.blob); S.tracks.set(item.track.id, item.track);
          got++; st(T('rcvGot', got)); tap();
        },
      });
    } catch (e) { st(T('connFail')); }
  });
}
async function sendFromLibrary(ids) {
  if (!ids) ids = await pickTracksSheet(T('sendPick'));
  if (!ids?.length) return;
  const code = await promptSheet(T('enterCode'), '', T('connect'));
  if (!code) return;
  const items = [];
  for (const id of ids) {
    const t = tr(id), blob = await db.blob(id);
    const { cover, id: _, playCount, lastPlayed, addedAt, ...meta } = t;
    items.push({ meta, blob, cover });
  }
  const tst = toast(T('sending'), { progress: 0 });
  try {
    await X.send(code.replace(/\D/g, ''), items, (k, d) => { if (k === 'progress') tst.update(`${T('sending')} ${d.index + 1}/${d.count}`, d.sent / d.total); });
    tst.close(T('sent') + ' ✓'); tap('heavy');
  } catch (e) { console.warn(e); tst.close(T('connFail'), 3000); }
}

// Desktop / other-device sender page: open the app URL with #send
function renderSendPage() {
  document.body.innerHTML = `<div class="sendpage">
    <div class="logo" style="margin-bottom:18px"><img src="icons/icon.svg" alt="" style="width:48px;height:48px;border-radius:12px"><h1 style="margin:0">Vibra</h1></div>
    <h2>${T('sendTitle')}</h2>
    <label class="field"><span>${T('enterCode')}</span><input id="scode" inputmode="numeric" maxlength="6" placeholder="123456" style="font-size:28px;letter-spacing:6px;text-align:center" value="${esc((location.hash.split('=')[1] || '').replace(/\D/g, ''))}"></label>
    <div class="drop" id="drop">${icon('music')}<div>${T('dropHere')}</div><div class="muted" style="font-size:13px">MP3 · FLAC · WAV · AAC · M4A · MP4</div></div>
    <div id="sfiles" class="muted"></div><div style="height:12px"></div>
    <button class="btn primary block" id="sgo" disabled>${icon('send')} ${T('sendTo')}</button>
    <div class="meter" style="margin:14px 0"><i id="sbar" style="width:0"></i></div>
    <div id="sst" style="text-align:center"></div>
    <p class="muted" style="font-size:13px;margin-top:20px">${T('transferNote')}</p>
    <p><a href="./" style="color:var(--accent)">← Vibra</a></p></div><div id="toast"></div>`;
  let files = [];
  const drop = $('#drop');
  const setFiles = fs => {
    files = files.concat([...fs].filter(f => kindOf(f) && kindOf(f) !== 'bundle'));
    $('#sfiles').innerHTML = files.map(f => `• ${esc(f.name)} <span class="pill">${fmtSize(f.size)}</span>`).join('<br>');
    $('#sgo').disabled = !files.length;
  };
  drop.onclick = async () => setFiles(await pickFiles({ accept: 'audio/*,video/*,.mp3,.flac,.wav,.aac,.m4a,.ogg,.opus' }));
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); setFiles(e.dataTransfer.files); };
  $('#sgo').onclick = async () => {
    const code = $('#scode').value.replace(/\D/g, '');
    if (code.length !== 6) return $('#scode').focus();
    $('#sgo').disabled = true; $('#sst').textContent = T('sending'); sendBusy = true;
    try {
      await X.send(code, files.map(f => ({ meta: { raw: true, fileName: f.name, title: f.name }, blob: f })), (k, d) => {
        if (k === 'progress') { $('#sbar').style.width = (d.sent / d.total * 100) + '%'; $('#sst').textContent = `${T('sending')} ${d.index + 1}/${d.count}`; }
      });
      $('#sst').textContent = T('sent') + ' ✓'; files = []; $('#sfiles').innerHTML = '';
    } catch (e) { console.warn(e); $('#sst').textContent = T('connFail'); $('#sgo').disabled = false; }
    sendBusy = false;
  };
}

// ---------------- select mode ----------------
function enterSelect(id) { S.sel = new Set(id ? [id] : []); tap('medium'); render(); }
function exitSelect() { if (!S.sel) return; S.sel = null; render(); }
function currentListKey() { const top = S.stack[S.stack.length - 1]; return top?.type === 'playlist' ? 'pl:' + top.id : top?.type === 'smartlist' ? 'smart:' + top.id : 'lib'; }

// ---------------- actions ----------------
const A = {
  tab: d => { tap(); S.tab = d.tab; S.stack = []; S.sel = null; render(); $('#view').scrollTop = 0; },
  back: () => { tap(); S.stack.pop(); S.sel = null; render(); },
  open: d => { tap(); S.stack.push({ type: d.type, id: d.id }); render(); },
  toggle: () => { P.toggle(); syncPlayIcons(); tap(); },
  next: () => { P.next(); tap(); },
  skipB: () => { P.skip(-1); tap(); },
  skipF: () => { P.skip(1); tap(); },
  prev: () => { P.prev(); tap(); },
  shuffle: () => { tap(); P.toggleShuffle(); S.set.shuffle = P.state.shuffle; saveSet(); },
  repeat: () => { tap(); P.cycleRepeat(); S.set.repeat = P.state.repeat; saveSet(); toast(T('rp_' + P.state.repeat), { ms: 1200 }); },
  openFull: () => { tap(); openFull(); },
  closeFull: () => closeFull(),
  favCur: async () => { await toggleFav([P.state.current]); renderFull(); refreshRowsLight(); },
  shareCur: () => shareTracks([P.state.current]),
  editCur: () => editSheet(P.state.current),
  lyricsMode: () => { tap(); S.fullMode = S.fullMode === 'lyrics' ? 'cover' : 'lyrics'; renderFull(); },
  findLyrics: () => findLyricsSheet(P.state.current),
  aiLyrics: () => aiLyrics(P.state.current),
  eq: () => eqSheet(),
  queue: () => queueSheet(),
  tmenu: d => { tap(); trackMenu(d.id, d.ctx); },
  sort: () => sortSheet(),
  select: () => enterSelect(),
  selDone: () => exitSelect(),
  selAll: () => { const ids = S.lists[currentListKey()] || []; S.sel = S.sel.size === ids.length ? new Set() : new Set(ids); render(); },
  selPl: () => addToPlaylistSheet([...S.sel]),
  selQueue: () => { P.addToQueue([...S.sel]); toast(T('queued')); exitSelect(); },
  selFav: async () => { const v = await toggleFav([...S.sel]); toast(v ? T('addedFav') : '✓'); exitSelect(); },
  selShare: () => shareTracks([...S.sel]),
  selDel: async () => {
    const top = S.stack[S.stack.length - 1];
    if (top?.type === 'playlist') {
      const p = S.playlists.find(x => x.id === top.id); p.trackIds = p.trackIds.filter(x => !S.sel.has(x)); await savePl(p); exitSelect(); return;
    }
    if (await confirmSheet(T('deleteConfirm', S.sel.size))) { await deleteTracks([...S.sel]); toast(T('deleted')); exitSelect(); }
  },
  playList: d => { const ids = S.lists[d.list] || []; if (ids.length) { tap(); P.setQueue(ids, 0, { shuffle: false }); S.set.shuffle = false; saveSet(); } },
  shuffleList: d => { const ids = S.lists[d.list] || []; if (ids.length) { tap(); P.setQueue(ids, Math.floor(Math.random() * ids.length), { shuffle: true }); S.set.shuffle = true; saveSet(); } },
  newPl: async () => {
    const name = await promptSheet(T('playlistName'), T('myPlaylist'), T('create'));
    if (!name) return;
    const p = { id: uid(), name, trackIds: [], createdAt: Date.now(), cover: null };
    S.playlists.push(p); await savePl(p);
    S.stack.push({ type: 'playlist', id: p.id }); render();
  },
  plAdd: async d => {
    const p = S.playlists.find(x => x.id === d.id);
    const ids = await pickTracksSheet(T('addTracks'), p.trackIds);
    if (!ids) return;
    p.trackIds = p.trackIds.filter(x => ids.includes(x)).concat(ids.filter(x => !p.trackIds.includes(x)));
    await savePl(p); render();
  },
  plMenu: d => {
    const p = S.playlists.find(x => x.id === d.id);
    actionSheet([
      { icon: 'plus', label: T('addTracks'), action: () => A.plAdd(d) },
      { icon: 'select', label: T('select'), action: () => enterSelect() },
      { icon: 'edit', label: T('rename'), action: async () => { const n = await promptSheet(T('rename'), p.name); if (n) { p.name = n; await savePl(p); render(); } } },
      { icon: 'image', label: T('changeCover'), action: async () => { const [f] = await pickFiles({ accept: 'image/*', multiple: false }); if (!f) return; const { squareImage } = await import('./meta.js'); p.cover = await squareImage(f); await savePl(p); render(); } },
      p.cover ? { icon: 'close', label: T('removeCover'), action: async () => { p.cover = null; await savePl(p); render(); } } : null,
      { icon: 'queue', label: T('addToQueue'), action: () => { P.addToQueue(p.trackIds.filter(tr)); toast(T('queued')); } },
      { icon: 'share', label: T('sharePl'), action: () => sharePlaylist(p) },
      { icon: 'send', label: T('sendTo'), action: () => sendFromLibrary(p.trackIds.filter(tr)) },
      { icon: 'trash', label: T('deletePl'), danger: true, action: async () => { if (await confirmSheet(T('deletePlConfirm'))) { S.playlists = S.playlists.filter(x => x !== p); await db.del('playlists', p.id); S.stack.pop(); render(); } } },
    ], `<h3>${esc(p.name)}</h3>`);
  },
  setSeg: d => setSetting(d.k, d.v),
  serverSheet: () => serverSheet(),
  bottomAuto: () => { S.set.bottomAdj = 0; saveSet(); fitScreen(); render(); },
  statsPeriod: d => { tap(); S.statsPeriod = d.p; render(); },
  resetStats: async () => { if (await confirmSheet(T('resetStatsConfirm'))) { await db.clear('plays'); for (const t of S.tracks.values()) { t.playCount = 0; t.lastPlayed = 0; await db.put('tracks', t); } statsCache = null; render(); } },
  // import
  recMic: () => recMic(),
  shzPaste: async () => {
    let v = '';
    try { v = (await navigator.clipboard.readText()).trim(); } catch {}
    if (!v) { const inp = $('#tkurl'); inp?.focus(); toast(T('shzEmpty'), { ms: 3500 }); return; }
    downloadSong(v);
  },
  recShow: d => { const h = JSON.parse(localStorage.getItem('vibra.heard') || '[]')[+d.i]; if (h) recResultSheet(h); },
  linkGo: async () => {
    const inp = $('#tkurl'); let v = inp.value.trim();
    if (!v) { try { v = (await navigator.clipboard.readText()).trim(); inp.value = v; } catch {} }
    importLink(v);
  },
  podSearch: () => podcastSearch($('#pdq')?.value.trim()),
  pasteTk: async () => { try { $('#tkurl').value = (await navigator.clipboard.readText()).trim(); } catch {} },
  tiktok: async () => {
    const inp = $('#tkurl'); let url = inp.value.trim();
    if (!url) { try { url = (await navigator.clipboard.readText()).trim(); inp.value = url; } catch {} }
    const m = url.match(/https?:\/\/\S+/); url = m ? m[0] : url;
    if (!isTikTok(url)) { toast(T('tiktokBad')); return; }
    if (!online()) { toast(T('offline')); return; }
    tap();
    const tst = toast(T('tiktokFetching'), { progress: 0.15 });
    try {
      const item = await fetchTikTok(url, s => tst.update(s === 'fetch' ? T('tiktokFetching') : T('tiktokDownloading'), s === 'fetch' ? 0.2 : 0.6));
      await addItems([item]);
      inp.value = '';
      tst.close(`✓ ${item.track.title}`); tap('heavy');
    } catch (e) { console.warn(e); tst.close(T('importFail') + ': ' + (e.message || ''), 3500); }
  },
  impFiles: async () => { const fs = await pickFiles({ accept: 'audio/*,.mp3,.flac,.wav,.aac,.m4a,.ogg,.opus,.aiff,.caf,.vibra' }); importFiles(fs); },
  impVideo: async () => { const fs = await pickFiles({ accept: 'video/*' }); importFiles(fs, 'video'); },
  impBundle: async () => { const [f] = await pickFiles({ multiple: false }); if (f) importBundle(f); },
  dlUrl: async () => {
    const url = $('#dlurl').value.trim(); if (!/^https?:\/\//.test(url)) return;
    if (isTikTok(url)) { $('#tkurl').value = url; return A.tiktok(); }
    const tst = toast(T('importing'), { progress: 0.4 });
    try { const item = await fetchUrl(url); await addItems([item]); tst.close(`✓ ${item.track.title}`); $('#dlurl').value = ''; }
    catch (e) { tst.close(T('importFail') + ' (CORS/' + (e.message || '') + ')', 3500); }
  },
  receive: () => receiveSheet(),
  sendLib: () => sendFromLibrary(),
  // settings
  diag: () => { tap(); diagSheet(); },
  persist: async () => { try { await navigator.storage.persist(); } catch {} fillStorage(); },
  exportAll: async () => {
    const ts = [...S.tracks.values()]; if (!ts.length) return;
    const tst = toast('…', { progress: 0.5 });
    const f = await packBundle('Vibra', ts, db.blob); tst.close();
    await shareFiles([f], 'Vibra');
  },
  clearLib: async () => {
    if (!await confirmSheet(T('clearLibConfirm'))) return;
    P.stop();
    for (const s of ['tracks', 'audio', 'playlists', 'plays']) await db.clear(s);
    S.tracks.clear(); S.playlists = []; P.state.queue = []; P.state.index = -1; statsCache = null;
    render();
  },
};

// ---------------- events ----------------
// iOS only allows audio to start from a direct tap: warm up the player on the first touch
['pointerdown', 'touchend', 'click'].forEach(ev => document.addEventListener(ev, () => P.unlock(), { capture: true, passive: true }));

document.addEventListener('click', e => {
  if (suppressClick) { suppressClick = false; e.preventDefault(); e.stopPropagation(); return; }
  if (e.target.closest('#sheets')) return;
  const a = e.target.closest('[data-a]');
  if (a && !a.disabled) { A[a.dataset.a]?.(a.dataset, e); return; }
  const row = e.target.closest('#view .trow');
  if (row) {
    const id = row.dataset.id;
    if (S.sel) { S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id); tap(); render(); return; }
    tap();
    if (row.dataset.solo) { P.setQueue([id], 0); return; }
    const key = row.closest('[data-list]')?.dataset.list;
    const ids = S.lists[key] || [id];
    if (P.state.current === id) { openFull(); return; }
    P.setQueue(ids, ids.indexOf(id) < 0 ? 0 : ids.indexOf(id));
  }
}, true);

// long-press to select
let lpTimer = null, lpStart = null, suppressClick = false;
document.addEventListener('pointerdown', e => {
  const row = e.target.closest('#view .trow');
  if (!row || S.sel || e.target.closest('[data-a]') || row.dataset.solo) return;
  lpStart = [e.clientX, e.clientY];
  lpTimer = setTimeout(() => { suppressClick = true; enterSelect(row.dataset.id); lpTimer = null; }, 480);
});
document.addEventListener('pointermove', e => { if (lpTimer && lpStart && Math.hypot(e.clientX - lpStart[0], e.clientY - lpStart[1]) > 10) { clearTimeout(lpTimer); lpTimer = null; } });
['pointerup', 'pointercancel'].forEach(ev => document.addEventListener(ev, () => { clearTimeout(lpTimer); lpTimer = null; setTimeout(() => { suppressClick = false; }, 350); }));
document.addEventListener('contextmenu', e => { if (e.target.closest('.trow')) e.preventDefault(); });

document.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  if (e.target.id === 'pdq') { e.preventDefault(); e.target.blur(); podcastSearch(e.target.value.trim()); }
  if (e.target.id === 'tkurl') { e.preventDefault(); e.target.blur(); importLink(e.target.value); }
});
document.addEventListener('input', e => {
  if (e.target.id === 'q') {
    S.q = e.target.value;
    const list = sortTracks(filterTracks([...S.tracks.values()], S.q), S.set.sortKey, S.set.sortDir);
    $('#libwrap').innerHTML = listHTML('lib', list);
  }
  const k = e.target.dataset?.set;
  if (k === 'bottomAdj') {
    S.set.bottomAdj = +e.target.value; e.target.style.setProperty('--p', (S.set.bottomAdj + 40) / 80 * 100 + '%');
    $('#badjval').textContent = (S.set.bottomAdj > 0 ? '+' : '') + S.set.bottomAdj + ' px'; saveSet(); fitScreen();
  }
});
document.addEventListener('change', e => {
  const k = e.target.dataset?.set; if (!k || k === 'bottomAdj') return;
  const v = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
  setSetting(k, v);
});

function setSetting(k, v) {
  S.set[k] = v; saveSet(); tap();
  if (k === 'lang') setLang(v);
  if (k === 'theme') applyTheme();
  if (k === 'haptics') setHaptics(v);
  if (k === 'skipSec') { S.set.skipSec = Math.max(1, Math.min(600, Math.round(+v) || 15)); saveSet(); P.configure({ skipSec: S.set.skipSec }); render(); }
  if (k === 'repeat') P.setRepeat(v);
  if (k === 'audioFx') {
    P.configure({ audioFx: v });
    if (!v && P.hasGraph()) toast(T('restartNeeded'), { ms: 3500 });
    if (v) toast(T('fxOnNote'), { ms: 4500 });
  }
  if (S.tab === 'settings') render();
}

// drag & drop files onto the app (desktop / iPad)
document.addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
document.addEventListener('drop', e => { if (!e.dataTransfer?.files?.length || location.hash.startsWith('#send')) return; e.preventDefault(); importFiles(e.dataTransfer.files); });

// player events
let lastCur = null;
P.subscribe(kind => {
  saveNow(kind !== 'time');
  if (kind === 'time') { updateTime(); return; }
  if (P.state.current !== lastCur) { const pi = P.state.queue.indexOf(lastCur); lastCur = P.state.current; if (S.full) renderFull(pi > P.state.index && !(P.state.index === 0 && pi === P.state.queue.length - 1) ? 'prev' : 'next'); }
  else if (S.full) {
    const f = $('.full');
    if (f) {
      f.classList.toggle('paused', !P.state.playing);
      const b = $('.bigplay'); if (b) setIcon(b, P.state.playing ? 'pause' : 'play');
      $('[data-a=shuffle]', f)?.classList.toggle('on', P.state.shuffle);
      const r = $('[data-a=repeat]', f); if (r) { r.classList.toggle('on', P.state.repeat !== 'off'); r.innerHTML = icon('repeat') + (P.state.repeat === 'one' ? '<span class="badge1">1</span>' : ''); }
    }
  }
  renderMini();
  refreshRowsLight();
});

// ---------------- boot ----------------
// iOS 26 home-screen apps: the visible area can end above the screen bottom (an unrendered
// strip where the home indicator is). Then the safe-area padding is counted twice and the
// tab bar floats up. Detect the cut and drop that padding; the user can fine-tune in Settings.
function fitScreen() {
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  let cut = 0;
  if (standalone) {
    const land = innerWidth > innerHeight;
    const sh = land ? Math.min(screen.width, screen.height) : Math.max(screen.width, screen.height);
    cut = sh - innerHeight;
    if (cut < 0 || cut > 90) cut = 0;
  }
  let probe = document.getElementById('safeprobe');
  if (!probe) { probe = document.createElement('div'); probe.id = 'safeprobe'; probe.style.cssText = 'position:fixed;left:-9px;width:1px;height:0;visibility:hidden;padding-bottom:env(safe-area-inset-bottom,0px)'; document.body.appendChild(probe); }
  const safe = parseFloat(getComputedStyle(probe).paddingBottom) || 0;
  // when iOS already cut off the bottom, remove the safe-area padding (it is outside the visible area)
  const auto = cut > 0 ? -Math.min(safe, cut) : 0;
  document.documentElement.style.setProperty('--badj', (auto + (S.set.bottomAdj || 0)) + 'px');
}
addEventListener('resize', fitScreen);
addEventListener('orientationchange', () => setTimeout(fitScreen, 300));

// remember queue + position so nothing is lost when iOS closes the app
let nowSaved = 0;
function saveNow(force) {
  if (!force && Date.now() - nowSaved < 3000) return;
  nowSaved = Date.now();
  const st = P.state;
  if (!st.queue.length) { localStorage.removeItem('vibra.now'); return; }
  localStorage.setItem('vibra.now', JSON.stringify({ queue: st.queue, index: st.index, t: P.position() || 0 }));
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveNow(true); });
addEventListener('pagehide', () => saveNow(true));

async function boot() {
  fitScreen();
  setLang(S.set.lang);
  applyTheme();
  setHaptics(S.set.haptics);
  initHaptics();
  if (location.hash.startsWith('#send')) { registerSW(() => !sendBusy); renderSendPage(); return; }
  await loadAll();
  P.init({
    getTrack: tr, onPlayed, coverUrl, onMeta: t => saveTrack(t),
    config: { skipSec: S.set.skipSec || 15, eqOn: S.set.eqOn, eq: S.set.eq },
    shuffle: S.set.shuffle, repeat: S.set.repeat,
  });
  render();
  if (S.set.resume) {
    try { const n = JSON.parse(localStorage.getItem('vibra.now') || 'null'); if (n?.queue?.length) await P.restore(n.queue, n.index, n.t); } catch {}
    // repair every downloaded file in the background (fast seeking on iPhone, true lengths)
    setTimeout(() => P.fixLater([...S.tracks.keys()]), 6000);
  }
  try { if (navigator.storage?.persist && !(await navigator.storage.persisted())) navigator.storage.persist(); } catch {}
  registerSW(() => !P.state.playing, () => saveNow(true));
}
// a new version was installed → switch to it once (when it's safe: not playing / not sending)
let sendBusy = false;
function registerSW(canReload, beforeReload) {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloaded || !canReload()) return;
    reloaded = true; beforeReload?.(); location.reload();
  });
  navigator.serviceWorker.register('sw.js').then(r => r.update()).catch(() => {});
}
window.addEventListener('hashchange', () => { if (location.hash.startsWith('#send')) location.reload(); });
boot();
