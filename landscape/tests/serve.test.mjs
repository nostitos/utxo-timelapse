// Tests for landscape/tools/serve.mjs (owner: js_replay).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, createServer } from 'node:http';
import { createLandscapeServer, parseRange } from '../tools/serve.mjs';

const base = mkdtempSync(join(tmpdir(), 'landscape-serve-test-'));
const web = join(base, 'web');
const data = join(base, 'data');
mkdirSync(join(web, 'sub'), { recursive: true });
mkdirSync(join(web, 'data'), { recursive: true });
writeFileSync(join(web, 'data', 'grid.js'), 'export const TILE = 256;');
mkdirSync(join(data, 'snapshots'), { recursive: true });
writeFileSync(join(web, 'index.html'), '<!doctype html><title>x</title>');
writeFileSync(join(web, 'app.mjs'), 'export const a = 1;');
writeFileSync(join(web, 'sub', 'style.css'), 'body{}');
writeFileSync(join(web, 'font.woff2'), 'w');
writeFileSync(join(web, 'lut.cube'), 'LUT_3D_SIZE 2');
writeFileSync(join(base, 'secret.txt'), 'secret');
symlinkSync(join(base, 'secret.txt'), join(web, 'link.txt'));
const blob = Buffer.alloc(1000);
for (let i = 0; i < blob.length; i++) blob[i] = i & 255;
writeFileSync(join(data, 'snapshots', '0000000.bin'), blob);
writeFileSync(join(data, 'manifest.json'), '{"format":"utxo-landscape-1"}');
writeFileSync(join(data, 'empty.bin'), '');
const owners = join(base, 'owners');
const OWNERS_ID = 'o100-20261102';
mkdirSync(join(owners, 'short'), { recursive: true });
writeFileSync(join(owners, 'owners.json'), JSON.stringify({ format: 'utxo-landscape-owners-1', id: OWNERS_ID, tip: 100 }));
writeFileSync(join(owners, 'long.bin'), blob.subarray(0, 300));
writeFileSync(join(owners, 'short', '0000.bin'), blob.subarray(0, 20));
writeFileSync(join(owners, 'records.csv'), 'build input, never served');
symlinkSync(join(base, 'secret.txt'), join(owners, 'short', '0001.bin'));

const server = createLandscapeServer({ web, data, owners });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
test.after(() => { server.close(); rmSync(base, { recursive: true, force: true }); });

function raw(path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('parseRange variants', () => {
  assert.equal(parseRange(undefined, 10), null);
  assert.deepEqual(parseRange('bytes=0-3', 10), { start: 0, end: 3 });
  assert.deepEqual(parseRange('bytes=5-', 10), { start: 5, end: 9 });
  assert.deepEqual(parseRange('bytes=-4', 10), { start: 6, end: 9 });
  assert.deepEqual(parseRange('bytes=-40', 10), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=8-100', 10), { start: 8, end: 9 });
  assert.equal(parseRange('bytes=10-', 10), 'unsatisfiable');
  assert.equal(parseRange('bytes=-0', 10), 'unsatisfiable');
  assert.equal(parseRange('bytes=0-1,4-5', 10), null);
  assert.equal(parseRange('items=0-1', 10), null);
  assert.equal(parseRange('bytes=5-2', 10), null);
});

test('app files: index, MIME, no-cache, isolation headers', async () => {
  const r = await raw('/');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /text\/html/);
  assert.equal(r.headers['cache-control'], 'no-cache');
  assert.equal(r.headers['cross-origin-opener-policy'], 'same-origin');
  assert.equal(r.headers['cross-origin-embedder-policy'], 'require-corp');
  assert.match((await raw('/app.mjs')).headers['content-type'], /text\/javascript/);
  assert.match((await raw('/sub/style.css')).headers['content-type'], /text\/css/);
  assert.equal((await raw('/font.woff2')).headers['content-type'], 'font/woff2');
  assert.match((await raw('/lut.cube')).headers['content-type'], /text\/plain/);
  const redirect = await raw('/sub');
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.location, '/sub/');
  assert.equal((await raw('/missing.js')).status, 404);
  assert.equal((await raw('/app.mjs', { method: 'POST' })).status, 405);
  // /data/ is an ordinary app path (shared JS modules), never the dataset.
  const mod = await raw('/data/grid.js');
  assert.equal(mod.status, 200);
  assert.match(mod.headers['content-type'], /text\/javascript/);
  assert.equal(mod.headers['cache-control'], 'no-cache');
  assert.equal((await raw('/data/manifest.json')).status, 404);
});

test('explicit explorer entry keeps root-relative assets and query options working', async () => {
  const app = await raw('/explorer?startup=high');
  assert.equal(app.status, 200);
  assert.match(app.headers['content-type'], /text\/html/);
  assert.match(app.body.toString(), /<title>x/);
  for (const path of ['/explorer/', '/explorer.html']) {
    const redirect = await raw(path + '?webgl=1');
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.location, '/explorer?webgl=1');
  }
});

