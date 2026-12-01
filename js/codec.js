// codec.js — 短い JSON を deflate-raw で圧縮して URL セーフな Base64 にする（フィルターのコード共有用）

const _toB64u = bytes => {
  let bin = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
};
const _fromB64u = s => {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')), c => c.charCodeAt(0));
};
async function _pipe(stream, bytes) {
  const w = stream.writable.getWriter();
  w.write(bytes); w.close();
  const chunks = [];
  const r = stream.readable.getReader();
  for (;;) { const { done, value } = await r.read(); if (done) break; chunks.push(value); }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

export async function packJson(obj) {
  return _toB64u(await _pipe(new CompressionStream('deflate-raw'), new TextEncoder().encode(JSON.stringify(obj))));
}
export async function unpackJson(b64u) {
  return JSON.parse(new TextDecoder().decode(await _pipe(new DecompressionStream('deflate-raw'), _fromB64u(b64u))));
}
