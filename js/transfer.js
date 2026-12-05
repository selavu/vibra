// Device-to-device transfer by a 6-digit code (computer ↔ phone, iPhone ↔ iPad ↔ iPod, any networks).
// Files go through a public Piping Server (ppng.io): a pure relay that streams the sender's upload
// straight into the receiver's download and stores nothing. Works through any Wi‑Fi / mobile network,
// no accounts, no keys. Each file is split into 4 parallel streams for speed.
// two independent relays: the first file's header goes through both, the one that reaches the other
// device is used for the rest (a relay blocked on one network does not break the transfer)
const HOSTS = ['https://ppng.io', 'https://piping.onrender.com'];
const PARTS = 3; // 3 up + 3 down stays within a browser's 6 connections per relay

export const newCode = () => String(Math.floor(100000 + Math.random() * 900000));
const path = (host, code, n, k) => `${host}/vibra-x-${code}-${n}-${k}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function blobToB64(b) {
  return new Promise(res => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => res(''); r.readAsDataURL(b); });
}
function b64ToBlob(s, type) {
  const bin = atob(s); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type });
}

// GET that waits for the sender; retries if the connection drops while waiting.
async function pull(url, signal, onBytes) {
  for (;;) {
    if (signal.aborted) throw new Error('aborted');
    try {
      const r = await fetch(url, { signal, cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      if (!onBytes || !r.body) return await r.blob();
      const reader = r.body.getReader(); const parts = [];
      for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); onBytes(value.length); }
      return new Blob(parts);
    } catch (e) {
      if (signal.aborted) throw e;
      await sleep(1000);
    }
  }
}

// POST that waits for the receiver; reports upload progress.
function push(url, body, onProgress, signal) {
  return new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    x.open('POST', url);
    x.upload.onprogress = e => onProgress?.(e.loaded);
    x.onload = () => (x.status >= 200 && x.status < 300 ? res() : rej(new Error('HTTP ' + x.status)));
    x.onerror = () => rej(new Error('network'));
    x.ontimeout = () => rej(new Error('timeout'));
    signal?.addEventListener('abort', () => { x.abort(); rej(new Error('aborted')); });
    x.send(body);
  });
}

// onFile({ meta, blob, cover }) ; onStatus(kind, data). Returns stop().
export async function receive(code, { onFile, onStatus }) {
  const ctl = new AbortController(); const { signal } = ctl;
  let host = HOSTS[0];
  try { navigator.wakeLock?.request('screen').then(l => signal.addEventListener('abort', () => l.release())).catch(() => {}); } catch {}
  (async () => {
    onStatus('waiting');
    try {
      for (let n = 0; ; n++) {
        let head;
        if (n === 0) [host, head] = await firstOf(HOSTS.map(h => sig => pull(path(h, code, 0, 'h'), anySignal(signal, sig)).then(b => b.text())), signal);
        else head = await (await pull(path(host, code, n, 'h'), signal)).text();
        head = JSON.parse(head);
        if (head.done) { onStatus('done'); break; }
        if (n === 0) onStatus('connected');
        onStatus('file', head.meta);
        let got = 0;
        const tick = b => { got += b; onStatus('progress', { got, size: head.size, name: head.meta.title || head.meta.fileName }); };
        const pieces = await Promise.all(Array.from({ length: head.parts }, (_, i) => pull(path(host, code, n, 'p' + i), signal, tick)));
        const blob = new Blob(pieces, { type: head.type || 'audio/mpeg' });
        const cover = head.cover ? b64ToBlob(head.cover, head.coverType || 'image/jpeg') : null;
        await onFile({ meta: head.meta, blob, cover });
      }
    } catch (e) { if (!signal.aborted) onStatus('error', e); }
  })();
  return () => ctl.abort();
}

// items: [{ meta, blob, cover }]
export async function send(code, items, onStatus) {
  let host = HOSTS[0];
  const total = items.reduce((a, b) => a + b.blob.size, 0);
  let base = 0;
  for (let n = 0; n < items.length; n++) {
    const { meta, blob, cover } = items[n];
    const parts = blob.size > 256 * 1024 ? PARTS : 1;
    const head = { meta, size: blob.size, type: blob.type, parts, cover: cover ? await blobToB64(cover) : '', coverType: cover?.type || '' };
    // the header waits until the receiver is there; 2 minutes for the first file
    const body = JSON.stringify(head);
    if (n === 0) [host] = await withTimeout(firstOf(HOSTS.map(h => sig => push(path(h, code, 0, 'h'), body, null, sig))), 600000);
    else await withTimeout(push(path(host, code, n, 'h'), body), 120000);
    if (n === 0) onStatus?.('connected');
    const step = Math.ceil(blob.size / parts); const done = new Array(parts).fill(0);
    await Promise.all(Array.from({ length: parts }, (_, i) => push(path(host, code, n, 'p' + i), blob.slice(i * step, (i + 1) * step), b => {
      done[i] = b; onStatus?.('progress', { sent: base + done.reduce((a, c) => a + c, 0), total, index: n, count: items.length });
    })));
    base += blob.size;
  }
  await withTimeout(push(path(host, code, items.length, 'h'), JSON.stringify({ done: true })), 30000).catch(() => {});
  onStatus?.('done');
}

// Runs one task per relay; the first to succeed wins (if several succeed within 1.5 s, the first relay
// in the list wins: both devices then agree). The others are cancelled. → [host, result]
function firstOf(tasks, outer) {
  return new Promise((res, rej) => {
    const ctl = tasks.map(() => new AbortController());
    const ok = new Map(); let fails = 0, timer = null;
    const finish = () => { const i = Math.min(...ok.keys()); ctl.forEach((c, k) => k !== i && c.abort()); res([HOSTS[i], ok.get(i)]); };
    outer?.addEventListener('abort', () => ctl.forEach(c => c.abort()));
    tasks.forEach((t, i) => t(ctl[i].signal).then(v => {
      ok.set(i, v);
      if (i === 0) { clearTimeout(timer); finish(); } else if (!timer) timer = setTimeout(finish, 1500);
    }, e => { if (++fails === tasks.length) rej(e); }));
  });
}
function anySignal(...sigs) {
  const c = new AbortController();
  sigs.forEach(s => s && (s.aborted ? c.abort() : s.addEventListener('abort', () => c.abort())));
  return c.signal;
}

function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}
