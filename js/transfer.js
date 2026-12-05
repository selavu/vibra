// Device-to-device transfer (computer → phone, iPhone ↔ iPad ↔ iPod) over WebRTC.
// The PeerJS broker is used only to find the other device; the files go peer-to-peer
// (over the local Wi‑Fi when both devices are on it).
const PEERJS = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.5/dist/peerjs.min.js';
const PREFIX = 'vibra-x-';
const CHUNK = 64 * 1024;

let loading;
function loadPeer() {
  if (window.Peer) return Promise.resolve(window.Peer);
  if (loading) return loading;
  loading = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = PEERJS; s.onload = () => res(window.Peer); s.onerror = () => { loading = null; rej(new Error('peerjs')); };
    document.head.appendChild(s);
  });
  return loading;
}

export const newCode = () => String(Math.floor(100000 + Math.random() * 900000));

// onFile({ meta, blob, cover }) ; onStatus(kind, data)
export async function receive(code, { onFile, onStatus }) {
  const Peer = await loadPeer();
  const peer = new Peer(PREFIX + code);
  peer.on('open', () => onStatus('waiting'));
  peer.on('error', e => onStatus('error', e));
  peer.on('connection', conn => {
    let cur = null;
    conn.on('open', () => onStatus('connected'));
    conn.on('data', async msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.k === 'file') { cur = { meta: msg.meta, parts: [], got: 0, cover: null }; onStatus('file', msg.meta); }
      else if (msg.k === 'cover' && cur) cur.cover = new Blob([msg.data], { type: msg.type || 'image/jpeg' });
      else if (msg.k === 'c' && cur) { cur.parts.push(msg.data); cur.got += msg.data.byteLength; onStatus('progress', { got: cur.got, size: cur.meta.size, name: cur.meta.title || cur.meta.fileName }); }
      else if (msg.k === 'eof' && cur) {
        const f = cur; cur = null;
        const blob = new Blob(f.parts, { type: f.meta.type || 'audio/mpeg' });
        await onFile({ meta: f.meta, blob, cover: f.cover });
        conn.send({ k: 'ack' });
      } else if (msg.k === 'done') onStatus('done');
    });
    conn.on('close', () => onStatus('closed'));
  });
  return () => { try { peer.destroy(); } catch {} };
}

// items: [{ meta, blob, cover }]
export async function send(code, items, onStatus) {
  const Peer = await loadPeer();
  const peer = new Peer();
  await new Promise((res, rej) => { peer.on('open', res); peer.on('error', rej); setTimeout(() => rej(new Error('timeout')), 15000); });
  const conn = peer.connect(PREFIX + code, { reliable: true, serialization: 'binary' });
  await new Promise((res, rej) => {
    conn.on('open', res);
    peer.on('error', rej);
    setTimeout(() => rej(new Error('timeout')), 15000);
  });
  let acks = 0;
  conn.on('data', m => { if (m && m.k === 'ack') acks++; });
  const total = items.reduce((a, b) => a + b.blob.size, 0);
  let sent = 0;
  for (let n = 0; n < items.length; n++) {
    const { meta, blob, cover } = items[n];
    conn.send({ k: 'file', meta: { ...meta, size: blob.size, type: blob.type } });
    if (cover) conn.send({ k: 'cover', type: cover.type, data: await cover.arrayBuffer() });
    for (let p = 0; p < blob.size; p += CHUNK) {
      const data = await blob.slice(p, p + CHUNK).arrayBuffer();
      conn.send({ k: 'c', data });
      sent += data.byteLength;
      onStatus?.('progress', { sent, total, index: n, count: items.length });
      const dc = conn.dataChannel;
      while (dc && dc.bufferedAmount > 4 * 1024 * 1024) await new Promise(r => setTimeout(r, 30));
    }
    conn.send({ k: 'eof' });
    const want = n + 1;
    const t0 = Date.now();
    while (acks < want && Date.now() - t0 < 60000) await new Promise(r => setTimeout(r, 50));
  }
  conn.send({ k: 'done' });
  await new Promise(r => setTimeout(r, 500));
  peer.destroy();
  onStatus?.('done');
}