test('data files: ranges, HEAD, caching', async () => {
  const full = await raw('/dataset/snapshots/0000000.bin');
  assert.equal(full.status, 200);
  assert.equal(full.headers['content-type'], 'application/octet-stream');
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.match(full.headers['cache-control'], /immutable/);
  assert.equal(full.body.length, 1000);
  const part = await raw('/dataset/snapshots/0000000.bin', { headers: { Range: 'bytes=100-199' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], 'bytes 100-199/1000');
  assert.equal(part.headers['content-length'], '100');
  assert.deepEqual([...part.body], [...blob.subarray(100, 200)]);
  const open = await raw('/dataset/snapshots/0000000.bin', { headers: { Range: 'bytes=990-' } });
  assert.equal(open.status, 206);
  assert.deepEqual([...open.body], [...blob.subarray(990)]);
  const suffix = await raw('/dataset/snapshots/0000000.bin', { headers: { Range: 'bytes=-5' } });
  assert.equal(suffix.headers['content-range'], 'bytes 995-999/1000');
  assert.equal(suffix.body.length, 5);
  const bad = await raw('/dataset/snapshots/0000000.bin', { headers: { Range: 'bytes=1000-' } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers['content-range'], 'bytes */1000');
  const multi = await raw('/dataset/snapshots/0000000.bin', { headers: { Range: 'bytes=0-1,5-6' } });
  assert.equal(multi.status, 200);
  assert.equal(multi.body.length, 1000);
  const head = await raw('/dataset/snapshots/0000000.bin', { method: 'HEAD', headers: { Range: 'bytes=0-9' } });
  assert.equal(head.status, 206);
  assert.equal(head.headers['content-length'], '10');
  assert.equal(head.body.length, 0);
  const manifest = await raw('/dataset/manifest.json');
  assert.match(manifest.headers['content-type'], /application\/json/);
  assert.equal(manifest.headers['cache-control'], 'no-cache');
  const empty = await raw('/dataset/empty.bin');
  assert.equal(empty.status, 200);
  assert.equal(empty.body.length, 0);
  const cond = await raw('/dataset/snapshots/0000000.bin', { headers: { 'If-None-Match': full.headers.etag } });
  assert.equal(cond.status, 304);
  assert.equal((await raw('/dataset/')).status, 404);
  assert.equal((await raw('/dataset/missing.bin')).status, 404);
});

test('path traversal and symlink escapes are refused', async () => {
  for (const p of ['/../secret.txt', '/dataset/../../secret.txt', '/dataset/..%2F..%2Fsecret.txt', '/%2e%2e/secret.txt',
    '/sub/..%2f..%2fsecret.txt', '/dataset/%2e%2e/%2e%2e/secret.txt', '/..%5csecret.txt']) {
    const r = await raw(p);
    assert.ok([400, 403, 404].includes(r.status), p + ' -> ' + r.status);
    assert.ok(!r.body.toString().includes('secret') || r.status !== 200, p);
  }
  assert.equal((await raw('/link.txt')).status, 403);
  assert.equal((await raw('/a%00b')).status, 400);
});

test('/api/landscape/ is answered by the public site', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (String(url).includes('col=9')) throw new TypeError('offline');
    return new Response('{"count":143}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const r = await raw('/api/landscape/cell?block=880383&col=13135&row=1191');
    assert.equal(r.status, 200);
    assert.equal(r.body.toString(), '{"count":143}');
    assert.equal(r.headers['content-type'], 'application/json');
    assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin');
    assert.deepEqual(asked, ['https://bitcoinlandscape.com/api/landscape/cell?block=880383&col=13135&row=1191']);
    const down = await raw('/api/landscape/cell?col=9');
    assert.equal(down.status, 502);
    assert.match(JSON.parse(down.body.toString()).error, /did not answer/);
    assert.equal((await raw('/api/other')).status, 404, 'only the landscape API is passed on');
  } finally {
    globalThis.fetch = real;
  }
});

test('--node: transaction lookups are answered here, by the node, and kept', async () => {
  const T = 'ab'.repeat(32);
  const asked = [];
  // A node's Mempool API with one newly mined transaction.
  const answers = {
    ['/api/tx/' + T + '/hex']: '0100000001' + '00'.repeat(32) + 'ffffffff00ffffffff0000000000',
    ['/api/tx/' + T]: JSON.stringify({ vin: [{ is_coinbase: true }], vout: [{ value: 5000000000 }], status: { confirmed: true, block_height: 10, block_hash: 'h10' } }),
    '/api/block-height/10': 'h10',
  };
  const nodeApi = createServer((req, res) => {
    asked.push(req.url);
    res.writeHead(req.url in answers ? 200 : 404);
    res.end(answers[req.url] ?? 'not found');
  });
  await new Promise((r) => nodeApi.listen(0, '127.0.0.1', r));
  const local = createLandscapeServer({ web, data, node: 'http://127.0.0.1:' + nodeApi.address().port + '/api/' });
  await new Promise((r) => local.listen(0, '127.0.0.1', r));
  try {
    const get = async (path) => {
      const r = await fetch('http://127.0.0.1:' + local.address().port + path);
      return [r.status, await r.json()];
    };
    const want = [200, { txid: T, height: 10, coinbase: true, inputs: [], outputs: [{ vout: 0, satoshi: 5000000000 }], partial: true }];
    assert.deepEqual(await get('/api/landscape/tx?txid=' + T + '&spends=0'), want);
    assert.deepEqual([...asked].sort(), Object.keys(answers).sort(), 'the node alone was asked, directly');
    assert.deepEqual(await get('/api/landscape/tx?txid=' + T + '&spends=0'), want);
    assert.equal(asked.length, 3, 'the second answer came from memory');
    assert.equal((await get('/api/landscape/tx?txid=nope'))[0], 400);
  } finally {
    local.close();
    nodeApi.close();
  }
});

test('server without --data returns 404 under /dataset/', async () => {
  const s = createLandscapeServer({ web });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  const status = (path) => new Promise((resolve) => request({ host: '127.0.0.1', port: p, path }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).end());
  assert.equal(await status('/dataset/manifest.json'), 404);
  assert.equal(await status('/owners/index.json'), 404, 'without --owners there is no owner data');
  assert.equal(await status('/owners/' + OWNERS_ID + '/long.bin'), 404);
  s.close();
});

test('owner data: the index, then its files served like the dataset', async () => {
  const ix = await raw('/owners/index.json');
  assert.equal(ix.status, 200);
  assert.match(ix.headers['content-type'], /application\/json/);
  assert.equal(ix.headers['cache-control'], 'no-cache');
  assert.equal(ix.headers['cross-origin-embedder-policy'], 'require-corp');
  assert.deepEqual(JSON.parse(ix.body), { id: OWNERS_ID, url: '/owners/' + OWNERS_ID + '/', tip: 100 });
  const head = await raw('/owners/index.json', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  const dir = '/owners/' + OWNERS_ID + '/';
  const meta = await raw(dir + 'owners.json');
  assert.equal(meta.status, 200);
  assert.match(meta.headers['content-type'], /application\/json/);
  assert.equal(meta.headers['cache-control'], 'no-cache');
  const part = await raw(dir + 'long.bin', { headers: { Range: 'bytes=10-19' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], 'bytes 10-19/300');
  assert.equal(part.headers['content-type'], 'application/octet-stream');
  assert.match(part.headers['cache-control'], /immutable/);
  assert.equal(part.headers['cross-origin-resource-policy'], 'same-origin');
  assert.deepEqual([...part.body], [...blob.subarray(10, 20)]);
  const short = await raw(dir + 'short/0000.bin');
  assert.equal(short.status, 200);
  assert.equal(short.body.length, 20);
  assert.equal((await raw(dir + 'short/0000.bin', { headers: { 'If-None-Match': short.headers.etag } })).status, 304);
  assert.equal((await raw(dir + 'long.bin', { headers: { Range: 'bytes=300-' } })).status, 416);
  for (const p of [dir + 'records.csv', dir + 'short/1.bin', dir + 'short/0002.bin', dir + 'short/', dir, '/owners/', '/owners',
    '/owners/o1-20260101/long.bin', '/owners/' + OWNERS_ID + 'x/long.bin', dir + 'long.bin.bak']) {
    assert.equal((await raw(p)).status, 404, p);
  }
  for (const p of [dir + '..%2f..%2fsecret.txt', dir + 'short/..%2f..%2f..%2fsecret.txt']) {
    const r = await raw(p);
    assert.equal(r.status, 403, p);
  }
  assert.equal((await raw(dir + 'short/0001.bin')).status, 403, 'a symlink out of the owner directory');
});

test('type data: the same files under /types/', async () => {
  assert.equal((await raw('/types/index.json')).status, 404, 'without --types there is no type data');
  const s = createLandscapeServer({ web, types: owners });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const get = (path) => new Promise((resolve) => request({ host: '127.0.0.1', port: s.address().port, path }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
  }).end());
  const ix = await get('/types/index.json');
  assert.deepEqual(JSON.parse(ix.body), { id: OWNERS_ID, url: '/types/' + OWNERS_ID + '/', tip: 100 });
  assert.equal((await get('/types/' + OWNERS_ID + '/long.bin')).body.length, 300);
  assert.equal((await get('/types/' + OWNERS_ID + '/records.csv')).status, 404);
  assert.equal((await get('/owners/index.json')).status, 404, 'type data is not owner data');
  s.close();
});

test('an owner directory must hold owner data', () => {
  const bad = join(base, 'bad-owners');
  mkdirSync(bad);
  assert.throws(() => createLandscapeServer({ web, owners: bad }), /ENOENT/);
  for (const [meta, why] of [[{ format: 'utxo-landscape-1', id: OWNERS_ID, tip: 100 }, /format/], [{ format: 'utxo-landscape-owners-1', id: 'd100-20261102', tip: 100 }, /id/],
    [{ format: 'utxo-landscape-owners-1', id: '../o100-20261102', tip: 100 }, /id/], [{ format: 'utxo-landscape-owners-1', id: OWNERS_ID, tip: '100' }, /tip/]]) {
    writeFileSync(join(bad, 'owners.json'), JSON.stringify(meta));
    assert.throws(() => createLandscapeServer({ web, owners: bad }), why);
  }
});
