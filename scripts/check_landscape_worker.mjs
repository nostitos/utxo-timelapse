// Checks the landscape Worker (cloudflare/utxo-landscape-worker) against mock R2, Cache API and
// static assets: dataset allowlist and byte ranges, conditional requests, edge caching, the
// cell API's validation and empty rows, the transaction lookups against a stubbed mempool.space,
// the row table, the guide's media and its film from R2, owner data unpublished and published,
// and the headers on every response.
//   node scripts/check_landscape_worker.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import worker, { rowRange, contentSecurityPolicy, ROWS } from '../cloudflare/utxo-landscape-worker/src/index.js';
import { dataLoader, POINTER_KEY } from '../cloudflare/utxo-landscape-worker/src/data.js';
import { parseRange } from '../cloudflare/utxo-video-worker/src/r2_object.js';
import { RELEASE } from '../cloudflare/utxo-landscape-worker/src/release.js';
import { importMapHash } from '../landscape/tools/csp-hash.mjs';
import { RELEASE as VIDEO_RELEASE } from '../cloudflare/utxo-video-worker/src/release.js';
import { rowSatoshiRange } from '../cloudflare/utxo-video-worker/src/mapping.js';
import { encodeBlock } from '../landscape/web/replay/blk2.js';

const ID = RELEASE.dataset.id;
const P = 'landscape/' + ID + '/';
const enc = new TextEncoder();
const localDatasetHeight = ID.slice(1).split('-')[0];
const rowsCandidates = [`/Volumes/4T Data/buv_render/landscape_${localDatasetHeight}/rows.bin`, '/tmp/landscape_dev/rows.bin'];
const rowsPath = rowsCandidates.find((p) => existsSync(p));
let rowsBytes;
if (rowsPath) rowsBytes = new Uint8Array(readFileSync(rowsPath));
else {
  // Synthetic non-increasing table with some empty rows.
  const t = new Float64Array(ROWS);
  // 1.012 per row keeps rows 0-1999 strictly decreasing and above the tail (about 435 sat at
  // row 1999); a steeper decay reached 1 sat before row 2000 and broke the order there.
  for (let r = 0; r < ROWS; r++) t[r] = Math.max(1, Math.floor(1e13 / Math.pow(1.012, r)));
  for (let r = 2000; r < ROWS; r++) t[r] = Math.max(1, ROWS - r);
  t[2001] = t[2000];
  rowsBytes = new Uint8Array(t.buffer);
}
const chunk = new Uint8Array(64).map((_, i) => i);
const snapshot = new Uint8Array(100);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const CHUNK_KEY = 'landscape/blobs/' + sha(chunk);
const SNAPSHOT_KEY = 'landscape/blobs/' + sha(snapshot);
const MANIFEST = JSON.stringify({ format: 'utxo-landscape-1', snapshots: [{ file: 'snapshots/0000000.bin', sha256: sha(snapshot) }] });
const CHUNKS = JSON.stringify({ chunks: [{ file: 'chunks/00001.bin', sha256: sha(chunk) }] });
const OLD = RELEASE.retainedDatasetIds[0];
const objects = new Map([
  [P + 'manifest.json', enc.encode(MANIFEST)],
  [P + 'chunks.json', enc.encode(CHUNKS)],
  [P + 'rows.bin', rowsBytes],
  [P + 'blocktimes-delta.bin', Uint8Array.of(169, 196, 225, 149, 9, 194, 194, 56)],
  [CHUNK_KEY, chunk],
  [SNAPSHOT_KEY, snapshot],
  // A retained dataset lists the same chunk; its old per-dataset copy must never be served.
  ['landscape/' + OLD + '/manifest.json', enc.encode(JSON.stringify({ snapshots: [] }))],
  ['landscape/' + OLD + '/chunks.json', enc.encode(CHUNKS)],
  ['landscape/' + OLD + '/chunks/00001.bin', new Uint8Array(64).fill(7)],
  ['explorer/v5/site/explorer.html', enc.encode('private')],
]);
const r2 = { heads: 0, gets: 0 };
const etagOf = (key) => '"etag-' + key.length + '"';
const VIDEO_BUCKET = {
  async head(key) {
    r2.heads++;
    const b = objects.get(key);
    return b ? { size: b.byteLength, httpEtag: etagOf(key) } : null;
  },
  async get(key, opts) {
    r2.gets++;
    const b = objects.get(key);
    if (!b) return null;
    const part = opts && opts.range ? b.slice(opts.range.offset, opts.range.offset + opts.range.length) : b;
    return { size: b.byteLength, httpEtag: etagOf(key), body: new Blob([part]).stream(), arrayBuffer: async () => part.slice().buffer,
      json: async () => JSON.parse(new TextDecoder().decode(part)) };
  },
};
const cacheStore = new Map();
globalThis.caches = { default: {
  async match(req) {
    const e = cacheStore.get(req.url);
    return e ? new Response(e.body.slice(0), { status: e.status, headers: e.headers }) : undefined;
  },
  async put(req, res) {
    assert.equal(res.status, 200, 'only 200 responses are cached');
    cacheStore.set(req.url, { status: res.status, headers: [...res.headers], body: await res.arrayBuffer() });
  },
} };
const ASSET_FILES = {
  '/': ['text/html; charset=utf-8', '<!doctype html>'],
  '/main.js': ['text/javascript; charset=utf-8', 'export {};'],
  '/og.jpg': ['image/jpeg', 'jpg'],
  '/favicon.svg': ['image/svg+xml', '<svg/>'],
  '/guide/assets/social/what-remains-1200x630.jpg': ['image/jpeg', 'jpg'],
  '/guide/': ['text/html; charset=utf-8', '<!doctype html><title>Guide</title>'],
  '/guide/guide.css': ['text/css; charset=utf-8', 'body{}'],
  '/guide/guide.js': ['text/javascript; charset=utf-8', 'export {};'],
  // Binary media: 300 bytes, i & 255, streamed in uneven chunks with a Content-Length.
  '/guide/assets/clips/sample.mp4': ['video/mp4', new Uint8Array(300).map((_, i) => i & 255), { chunk: 37 }],
  // Captions without a Content-Length take the Worker's buffered path.
  '/guide/assets/clips/sample.vtt': ['text/vtt; charset=utf-8', 'WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n', { noLength: true }],
};
const assetRequests = [];
const ASSETS = { async fetch(request) {
  const path = new URL(request.url).pathname;
  assetRequests.push({ path, method: request.method, range: request.headers.get('Range'), ifRange: request.headers.get('If-Range') });
  const f = ASSET_FILES[path];
  if (!f) return new Response('Not Found', { status: 404 });
  const etag = '"a' + path.length + '"';
  const base = { ETag: etag, 'Cache-Control': 'public, max-age=0, must-revalidate' };
  if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers: base });
  // Like Workers Static Assets today, Range is ignored: always the whole body.
  const opts = f[2] || {};
  const data = typeof f[1] === 'string' ? enc.encode(f[1]) : f[1];
  let body = data;
  if (opts.chunk) {
    let at = 0;
    body = new ReadableStream({ pull(c) {
      if (at >= data.length) return c.close();
      c.enqueue(data.slice(at, at + opts.chunk));
      at += opts.chunk;
    } });
  }
  const headers = { ...base, 'Content-Type': f[0] };
  if (opts.chunk) headers['Content-Length'] = String(data.length);
  if (opts.noLength) body = new Blob([data]).stream();
  return new Response(request.method === 'HEAD' ? null : body, { headers });
} };
const env = { VIDEO_BUCKET, ASSETS };
let pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
async function req(path, init = {}, w = worker) {
  const res = await w.fetch(new Request('https://3d.bitcointimelapse.com' + path, init), env, ctx);
  await Promise.all(pending);
  pending = [];
  return res;
}
const bytes = async (res) => new Uint8Array(await res.arrayBuffer());
let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log('PASS ' + name);
}
function securityHeadersOk(res, what, mapHash = RELEASE.importMapHash) {
  const h = res.headers;
  assert.equal(h.get('Content-Security-Policy'), contentSecurityPolicy(mapHash), what + ' CSP');
  assert.ok(h.get('Content-Security-Policy').includes("'" + mapHash + "'"), what + ' import map hash');
  assert.ok(!h.get('Content-Security-Policy').includes('unsafe-inline') || /style-src 'self' 'unsafe-inline'/.test(h.get('Content-Security-Policy')), what + ' no inline scripts');
  assert.equal(h.get('Cross-Origin-Opener-Policy'), 'same-origin', what);
  assert.equal(h.get('Cross-Origin-Embedder-Policy'), 'require-corp', what);
  assert.equal(h.get('X-Frame-Options'), 'DENY', what);
  assert.equal(h.get('X-Content-Type-Options'), 'nosniff', what);
  assert.equal(h.get('X-Worker-Version'), RELEASE.version, what);
}

await check('health, robots and the dataset index', async () => {
  const h = await req('/health');
  assert.equal(h.status, 200);
  assert.equal(await h.text(), 'ok\n');
  securityHeadersOk(h, '/health');
  const robots = await (await req('/robots.txt')).text();
  assert.match(robots, /Disallow: \/dataset\//);
  assert.match(robots, /Disallow: \/owners\//);
  assert.match(robots, /Disallow: \/api\//);
  const ix = await req('/dataset/index.json');
  assert.equal(ix.headers.get('Cache-Control'), 'no-store');
  const body = await ix.json();
  assert.deepEqual(body.current, { id: ID, url: '/dataset/' + ID + '/', tip: RELEASE.dataset.tip });
  assert.deepEqual(body.datasets.map((d) => d.id), [ID, ...RELEASE.retainedDatasetIds]);
});

await check('dataset objects: immutable, CORS, ETag, whole and HEAD; compressible types for whole-file reads', async () => {
  const m = await req('/dataset/' + ID + '/manifest.json');
  assert.equal(m.status, 200);
  assert.equal(m.headers.get('Content-Type'), 'application/json');
  assert.equal(m.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.equal(m.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(m.headers.get('Cross-Origin-Resource-Policy'), 'cross-origin');
  assert.equal(m.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(m.headers.get('ETag'), etagOf(P + 'manifest.json'));
  assert.equal(m.headers.get('X-Object-Size'), null);
  assert.equal(await m.text(), MANIFEST);
  securityHeadersOk(m, 'manifest');
  const head = await req('/dataset/' + ID + '/chunks/00001.bin', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), '64');
  // Chunks and the delta-coded block times carry a type Cloudflare compresses; snapshots, read in
  // ranges, stay octet-stream.
  assert.equal(head.headers.get('Content-Type'), 'application/x-protobuf');
  assert.equal((await bytes(head)).length, 0);
  const delta = await req('/dataset/' + ID + '/blocktimes-delta.bin');
  assert.equal(delta.status, 200);
  assert.equal(delta.headers.get('Content-Type'), 'application/x-protobuf');
  assert.equal((await bytes(delta)).length, 8);
  const snap = await req('/dataset/' + ID + '/snapshots/0000000.bin', { headers: { Range: 'bytes=0-9' } });
  assert.equal(snap.status, 206);
  assert.equal(snap.headers.get('Content-Type'), 'application/octet-stream');
  assert.equal((await req('/dataset/' + ID + '/rows.bin', { method: 'HEAD' })).headers.get('Content-Type'), 'application/octet-stream');
});

await check('byte ranges: closed, suffix, open, unsatisfiable, multiple', async () => {
  const url = '/dataset/' + ID + '/chunks/00001.bin';
  const a = await req(url, { headers: { Range: 'bytes=10-19' } });
  assert.equal(a.status, 206);
  assert.equal(a.headers.get('Content-Range'), 'bytes 10-19/64');
  assert.equal(a.headers.get('Content-Length'), '10');
  assert.deepEqual([...await bytes(a)], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  const s = await req(url, { headers: { Range: 'bytes=-8' } });
  assert.equal(s.headers.get('Content-Range'), 'bytes 56-63/64');
  assert.deepEqual([...await bytes(s)], [56, 57, 58, 59, 60, 61, 62, 63]);
  const o = await req(url, { headers: { Range: 'bytes=60-' } });
  assert.equal(o.headers.get('Content-Range'), 'bytes 60-63/64');
  const c = await req(url, { headers: { Range: 'bytes=62-99' } });
  assert.equal(c.headers.get('Content-Range'), 'bytes 62-63/64');
  const bad = await req(url, { headers: { Range: 'bytes=64-70' } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get('Content-Range'), 'bytes */64');
  const multi = await req(url, { headers: { Range: 'bytes=0-1,5-6' } });
  assert.equal(multi.status, 200, 'multiple ranges are ignored (RFC 9110 allows it)');
  assert.equal((await bytes(multi)).length, 64);
  assert.deepEqual(parseRange('bytes=0-0', 1), { offset: 0, length: 1 });
  assert.equal(parseRange('bytes=-0', 10), undefined);
  assert.equal(parseRange('items=0-1', 10), null);
});

await check('conditional requests and the edge cache', async () => {
  const url = '/dataset/' + ID + '/snapshots/0000000.bin';
  const etag = etagOf(SNAPSHOT_KEY);
  const nm = await req(url, { headers: { 'If-None-Match': etag } });
  assert.equal(nm.status, 304);
  assert.equal(nm.headers.get('ETag'), etag);
  const first = await req(url, { headers: { Range: 'bytes=0-9' } });
  assert.equal(first.status, 206);
  await first.arrayBuffer();
  const before = { ...r2 };
  const again = await req(url, { headers: { Range: 'bytes=0-9' } });
  assert.equal(again.status, 206);
  assert.equal(again.headers.get('Content-Range'), 'bytes 0-9/100');
  assert.equal((await bytes(again)).length, 10);
  assert.deepEqual(r2, before, 'a cached range needs no R2 call');
  const cachedNm = await req(url, { headers: { Range: 'bytes=0-9', 'If-None-Match': etag } });
  assert.equal(cachedNm.status, 304);
  assert.deepEqual(r2, before);
  const whole = await req(url);
  await whole.arrayBuffer();
  const before2 = { ...r2 };
  const whole2 = await req(url);
  assert.equal(whole2.status, 200);
  assert.equal(whole2.headers.get('Content-Length'), '100');
  assert.equal((await bytes(whole2)).length, 100);
  assert.deepEqual(r2, before2, 'a cached whole object needs no R2 call');
});

await check('shared files: snapshots and chunks come from landscape/blobs/<sha256> of the dataset\'s tables', async () => {
  const cur = await req('/dataset/' + ID + '/chunks/00001.bin');
  assert.deepEqual(await bytes(cur), chunk);
  assert.equal(cur.headers.get('ETag'), etagOf(CHUNK_KEY));
  const old = await req('/dataset/' + OLD + '/chunks/00001.bin');
  assert.equal(old.status, 200);
  assert.deepEqual(await bytes(old), chunk, 'a retained dataset reads the shared file, not its old copy');
  for (const path of ['/dataset/' + ID + '/chunks/00002.bin', '/dataset/' + OLD + '/snapshots/0000000.bin']) {
    assert.equal((await req(path)).status, 404, path + ' is not in that dataset\'s tables');
  }
});

await check('dataset allowlist: unknown ids, files and traversal never reach R2', async () => {
  const before = { ...r2 };
  for (const path of [
    '/dataset/d1-20260101/manifest.json', '/dataset/d966827-20261008/manifest.json',
    '/dataset/d970658-20261009/chunks/00001.bin', '/dataset/' + ID + '/secret.bin', '/dataset/' + ID + '/snapshots/123.bin',
    '/dataset/' + ID + '/chunks/00001.bin.bak', '/dataset/' + ID + '/%2e%2e/explorer/v5/site/explorer.html',
    '/dataset/' + ID + '/../explorer/v5/site/explorer.html', '/dataset/', '/dataset/' + ID + '/', '/dataset/../landscape/' + ID + '/rows.bin',
  ]) {
    const res = await req(path);
    assert.equal(res.status, 404, path);
    securityHeadersOk(res, path);
  }
  assert.deepEqual(r2, before);
  const opt = await req('/dataset/' + ID + '/rows.bin', { method: 'OPTIONS' });
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('Access-Control-Allow-Origin'), '*');
  assert.match(opt.headers.get('Access-Control-Allow-Headers'), /Range/);
  assert.equal((await req('/', { method: 'POST' })).status, 405);
  assert.equal((await req('/api/pixel?block=1&x=1&y=10')).status, 404, 'only the landscape cell API is served here');
});

await check('row table: the native explorer\'s ranges', async () => {
  const minAmt = new Float64Array(rowsBytes.buffer.slice(rowsBytes.byteOffset, rowsBytes.byteOffset + rowsBytes.byteLength));
  let occupied = 0;
  let prevMin = null;
  for (let r = 0; r < ROWS; r++) {
    const range = rowRange(minAmt, r);
    if (!range) continue;
    occupied++;
    assert.ok(range[0] <= range[1], 'row ' + r);
    if (prevMin !== null) assert.equal(range[1] + 1, prevMin, 'rows ' + r + ' and the next larger row are contiguous');
    prevMin = range[0];
  }
  assert.equal(rowRange(minAmt, 0)[1], 9223372036854776000);
  assert.equal(rowRange(minAmt, ROWS - 1)[0], 1, 'the smallest row starts at 1 sat');
  if (rowsPath) {
    assert.equal(occupied, 2022, 'occupied rows of the film axis');
    // The compiled (fast-math) mapper puts 779,521,282,186 sat in row 49, as the native explorer
    // and the landscape replay do; the IEEE port in mapping.js puts it in row 50.
    assert.equal(rowRange(minAmt, 49)[0], 779521282186);
    assert.equal(rowSatoshiRange(49 + 10)[0], 779521282187);
    let differ = 0;
    for (let r = 0; r < ROWS; r++) {
      const a = rowRange(minAmt, r);
      const b = rowSatoshiRange(r + 10);
      if (JSON.stringify(a) !== JSON.stringify(b)) differ++;
    }
    assert.equal(differ, 2, 'rows 49 and 50 are the only difference from mapping.js');
  }
});

await check('cell API: validation, empty rows, rate limit', async () => {
  for (const q of ['', '?block=1&col=1', '?block=x&col=1&row=1', '?block=1&col=-1&row=1', '?block=1&col=1.5&row=1']) {
    const res = await req('/api/landscape/cell' + q);
    assert.equal(res.status, 400, q);
    assert.match((await res.json()).error, /non-negative integers/);
  }
  // The landscape is as wide as its dataset: one column per 64 blocks.
  const cols = Math.ceil((RELEASE.dataset.tip + 1) / 64);
  const col = await req('/api/landscape/cell?block=1&col=' + cols + '&row=1');
  assert.equal(col.status, 400);
  assert.equal((await col.json()).error, 'col outside the landscape');
  const row = await req('/api/landscape/cell?block=1&col=1&row=2072');
  assert.equal((await row.json()).error, 'row outside the landscape');
  const minAmt = new Float64Array(rowsBytes.buffer.slice(rowsBytes.byteOffset, rowsBytes.byteOffset + rowsBytes.byteLength));
  let empty = -1;
  for (let r = 1; r < ROWS && empty < 0; r++) if (!rowRange(minAmt, r)) empty = r;
  assert.ok(empty > 0, 'an empty row exists');
  const e = await req('/api/landscape/cell?block=999999999&col=3&row=' + empty);
  assert.equal(e.status, 200);
  assert.equal(await e.text(), JSON.stringify({ col: 3, row: empty, blockRange: null, satRange: null, count: 0, utxos: [] }));
  assert.equal(e.headers.get('Cache-Control'), 'public, max-age=86400, s-maxage=86400');
  securityHeadersOk(e, 'cell');
  // Only the validated query keys the cache: extra parameters, their order and blocks past the
  // history reuse the entry the request above stored.
  const entries = cacheStore.size;
  for (const q of ['block=999999999&col=3&row=' + empty + '&a=1', 'row=' + empty + '&col=3&block=' + (VIDEO_RELEASE.numBlocks - 1) + '&b=2']) {
    assert.equal((await req('/api/landscape/cell?' + q)).status, 200, q);
  }
  assert.equal(cacheStore.size, entries, 'no new cache entry');
  // A column of the 3D dataset that the history does not reach yet: where the history ends, no scan.
  const past = Math.ceil(VIDEO_RELEASE.numBlocks / 64);
  if (past < cols) {
    assert.ok(rowRange(minAmt, 1000), 'row 1000 holds amounts');
    const before = { ...r2 };
    const p = await req('/api/landscape/cell?block=999999999&col=' + past + '&row=1000');
    assert.equal(p.status, 200);
    const tip = VIDEO_RELEASE.numBlocks - 1;
    assert.deepEqual(await p.json(), { col: past, row: 1000, block: tip, cutoffBlock: tip, blockRange: null,
      satRange: rowRange(minAmt, 1000), count: 0, utxos: [] });
    assert.deepEqual(r2, before, 'no history shard is read');
  }
  let limited = 0;
  for (let i = 0; i < 30; i++) {
    const res = await req('/api/landscape/cell?block=1&col=3&row=' + empty, { headers: { 'CF-Connecting-IP': '203.0.113.9' } });
    if (res.status === 429) { limited++; assert.equal(res.headers.get('Retry-After'), '1'); }
  }
  assert.ok(limited >= 9 && limited <= 11, 'burst of 20 then limited: ' + limited);
});

await check('transaction API: validation, this dataset\'s tip, cache and rate limit', async () => {
  const realFetch = globalThis.fetch;
  const tip = RELEASE.dataset.tip;
  const T = (c) => c.repeat(64);
  const u64 = (v) => Array.from({ length: 8 }, (_, i) => Math.floor(v / 2 ** (8 * i)) % 256);
  // One legacy transaction with outputs of 1,234 and 5,000 sat, in a block of its own.
  const raw = Uint8Array.from([...new Array(80).fill(0), 1, 1, 0, 0, 0, 1, ...new Array(36).fill(0), 0, 255, 255, 255, 255,
    2, ...u64(1234), 0, ...u64(5000), 0, 0, 0, 0, 0]);
  // A coinbase in the dataset's last block, after the film's: one output spent there, one unspent;
  // and one transaction a block later.
  const upstream = {
    ['/tx/' + T('a')]: { vin: [{ is_coinbase: true }], vout: [{ value: 625000000 }, { value: 0 }], status: { confirmed: true, block_height: tip } },
    ['/tx/' + T('a') + '/outspends']: [{ spent: true, txid: T('b'), status: { confirmed: true, block_height: tip } }, { spent: false }],
    ['/tx/' + T('c')]: { vin: [{ is_coinbase: true }], vout: [{ value: 1 }], status: { confirmed: true, block_height: tip + 1 } },
    ['/tx/' + T('c') + '/outspends']: [{ spent: false }],
    ['/block-height/' + tip]: T('e'),
    ['/block/' + T('e') + '/raw']: raw,
    ['/block/' + T('e') + '/txids']: [T('d')],
  };
  const calls = [];
  globalThis.fetch = async (u) => {
    const path = String(u).replace('https://mempool.space/api', '');
    calls.push(path);
    const a = upstream[path];
    if (a === undefined) return new Response('not found', { status: 404 });
    return new Response(a instanceof Uint8Array ? a : typeof a === 'string' ? a : JSON.stringify(a));
  };
  try {
    for (const q of ['', '?txid=' + T('A'), '?txid=abc']) {
      const res = await req('/api/landscape/tx' + q);
      assert.equal(res.status, 400, q);
      securityHeadersOk(res, 'tx 400');
    }
    for (const q of ['', '?height=1', '?height=-1&satoshi=5', '?height=1&satoshi=1.5']) assert.equal((await req('/api/landscape/txid' + q)).status, 400, q);
    assert.equal(calls.length, 0, 'malformed queries never reach mempool.space');
    const ip = { headers: { 'CF-Connecting-IP': '203.0.113.20' } };
    const res = await req('/api/landscape/tx?txid=' + T('a'), ip);
    assert.equal(res.status, 200);
    securityHeadersOk(res, 'tx');
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=2592000, s-maxage=2592000');
    assert.ok(tip > VIDEO_RELEASE.numBlocks - 1, 'the dataset reaches past the film');
    assert.deepEqual(await res.json(), { txid: T('a'), height: tip, coinbase: true, inputs: [], outputs: [
      { vout: 0, satoshi: 625000000, spent: { txid: T('b'), height: tip } }, { vout: 1, satoshi: 0, spent: null }] },
    'a transaction and a spend in the dataset\'s last block are in reach');
    // Without the spenders: the outputs carry no 'spent', the answer says partial, and outspends are not asked.
    const before = calls.length;
    const part = await req('/api/landscape/tx?txid=' + T('a') + '&spends=0', ip);
    assert.deepEqual(await part.json(), { txid: T('a'), height: tip, coinbase: true, inputs: [], outputs: [{ vout: 0, satoshi: 625000000 }, { vout: 1, satoshi: 0 }], partial: true });
    assert.ok(!calls.slice(before).some((c) => c.endsWith('/outspends')), 'spends=0 never asks for the spenders');
    const asked = calls.length;
    for (let i = 0; i < 6; i++) assert.equal((await req('/api/landscape/tx?txid=' + T('a') + '&x=' + i, ip)).status, 200, 'cached ' + i);
    assert.equal(calls.length, asked, 'cached answers never reach mempool.space and spend no token');
    const late = await req('/api/landscape/tx?txid=' + T('c'), ip);
    assert.equal(late.status, 404);
    assert.match((await late.json()).error, /after the latest block of this landscape/);
    // A burst of 30: the two lookups above and 28 more, then limited.
    for (let i = 0; i < 28; i++) assert.equal((await req('/api/landscape/tx?txid=' + T('c'), ip)).status, 404, 'in the burst ' + i);
    const limited = await req('/api/landscape/tx?txid=' + T('c'), ip);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('Retry-After'), '1');
    const found = await req('/api/landscape/txid?height=' + tip + '&satoshi=5000', { headers: { 'CF-Connecting-IP': '203.0.113.21' } });
    assert.equal(found.status, 200);
    assert.deepEqual(await found.json(), { height: tip, satoshi: 5000, matches: [{ txid: T('d'), vout: 1 }], ambiguous: false },
      'an output created after the film\'s last block can be traced');
    // A var sets a bucket: TX_RATE "1,2" lets two uncached lookups through, then limits.
    env.TX_RATE = '1,2';
    const slow = { headers: { 'CF-Connecting-IP': '203.0.113.22' } };
    const got = [];
    for (let i = 0; i < 3; i++) got.push((await req('/api/landscape/tx?txid=' + T('c'), slow)).status);
    delete env.TX_RATE;
    assert.deepEqual(got, [404, 404, 429], 'the var TX_RATE sets the lookup bucket');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('static app: headers, cache policy, 404 and 304 pass through', async () => {
  const html = await req('/');
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('Cache-Control'), 'no-cache');
  securityHeadersOk(html, '/');
  assert.equal(html.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
  const js = await req('/main.js');
  assert.equal(js.headers.get('Cache-Control'), 'public, max-age=0, must-revalidate');
  assert.equal((await req('/og.jpg')).headers.get('Cache-Control'), 'public, max-age=86400');
  assert.equal((await req('/favicon.svg')).headers.get('Cache-Control'), 'public, max-age=86400');
  // Link-preview images load from other origins (social sites, chat apps); the app stays same-origin.
  assert.equal((await req('/og.jpg')).headers.get('Cross-Origin-Resource-Policy'), 'cross-origin');
  assert.equal((await req('/guide/assets/social/what-remains-1200x630.jpg')).headers.get('Cross-Origin-Resource-Policy'), 'cross-origin');
  assert.equal(js.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
  const missing = await req('/dev/js_replay-client.html');
  assert.equal(missing.status, 404);
  securityHeadersOk(missing, '404');
  const nm = await req('/main.js', { headers: { 'If-None-Match': '"a8"' } });
  assert.equal(nm.status, 304);
  assert.equal(nm.headers.get('Cache-Control'), 'public, max-age=0, must-revalidate');
});

await check('explicit explorer entry serves the app shell and canonicalizes trailing paths', async () => {
  const app = await req('/explorer?startup=high');
  assert.equal(app.status, 200);
  assert.equal(app.headers.get('Cache-Control'), 'no-cache');
  assert.equal(await app.text(), '<!doctype html>');
  securityHeadersOk(app, '/explorer');
  const head = await req('/explorer', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await bytes(head)).length, 0);
  for (const path of ['/explorer/', '/explorer.html']) {
    const redirect = await req(path + '?webgl=1');
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('Location'), '/explorer?webgl=1');
    assert.equal(redirect.headers.get('Cache-Control'), 'no-store');
  }
});

await check('app files: the shell names them by content hash, kept as immutable', async () => {
  const HASH = '0123456789abcdef';
  const shell = ASSET_FILES['/'];
  ASSET_FILES['/app-hash.txt'] = ['text/plain; charset=utf-8', HASH + '\n'];
  ASSET_FILES['/'] = ['text/html; charset=utf-8', readFileSync(new URL('../landscape/web/index.html', import.meta.url), 'utf8')];
  try {
    const w = await workerWith(RELEASE.owners, RELEASE.retainedOwnersIds); // a fresh isolate reads the hash
    for (const path of ['/', '/explorer']) {
      const html = await req(path, { headers: { 'If-None-Match': '"a1"' } }, w);
      assert.equal(html.status, 200, path + ': never a 304 of a copy that names other files');
      assert.equal(html.headers.get('ETag'), null);
      assert.equal(html.headers.get('Cache-Control'), 'no-cache');
      const text = await html.text();
      securityHeadersOk(html, path, importMapHash(text)); // the rewritten map's own hash
      for (const f of ['entry.js', 'app.css', 'fonts/fonts.css']) assert.ok(text.includes('"/app/' + HASH + '/' + f + '"'), path + ' names ' + f);
      assert.ok(text.includes('"three": "/app/' + HASH + '/vendor/three/three.webgpu.js"'), path + ' import map');
      assert.ok(text.includes('<html data-release="' + RELEASE.version + '" lang="en">'), path + ' names its release');
      assert.ok(!/(?:src|href)="\.\/(?:entry\.js|app\.css|fonts\/)|"\.\/vendor\//.test(text), path + ': no relative app file left');
    }
    const js = await req('/app/' + HASH + '/main.js', {}, w);
    assert.equal(js.status, 200);
    assert.equal(assetRequests.at(-1).path, '/main.js');
    assert.equal(js.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
    assert.equal(js.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
    securityHeadersOk(js, 'app file');
    const older = await req('/app/fedcba9876543210/main.js', {}, w);
    assert.equal(older.status, 200, "an older tab's hash gets today's file");
    assert.equal(older.headers.get('Cache-Control'), 'public, max-age=0, must-revalidate');
    for (const path of ['/app/' + HASH + '/guide/guide.js', '/app/' + HASH + '/dev/x.js', '/app/' + HASH + '/.assetsignore', '/app/' + HASH + '/missing.js']) {
      assert.equal((await req(path, {}, w)).status, 404, path);
    }
  } finally {
    delete ASSET_FILES['/app-hash.txt'];
    ASSET_FILES['/'] = shell;
  }
  // Without app-hash.txt (the isolate above found none), the shell stays as it is.
  assert.equal(await (await req('/')).text(), '<!doctype html>');
});

const MP4 = '/guide/assets/clips/sample.mp4';
const MP4_BYTES = ASSET_FILES[MP4][1];
const MP4_ETAG = '"a' + MP4.length + '"';
function mediaHeadersOk(res, what) {
  securityHeadersOk(res, what);
  assert.equal(res.headers.get('Cross-Origin-Resource-Policy'), 'same-origin', what + ' CORP');
  assert.equal(res.headers.get('Accept-Ranges'), 'bytes', what + ' Accept-Ranges');
}

await check('guide pages: HTML no-cache, assets an hour, security headers', async () => {
  for (const path of ['/guide/']) {
    const html = await req(path);
    assert.equal(html.status, 200, path);
    assert.equal(html.headers.get('Cache-Control'), 'no-cache', path);
    securityHeadersOk(html, path);
    assert.equal(html.headers.get('Cross-Origin-Resource-Policy'), 'same-origin', path);
    assert.match(await html.text(), /<title>Guide/);
  }
  for (const path of ['/guide/guide.css', '/guide/guide.js']) {
    const res = await req(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=3600', path);
    securityHeadersOk(res, path);
  }
  const ranged = await req('/guide/guide.css', { headers: { Range: 'bytes=0-1' } });
  assert.equal(ranged.status, 200, 'non-media guide assets ignore Range');
  assert.equal(ranged.headers.get('Content-Range'), null);
  assert.equal(await ranged.text(), 'body{}');
  const js = await req('/main.js', { headers: { Range: 'bytes=0-1' } });
  assert.equal(js.status, 200, 'app assets ignore Range');
  assert.equal(await js.text(), 'export {};');
  assert.equal((await req('/guide/missing.mp4', { headers: { Range: 'bytes=0-1' } })).status, 404);
});

await check('guide addresses: every spelling of /guide and unknown guide pages open /guide/', async () => {
  for (const path of ['/guide', '/Guide', '/GUIDE', '/Guide/', '/GUIDE/', '/guide.html', '/Guide.htm',
    '/guide/index.html', '/GUIDE/Index.HTML', '/guide/views', '/guide/views/', '/Guide/places/five']) {
    for (const method of ['GET', 'HEAD']) {
      const res = await req(path + '?ref=qr', { method });
      assert.equal(res.status, 302, method + ' ' + path);
      assert.equal(res.headers.get('Location'), '/guide/?ref=qr', method + ' ' + path);
      assert.equal(res.headers.get('Cache-Control'), 'no-store', path);
      securityHeadersOk(res, path);
    }
  }
  assert.equal((await req('/Guide')).headers.get('Location'), '/guide/', 'no query');
  for (const path of ['/guide/missing.css', '/guide/assets/missing.webp', '/guides', '/guidebook', '/my/guide']) {
    assert.equal((await req(path)).status, 404, path);
  }
});

await check('guide media: whole, closed, open, suffix and clamped ranges', async () => {
  const whole = await req(MP4);
  assert.equal(whole.status, 200);
  mediaHeadersOk(whole, 'mp4 200');
  assert.equal(whole.headers.get('Content-Type'), 'video/mp4');
  assert.equal(whole.headers.get('Content-Length'), '300');
  assert.equal(whole.headers.get('ETag'), MP4_ETAG);
  assert.equal(whole.headers.get('Cache-Control'), 'public, max-age=3600');
  assert.deepEqual(await bytes(whole), MP4_BYTES);
  assetRequests.length = 0;
  const cases = [['bytes=0-1', 0, 1], ['bytes=30-80', 30, 80], ['bytes=100-', 100, 299], ['bytes=-50', 250, 299],
    ['bytes=290-999', 290, 299], ['bytes=-1000', 0, 299], ['bytes=37-73', 37, 73]];
  for (const [range, a, b] of cases) {
    const res = await req(MP4, { headers: { Range: range } });
    assert.equal(res.status, 206, range);
    mediaHeadersOk(res, range);
    assert.equal(res.headers.get('Content-Range'), 'bytes ' + a + '-' + b + '/300', range);
    assert.equal(res.headers.get('Content-Length'), String(b - a + 1), range);
    assert.equal(res.headers.get('Content-Type'), 'video/mp4', range);
    assert.equal(res.headers.get('ETag'), MP4_ETAG, range);
    assert.deepEqual(await bytes(res), MP4_BYTES.slice(a, b + 1), range);
  }
  assert.ok(assetRequests.every((r) => r.range === null && r.ifRange === null && r.method === 'GET'), 'ASSETS is fetched without Range');
  const vtt = await req('/guide/assets/clips/sample.vtt', { headers: { Range: 'bytes=0-5' } });
  assert.equal(vtt.status, 206, 'buffered path');
  mediaHeadersOk(vtt, 'vtt');
  assert.equal(vtt.headers.get('Content-Range'), 'bytes 0-5/' + ASSET_FILES['/guide/assets/clips/sample.vtt'][1].length);
  assert.equal(await vtt.text(), 'WEBVTT');
  const multi = await req(MP4, { headers: { Range: 'bytes=0-1,5-6' } });
  assert.equal(multi.status, 200, 'multiple ranges get the whole file');
  assert.equal((await bytes(multi)).length, 300);
});

await check('guide media: 416, HEAD, If-None-Match and If-Range', async () => {
  for (const range of ['bytes=300-', 'bytes=300-400', 'bytes=-0']) {
    const bad = await req(MP4, { headers: { Range: range } });
    assert.equal(bad.status, 416, range);
    assert.equal(bad.headers.get('Content-Range'), 'bytes */300', range);
    mediaHeadersOk(bad, '416');
  }
  const head = await req(MP4, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), '300');
  mediaHeadersOk(head, 'HEAD');
  assert.equal((await bytes(head)).length, 0);
  const headRange = await req(MP4, { method: 'HEAD', headers: { Range: 'bytes=10-19' } });
  assert.equal(headRange.status, 200);
  assert.equal(headRange.headers.get('Content-Range'), null);
  assert.equal(headRange.headers.get('Content-Length'), '300');
  assert.equal((await bytes(headRange)).length, 0);
  const headBadRange = await req(MP4, { method: 'HEAD', headers: { Range: 'bytes=999-1000' } });
  assert.equal(headBadRange.status, 200);
  assert.equal(headBadRange.headers.get('Content-Range'), null);
  assert.equal(headBadRange.headers.get('Content-Length'), '300');
  assert.equal((await bytes(headBadRange)).length, 0);
  const nm = await req(MP4, { headers: { 'If-None-Match': MP4_ETAG, Range: 'bytes=0-1' } });
  assert.equal(nm.status, 304);
  assert.equal(nm.headers.get('ETag'), MP4_ETAG);
  mediaHeadersOk(nm, '304');
  assert.equal((await bytes(nm)).length, 0);
  const stale = await req(MP4, { headers: { Range: 'bytes=0-1', 'If-Range': '"old"' } });
  assert.equal(stale.status, 200, 'If-Range mismatch sends the whole file');
  assert.equal(stale.headers.get('Content-Range'), null);
  assert.deepEqual(await bytes(stale), MP4_BYTES);
  const dated = await req(MP4, { headers: { Range: 'bytes=0-1', 'If-Range': 'Mon, 19 Oct 2026 00:00:00 GMT' } });
  assert.equal(dated.status, 200, 'If-Range dates are not validated: whole file');
  const fresh = await req(MP4, { headers: { Range: 'bytes=0-1', 'If-Range': MP4_ETAG } });
  assert.equal(fresh.status, 206, 'If-Range match keeps the range');
  assert.deepEqual([...await bytes(fresh)], [0, 1]);
});

const FILM = '/guide/film/what-remains-test-0123abcd.mp4';
const FILM_BYTES = new Uint8Array(500).map((_, i) => (i * 7) & 255);
objects.set('landscape/guide/film/what-remains-test-0123abcd.mp4', FILM_BYTES);
await check('guide film: from R2 with ranges, immutable, never from static assets', async () => {
  assetRequests.length = 0;
  const whole = await req(FILM);
  assert.equal(whole.status, 200);
  securityHeadersOk(whole, 'film 200');
  assert.equal(whole.headers.get('Content-Type'), 'video/mp4');
  assert.equal(whole.headers.get('Content-Length'), '500');
  assert.equal(whole.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(whole.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.deepEqual(await bytes(whole), FILM_BYTES);
  for (const [range, a, b] of [['bytes=0-1', 0, 1], ['bytes=100-', 100, 499], ['bytes=-20', 480, 499], ['bytes=450-999', 450, 499]]) {
    const res = await req(FILM, { headers: { Range: range } });
    assert.equal(res.status, 206, range);
    assert.equal(res.headers.get('Content-Range'), 'bytes ' + a + '-' + b + '/500', range);
    assert.equal(res.headers.get('Content-Length'), String(b - a + 1), range);
    assert.deepEqual(await bytes(res), FILM_BYTES.slice(a, b + 1), range);
  }
  assert.equal((await req(FILM, { headers: { Range: 'bytes=500-' } })).status, 416);
  const head = await req(FILM, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), '500');
  assert.equal((await bytes(head)).length, 0);
  assert.equal((await req(FILM, { headers: { 'If-None-Match': whole.headers.get('ETag') } })).status, 304);
  assert.equal((await req('/guide/film/missing-0000.mp4')).status, 404);
  assert.equal(assetRequests.length, 0, 'the film never comes from static assets');
  // Other names under /guide/film/ are not R2 keys: they reach the (absent) static assets.
  for (const path of ['/guide/film/Upper.mp4', '/guide/film/a/b.mp4', '/guide/film/x.webm']) {
    assert.equal((await req(path)).status, 404, path);
  }
});

// Owner data in both release states: the same Worker source, loaded from a temporary copy
// whose release.js overrides owners and retainedOwnersIds (and types) of the real release.
async function workerWith(owners, retainedOwnersIds, types = null) {
  const src = new URL('../cloudflare/utxo-landscape-worker/src/', import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), 'landscape-worker-check-'));
  writeFileSync(join(dir, 'release.js'), 'import { RELEASE as REAL } from ' + JSON.stringify(new URL('release.js', src).href) + ';\n' +
    'export const RELEASE = Object.freeze({ ...REAL, owners: ' + (owners ? 'Object.freeze(' + JSON.stringify(owners) + ')' : 'null') +
    ', retainedOwnersIds: Object.freeze(' + JSON.stringify(retainedOwnersIds) + '), types: ' + JSON.stringify(types) + ' });\n');
  const code = readFileSync(new URL('index.js', src), 'utf8').replaceAll("from '../../", "from '" + new URL('../../', src).href)
    .replace("from './data.js'", "from '" + new URL('data.js', src).href + "'");
  writeFileSync(join(dir, 'index.js'), code);
  const loaded = (await import(pathToFileURL(join(dir, 'index.js')).href)).default;
  rmSync(dir, { recursive: true, force: true });
  return loaded;
}
const OWNERS_ID = /^o\d{1,7}-\d{8}$/;
const OWNER = 'o974310-20261102';
const OLD_OWNER = 'o972848-20261023';
const O = 'landscape/owners/' + OWNER + '/';
const LONG = new Uint8Array(40).map((_, i) => 255 - i);
objects.set(O + 'owners.json', enc.encode('{"format":"utxo-landscape-owners-1"}'));
objects.set(O + 'long.bin', LONG);
objects.set(O + 'short/0241.bin', new Uint8Array(16));
objects.set('landscape/owners/' + OLD_OWNER + '/long.bin', new Uint8Array(8));

await check('owner data: the release names a valid state', async () => {
  const o = RELEASE.owners;
  assert.ok(o === null || (Object.isFrozen(o) && OWNERS_ID.test(o.id) && Number.isInteger(o.tip) && o.tip <= RELEASE.dataset.tip), 'RELEASE.owners');
  assert.ok(Object.isFrozen(RELEASE.retainedOwnersIds));
  for (const id of RELEASE.retainedOwnersIds) assert.ok(OWNERS_ID.test(id) && id !== (o && o.id), 'retained owners id ' + id);
});

const unpublished = await workerWith(null, []);
await check('owner data unpublished: /owners/ is 404 and never reaches R2', async () => {
  const before = { ...r2 };
  for (const path of ['/owners/index.json', '/owners/' + OWNER + '/owners.json', '/owners/' + OWNER + '/long.bin', '/owners/']) {
    for (const method of ['GET', 'HEAD']) {
      const res = await req(path, { method }, unpublished);
      assert.equal(res.status, 404, method + ' ' + path);
      assert.equal(res.headers.get('Cache-Control'), 'no-store', path);
      securityHeadersOk(res, path);
    }
  }
  assert.deepEqual(r2, before);
  assert.equal((await req('/dataset/index.json', {}, unpublished)).status, 200, 'the dataset is unaffected');
});

const published = await workerWith({ id: OWNER, tip: 974310 }, [OLD_OWNER]);
await check('owner data published: the index, then files like the dataset', async () => {
  const ix = await req('/owners/index.json', {}, published);
  assert.equal(ix.status, 200);
  assert.equal(ix.headers.get('Content-Type'), 'application/json');
  assert.equal(ix.headers.get('Cache-Control'), 'no-store');
  securityHeadersOk(ix, 'owners index');
  assert.deepEqual(await ix.json(), { id: OWNER, url: '/owners/' + OWNER + '/', tip: 974310 });
  const meta = await req('/owners/' + OWNER + '/owners.json', {}, published);
  assert.equal(meta.status, 200);
  assert.equal(meta.headers.get('Content-Type'), 'application/json');
  assert.equal(meta.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.equal(meta.headers.get('ETag'), etagOf(O + 'owners.json'));
  assert.equal(meta.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(meta.headers.get('Cross-Origin-Resource-Policy'), 'cross-origin');
  securityHeadersOk(meta, 'owners.json');
  assert.equal(await meta.text(), '{"format":"utxo-landscape-owners-1"}');
  const part = await req('/owners/' + OWNER + '/long.bin', { headers: { Range: 'bytes=4-7' } }, published);
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('Content-Type'), 'application/octet-stream');
  assert.equal(part.headers.get('Content-Range'), 'bytes 4-7/40');
  assert.deepEqual([...await bytes(part)], [251, 250, 249, 248]);
  const before = { ...r2 };
  const again = await req('/owners/' + OWNER + '/long.bin', { headers: { Range: 'bytes=4-7' } }, published);
  assert.deepEqual([...await bytes(again)], [251, 250, 249, 248]);
  assert.deepEqual(r2, before, 'a cached owner range needs no R2 call');
  assert.equal((await req('/owners/' + OWNER + '/long.bin', { headers: { 'If-None-Match': etagOf(O + 'long.bin') } }, published)).status, 304);
  assert.equal((await req('/owners/' + OWNER + '/long.bin', { headers: { Range: 'bytes=40-' } }, published)).status, 416);
  const head = await req('/owners/' + OWNER + '/short/0241.bin', { method: 'HEAD' }, published);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), '16');
  assert.equal((await bytes(head)).length, 0);
  assert.equal((await req('/owners/' + OLD_OWNER + '/long.bin', {}, published)).status, 200, 'a retained owners id stays servable');
  assert.equal((await req('/owners/' + OWNER + '/short/0242.bin', {}, published)).status, 404, 'an allowed name missing from R2');
});

await check('owner allowlist: unknown ids, files and traversal never reach R2', async () => {
  const before = { ...r2 };
  const dir = '/owners/' + OWNER + '/';
  for (const path of [dir + 'records.csv.gz', dir + 'extract.json', dir + 'short/241.bin', dir + 'short/0241.bin.bak', dir + 'short/',
    dir + 'long.bin/x', dir, '/owners/', '/owners/o1-20260101/long.bin', '/owners/O974310-20261102/long.bin', '/owners/' + ID + '/long.bin',
    dir + '%2e%2e/%2e%2e/' + ID + '/rows.bin', dir + '..%2f..%2f' + ID + '%2frows.bin', '/owners/index.json/x']) {
    const res = await req(path, {}, published);
    assert.equal(res.status, 404, path);
    securityHeadersOk(res, path);
  }
  assert.equal((await req('/dataset/' + OWNER + '/owners.json', {}, published)).status, 404, 'owner ids are not dataset ids');
  assert.deepEqual(r2, before);
});

// The R2 pointer landscape/current.json (src/data.js), written by scripts/landscape_node_update.py.
const NEXT_TIP = RELEASE.dataset.tip + 4000;
const NEXT = 'd' + NEXT_TIP + '-20261205';
const pointer = (serial, id = NEXT, tip = NEXT_TIP, retained = [ID]) =>
  ({ format: 'utxo-landscape-current-1', serial, updatedUtc: '2026-12-05T00:00:00Z', dataset: { id, tip }, retainedDatasetIds: retained });

await check('pointer loader: absent, valid, cached for a minute, last good kept on errors', async () => {
  let clock = 0;
  let reads = 0;
  let stored = null;
  const bucket = { async get(key) {
    assert.equal(key, POINTER_KEY);
    reads++;
    if (stored instanceof Error) throw stored;
    return stored === null ? null : { json: async () => (typeof stored === 'string' ? JSON.parse(stored) : stored) };
  } };
  const load = dataLoader(RELEASE, { now: () => clock });
  const e = { VIDEO_BUCKET: bucket };
  let d = await load(e);
  assert.deepEqual([d.dataset.id, d.serial, d.cacheTag], [ID, 0, RELEASE.version], 'no pointer: release.js');
  assert.deepEqual(d.datasetIds, [ID, ...RELEASE.retainedDatasetIds]);
  stored = pointer(1);
  clock = 59000;
  assert.equal((await load(e)).dataset.id, ID, 'read at most once a minute');
  assert.equal(reads, 1);
  clock = 60001;
  d = await load(e);
  assert.deepEqual(d.dataset, { id: NEXT, tip: NEXT_TIP });
  assert.equal(d.cacheTag, RELEASE.version + '~' + NEXT);
  assert.deepEqual(d.datasetIds, [NEXT, ID, ...RELEASE.retainedDatasetIds], 'every release.js dataset stays servable, once');
  for (const bad of ['{', { ...pointer(2), format: 'x' }, pointer(0), pointer(3, 'd1-20261205', 2), pointer(4, NEXT, NEXT_TIP, ['../x']), new Error('R2 down')]) {
    stored = bad;
    clock += 60001;
    assert.equal((await load(e)).dataset.id, NEXT, 'the last good pointer keeps serving: ' + JSON.stringify(bad && bad.message || bad).slice(0, 60));
    const n = reads;
    clock += 4000;
    await load(e);
    assert.equal(reads, n, 'no retry within 5 s');
    clock += 1001;
    await load(e);
    assert.equal(reads, n + 1, 'retried after 5 s');
  }
  const fresh = dataLoader(RELEASE, { now: () => clock });
  assert.equal((await fresh({ VIDEO_BUCKET: bucket })).dataset.id, ID, 'an error before any pointer serves release.js');
  stored = null;
  clock += 60001;
  assert.equal((await load(e)).dataset.id, ID, 'removing the pointer returns to release.js');
});

await check('pointer in the Worker: index, dataset files, cell and lookup tip follow it', async () => {
  const NP = 'landscape/' + NEXT + '/';
  objects.set(NP + 'manifest.json', enc.encode(MANIFEST));
  objects.set(NP + 'chunks.json', enc.encode(CHUNKS));
  objects.set(NP + 'rows.bin', rowsBytes);
  objects.set(POINTER_KEY, enc.encode(JSON.stringify(pointer(7))));
  try {
    const w = await workerWith(RELEASE.owners, RELEASE.retainedOwnersIds); // a fresh isolate reads the pointer
    const body = await (await req('/dataset/index.json', {}, w)).json();
    assert.equal(body.version, RELEASE.version);
    assert.deepEqual(body.current, { id: NEXT, url: '/dataset/' + NEXT + '/', tip: NEXT_TIP });
    assert.deepEqual(body.datasets.map((d) => d.id), [NEXT, ID, ...RELEASE.retainedDatasetIds]);
    for (const id of [NEXT, ID]) assert.equal((await req('/dataset/' + id + '/manifest.json', {}, w)).status, 200, id);
    assert.equal((await req('/dataset/' + NEXT + '/chunks/00001.bin', {}, w)).status, 200, 'shared chunk');
    assert.equal((await req('/dataset/d1-20261205/manifest.json', {}, w)).status, 404, 'an id neither names');
    const col = Math.ceil((RELEASE.dataset.tip + 1) / 64); // past release.js's tip, within the pointer's
    const empty = 2071;
    assert.equal((await req('/api/landscape/cell?block=1&col=' + col + '&row=' + empty)).status, 400, 'release.js tip');
    const cell = await req('/api/landscape/cell?block=1&col=' + col + '&row=' + empty, {}, w);
    assert.equal(cell.status, 200, 'pointer tip');
    assert.ok([...cacheStore.keys()].some((k) => k.includes('col=' + col) && k.endsWith('__release=' + RELEASE.version + '~' + NEXT)), 'cached under the dataset');
    assert.equal((await req('/api/landscape/cell?block=1&col=' + Math.ceil((NEXT_TIP + 1) / 64) + '&row=' + empty, {}, w)).status, 400, 'past the pointer tip');
  } finally {
    objects.delete(POINTER_KEY);
  }
});

await check('pointer in the Worker: a transaction past release.js\'s tip is dated from the pointer dataset\'s change log', async () => {
  // Block H, after release.js's tip, spends 5000 sat created in block 1000 and 900 sat created in 1700.
  const H = RELEASE.dataset.tip + 10;
  const blob = encodeBlock(H, [[-5000, 1000], [-900, 1700], [3000, H]]);
  const NP = 'landscape/' + NEXT + '/';
  objects.set(NP + 'chunks.json', enc.encode(JSON.stringify({ chunks: [
    { file: 'chunks/00001.bin', firstBlock: 0, lastBlock: H - 1, sha256: sha(chunk) },
    { file: 'chunks/00002.bin', firstBlock: H, lastBlock: NEXT_TIP, sha256: sha(blob) }] })));
  objects.set('landscape/blobs/' + sha(blob), blob);
  objects.set(POINTER_KEY, enc.encode(JSON.stringify(pointer(8))));
  const T = (c) => c.repeat(64);
  const upstream = {
    ['/tx/' + T('f')]: { status: { confirmed: true, block_height: H }, vout: [{ value: 3000 }],
      vin: [{ txid: T('1'), vout: 0, prevout: { value: 5000 } }, { txid: T('2'), vout: 1, prevout: { value: 900 } }] },
    ['/tx/' + T('f') + '/outspends']: [{ spent: false }],
  };
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    const path = String(u).replace('https://mempool.space/api', '');
    calls.push(path);
    return path in upstream ? Response.json(upstream[path]) : new Response('not found', { status: 404 });
  };
  try {
    const w = await workerWith(RELEASE.owners, RELEASE.retainedOwnersIds); // a fresh isolate reads the pointer
    const res = await req('/api/landscape/tx?txid=' + T('f'), { headers: { 'CF-Connecting-IP': '203.0.113.30' } }, w);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).inputs.map((i) => i.height), [1000, 1700], 'the change log dates both inputs');
    assert.deepEqual(calls.sort(), ['/tx/' + T('f'), '/tx/' + T('f') + '/outspends'], 'no input is looked up one by one');
  } finally {
    globalThis.fetch = realFetch;
    objects.delete(POINTER_KEY);
  }
});

await check('pointer loader: refresh re-reads a cached pointer, at most every 5 s', async () => {
  let clock = 0;
  let reads = 0;
  let stored = pointer(1);
  const e = { VIDEO_BUCKET: { async get() { reads++; return { json: async () => stored }; } } };
  const load = dataLoader(RELEASE, { now: () => clock });
  assert.equal((await load(e)).dataset.id, NEXT);
  stored = pointer(2, 'd' + (NEXT_TIP + 7) + '-20261210', NEXT_TIP + 7, [NEXT]);
  clock = 4999;
  assert.equal((await load(e, { refresh: true })).dataset.id, NEXT, 'no re-read within 5 s of the last');
  assert.equal((await load(e)).dataset.id, NEXT, 'a plain load keeps the cache');
  clock = 5000;
  assert.equal((await load(e, { refresh: true })).dataset.id, 'd' + (NEXT_TIP + 7) + '-20261210', 'refresh re-reads within the minute');
  assert.equal(reads, 2);
});

await check('pointer in the Worker: an instance holding the previous pointer serves a newly named dataset at once', async () => {
  // December 10: one instance's index named the new dataset while another, which had read the pointer
  // seconds before the release, answered 404 for its manifest.
  const LATER = 'd' + (NEXT_TIP + 100) + '-20261210';
  objects.set('landscape/' + LATER + '/manifest.json', enc.encode(MANIFEST));
  objects.set(POINTER_KEY, enc.encode(JSON.stringify(pointer(9))));
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    const w = await workerWith(RELEASE.owners, RELEASE.retainedOwnersIds);
    assert.equal((await (await req('/dataset/index.json', {}, w)).json()).current.id, NEXT);
    objects.set(POINTER_KEY, enc.encode(JSON.stringify(pointer(10, LATER, NEXT_TIP + 100, [NEXT, ID]))));
    t += 6000; // well within the minute the pointer is cached
    assert.equal((await req('/dataset/' + LATER + '/manifest.json', {}, w)).status, 200, 'the new dataset, before the cache expires');
    assert.equal((await (await req('/dataset/index.json', {}, w)).json()).current.id, LATER, 'and its index names it');
    assert.equal((await req('/dataset/' + NEXT + '/manifest.json', {}, w)).status, 200, 'the previous one stays servable');
    const before = r2.gets;
    t += 1000;
    assert.equal((await req('/dataset/d1-20261210/manifest.json', {}, w)).status, 404);
    assert.equal(r2.gets, before, 'an unknown id within 5 s of a read reads nothing');
    t += 5000;
    assert.equal((await req('/dataset/d1-20261210/manifest.json', {}, w)).status, 404);
    assert.equal(r2.gets, before + 1, 'after 5 s, one pointer read');
  } finally {
    Date.now = realNow;
    objects.delete(POINTER_KEY);
    objects.delete('landscape/' + LATER + '/manifest.json');
  }
});

await check('type data: null in the release is 404; published, it is served from landscape/types/', async () => {
  const t = RELEASE.types;
  assert.ok(t === null || (Object.isFrozen(t) && OWNERS_ID.test(t.id) && Number.isInteger(t.tip) && t.tip <= RELEASE.dataset.tip), 'RELEASE.types');
  for (const id of RELEASE.retainedTypesIds) assert.ok(OWNERS_ID.test(id) && id !== (t && t.id), 'retained types id ' + id);
  assert.equal((await req('/types/index.json', {}, unpublished)).status, 404);
  assert.equal((await req('/types/' + OWNER + '/long.bin', {}, unpublished)).status, 404);
  objects.set('landscape/types/' + OWNER + '/long.bin', new Uint8Array(12));
  const typed = await workerWith(null, [], { id: OWNER, tip: 974310 });
  assert.deepEqual(await (await req('/types/index.json', {}, typed)).json(), { id: OWNER, url: '/types/' + OWNER + '/', tip: 974310 });
  const long = await req('/types/' + OWNER + '/long.bin', {}, typed);
  assert.equal(long.status, 200);
  assert.equal((await bytes(long)).length, 12);
  assert.equal((await req('/owners/' + OWNER + '/long.bin', {}, typed)).status, 404, 'a types id is not an owners id');
  assert.equal((await req('/types/' + OWNER + '/extract.json', {}, typed)).status, 404);
});

console.log(passed + ' checks passed');
