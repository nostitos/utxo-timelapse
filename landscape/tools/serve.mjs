#!/usr/bin/env node
// Local static server for the UTXO landscape (landscape/SPEC.md §5). Node 20, no dependencies.
//
//   node landscape/tools/serve.mjs --data "/Volumes/4T Data/buv_render/landscape_972052" \
//     [--owners "/Volumes/4T Data/buv_owners/o974310-20261104"] [--port 12990] [--host 127.0.0.1] \
//     [--node http://192.168.8.234:3006/api [--core http://192.168.8.234:8332] [--electrum tcp://192.168.8.234:50002]] \
//     [--web landscape/web] [--log]
//
// Serves the web app at / and the dataset directory at /dataset/ with single-range Range
// support (including open and suffix ranges, 416 when unsatisfiable), HEAD, MIME types,
// path-traversal protection, COOP/COEP (cross-origin isolation for the worker), immutable
// caching for /dataset/ binaries and no-cache for app files and JSON entry points.
// --owners serves owner data (docs/landscape-owners.md) the same way: /owners/index.json names
// it, as the online Worker does, and /owners/<id>/ holds owners.json, long.bin and short/NNNN.bin.
// --types serves type data (docs/landscape-types.md), the same files, at /types/.
// --node names a Bitcoin node's Mempool API on the local network: transaction lookups
// (/api/landscape/tx and /txid) are then answered here, by the online Worker's own code asking
// that node directly, with no Cloudflare in between and none of its limits. The node's own
// Bitcoin Core (REST) and Electrum server name the spenders and answer large transactions
// (tools/node-direct.mjs), and mempool.space is never asked; --core and --electrum
// say where they are when not on the Mempool's host at ports 8332 and 50002 (tcp://; ssl:// for a TLS port). The rest of
// /api/landscape/ is passed on to bitcoinlandscape.com.
// (/data/ is an ordinary app path: landscape/web/data/ holds the shared JS modules.)
import { createServer } from 'node:http';
import { createReadStream, readFileSync } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import { resolve, sep, extname, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.cube': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.hdr': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.vtt': 'text/vtt; charset=utf-8',
});

const DEFAULT_WEB = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');
export const DATASET_PREFIX = '/dataset';
export const OWNERS_PREFIX = '/owners';
export const TYPES_PREFIX = '/types';
const OWNERS_ID = /^o\d{1,7}-\d{8}$/;
const OWNERS_FILE = /^(?:owners\.json|long\.bin|short\/\d{4}\.bin)$/;

/** The <prefix>/index.json of an owner or type directory; throws unless DIR/owners.json is owner data. */
function ownersIndex(dir, prefix) {
  const meta = JSON.parse(readFileSync(join(dir, 'owners.json'), 'utf8'));
  if (meta.format !== 'utxo-landscape-owners-1') throw new Error('owners.json: format ' + JSON.stringify(meta.format) + ' is not utxo-landscape-owners-1');
  if (typeof meta.id !== 'string' || !OWNERS_ID.test(meta.id)) throw new Error('owners.json: id ' + JSON.stringify(meta.id) + ' is not o<tip>-<yyyymmdd>');
  if (!Number.isInteger(meta.tip) || meta.tip < 0) throw new Error('owners.json: tip ' + JSON.stringify(meta.tip) + ' is not a block height');
  return { id: meta.id, url: prefix + '/' + meta.id + '/', tip: meta.tip };
}

/**
 * Parses a Range header against a file size.
 * @returns {null | 'unsatisfiable' | {start:number, end:number}} null = ignore (serve 200)
 */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^\s*bytes\s*=\s*([^,]*)$/i.exec(header);
  if (!m) return null; // multi-range or other units: ignore and serve the whole body
  const spec = m[1].trim();
  const parts = /^(\d*)\s*-\s*(\d*)$/.exec(spec);
  if (!parts || (parts[1] === '' && parts[2] === '')) return null;
  let start;
  let end;
  if (parts[1] === '') {
    const suffix = Number(parts[2]);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(parts[1]);
    end = parts[2] === '' ? size - 1 : Math.min(Number(parts[2]), size - 1);
    if (parts[2] !== '' && Number(parts[2]) < start) return null; // invalid: ignore
  }
  if (start >= size || size === 0) return 'unsatisfiable';
  return { start, end };
}

// /api/landscape/ (a cell's history, transaction lookups) is answered by the public site, so a
// local run needs no native explorer; ?explorer=URL in the page's address still picks one.
const ONLINE = 'https://bitcoinlandscape.com';
const LOOKUP_CACHE = 20000; // answers kept in memory

/**
 * Transaction lookups answered here: the online Worker's code (cloudflare/utxo-video-worker/src/
 * bitcoin.js) with the node's Mempool API as env.MEMPOOL_API, reached directly, and the dataset
 * directory standing in for the R2 bucket that holds the change chunks. Returns
 * async (url) => {status, text} | null (not a lookup).
 */
function localLookups(node, dataRoot, core, electrum) {
  const manifest = JSON.parse(readFileSync(join(dataRoot, 'manifest.json'), 'utf8'));
  const code = import('../../cloudflare/utxo-video-worker/src/bitcoin.js');
  const direct = import('./node-direct.mjs').then((m) => m.nodeDirect({ core, electrum, tip: manifest.tip,
    spendsAt: async (height) => (await code).spendsIn(env, height) }));
  let chunks = null; // chunks.json, read once
  const env = {
    MEMPOOL_API: node,
    NO_PUBLIC: true, // the node answers everything; mempool.space is not told which transactions are looked at
    OUTSPENDS: async (txid) => (await direct).outspends(txid),
    BIG_TX: async (txid) => (await direct).bigTx(txid),
    HEIGHT_OF: async (hash) => (await direct).heightOf(hash),
    TX_LOOKUP_LIMIT: '100000', // no plan's subrequest cap here: every input the change log cannot date is looked up
    VIDEO_BUCKET: { get: async (key) => {
      chunks ??= JSON.parse(readFileSync(join(dataRoot, 'chunks.json'), 'utf8'));
      if (key.endsWith('/chunks.json')) return { json: async () => chunks };
      const chunk = chunks.chunks.find((c) => c.sha256 === key.slice(key.lastIndexOf('/') + 1));
      if (!chunk || !/^chunks\/\d+\.bin$/.test(chunk.file)) return null;
      const bytes = readFileSync(join(dataRoot, chunk.file));
      return { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    } },
  };
  const cache = new Map();
  const keep = (key, text) => {
    cache.set(key, text);
    if (cache.size > LOOKUP_CACHE) cache.delete(cache.keys().next().value);
  };
  const lookup = async (url) => {
    const { txQuery, txResponse, txidResponse } = await code;
    if (url.pathname === '/api/landscape/txid') {
      const key = 'txid:' + url.searchParams.get('height') + ':' + url.searchParams.get('satoshi');
      if (cache.has(key)) return { status: 200, text: cache.get(key) };
      const res = await txidResponse(url, manifest.tip, env);
      const text = await res.text();
      if (res.ok) keep(key, text);
      return { status: res.status, text };
    }
    // The spender of one output: what a hop forward needs, without the rest of the transaction's spenders.
    if (url.pathname === '/api/landscape/spender') {
      const [txid, vout] = [url.searchParams.get('txid') || '', url.searchParams.get('vout') || ''];
      if (!/^[0-9a-f]{64}$/.test(txid) || !/^\d{1,6}$/.test(vout)) return { status: 400, text: JSON.stringify({ error: 'txid must be 64 lowercase hex characters; vout must be a non-negative integer' }) };
      const key = 'sp:' + txid + ':' + vout;
      if (!cache.has(key)) {
        const s = await (await direct).spender(txid, Number(vout));
        keep(key, JSON.stringify({ txid, vout: Number(vout), spent: s.spent ? { txid: s.txid, height: s.status.block_height } : null }));
      }
      return { status: 200, text: cache.get(key) };
    }
    if (url.pathname !== '/api/landscape/tx') return null;
    const q = txQuery(url);
    if (q.error) return { status: 400, text: JSON.stringify({ error: q.error }) };
    const partial = url.searchParams.get('spends') === '0';
    // A whole answer serves a lookup without the spenders too.
    const known = cache.get('tx:' + q.txid) ?? (partial ? cache.get('tx0:' + q.txid) : undefined);
    if (known) return { status: 200, text: known };
    const res = await txResponse(env, q, { tip: manifest.tip, latest: 'the latest block of this landscape', spends: !partial });
    const text = await res.text();
    if (res.ok) keep((partial ? 'tx0:' : 'tx:') + q.txid, text);
    return { status: res.status, text };
  };
  lookup.close = () => direct.then((d) => d.close(), () => {});
  return lookup;
}

function within(root, p) {
  return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Creates (but does not start) the server. Options: {web, data, owners, types, log}. Throws when
 * 'owners' or 'types' is not an owner directory.
 * @returns {import('node:http').Server}
 */
export function createLandscapeServer({ web = DEFAULT_WEB, data = null, owners = null, types = null, node = null, core = null, electrum = null, log = false } = {}) {
  const webRoot = resolve(web);
  const dataRoot = data ? resolve(data) : null;
  // Bitcoin Core and the Electrum server are on the Mempool's host unless said otherwise (an Umbrel's ports).
  const nodeHost = node ? new URL(node).hostname : null;
  const lookups = node && dataRoot
    ? localLookups(String(node).replace(/\/+$/, ''), dataRoot, core || 'http://' + nodeHost + ':8332', electrum || 'tcp://' + nodeHost + ':50002') : null;
  const highlights = [[OWNERS_PREFIX, owners, '--owners'], [TYPES_PREFIX, types, '--types']].map(([prefix, dir, flag]) => {
    const root = dir ? resolve(dir) : null;
    return { prefix, flag, root, index: root ? ownersIndex(root, prefix) : null };
  });
  const realRoots = new Map();
  async function realRoot(root) {
    if (!realRoots.has(root)) realRoots.set(root, await realpath(root).catch(() => root));
    return realRoots.get(root);
  }

  async function handle(req, res) {
    const headers = {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    };
    const send = (status, body, extra = {}) => {
      const text = body === undefined ? '' : String(body);
      res.writeHead(status, { ...headers, 'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', ...extra });
      res.end(req.method === 'HEAD' ? undefined : text);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'method not allowed', { Allow: 'GET, HEAD' });

    let pathname;
    try {
      const url = new URL(req.url, 'http://localhost');
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return send(400, 'bad request');
    }
    if (pathname.includes('\0') || pathname.includes('\\')) return send(400, 'bad path');
    if (pathname.split('/').some((seg) => seg === '..')) return send(403, 'forbidden');
    if (pathname === '/explorer/' || pathname === '/explorer.html') {
      return send(302, 'moved', { Location: '/explorer' + new URL(req.url, 'http://localhost').search });
    }
    if (pathname.startsWith('/api/landscape/')) {
      const url = new URL(req.url, 'http://localhost');
      if (lookups) {
        try {
          const own = await lookups(url);
          if (own) return send(own.status, own.text, { 'Content-Type': MIME['.json'] });
        } catch (err) {
          return send(502, JSON.stringify({ error: 'The lookup failed here: ' + (err?.message || err) }), { 'Content-Type': MIME['.json'] });
        }
      }
      try {
        const r = await fetch(ONLINE + url.pathname + url.search, { signal: AbortSignal.timeout(30000) });
        return send(r.status, await r.text(), { 'Content-Type': r.headers.get('content-type') || MIME['.json'],
          ...(r.headers.get('retry-after') ? { 'Retry-After': r.headers.get('retry-after') } : {}) });
      } catch {
        return send(502, JSON.stringify({ error: 'bitcoinlandscape.com did not answer' }), { 'Content-Type': MIME['.json'] });
      }
    }

    let root = webRoot;
    let rel = pathname;
    if (pathname === '/explorer') rel = '/index.html';
    let isData = false;
    if (pathname === DATASET_PREFIX || pathname.startsWith(DATASET_PREFIX + '/')) {
      if (!dataRoot) return send(404, 'no dataset directory configured (--data)');
      root = dataRoot;
      rel = pathname.slice(DATASET_PREFIX.length) || '/';
      isData = true;
    }
    const lit = highlights.find((h) => pathname === h.prefix || pathname.startsWith(h.prefix + '/'));
    if (lit) {
      const index = lit.index;
      if (!index) return send(404, 'no directory configured (' + lit.flag + ')');
      if (pathname === lit.prefix + '/index.json') {
        return send(200, JSON.stringify(index), { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
      }
      const name = pathname.slice(index.url.length);
      if (!pathname.startsWith(index.url) || !OWNERS_FILE.test(name)) return send(404, 'not found');
      root = lit.root;
      rel = '/' + name;
      isData = true;
    }
    let file = resolve(root, '.' + rel);
    if (!within(root, file)) return send(403, 'forbidden');

    let st;
    try {
      st = await stat(file);
      if (st.isDirectory()) {
        if (!pathname.endsWith('/')) {
          return send(301, 'moved', { Location: pathname + '/' });
        }
        if (isData) return send(404, 'not found');
        file = join(file, 'index.html');
        st = await stat(file);
      }
      if (!st.isFile()) return send(404, 'not found');
      const real = await realpath(file);
      if (!within(await realRoot(root), real)) return send(403, 'forbidden');
    } catch {
      return send(404, 'not found');
    }

    const ext = extname(file).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const etag = 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
    const entryJson = isData && ext === '.json';
    const cache = isData && !entryJson ? 'public, max-age=31536000, immutable' : 'no-cache';
    Object.assign(headers, {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cache,
      'Last-Modified': st.mtime.toUTCString(),
      ETag: etag,
    });

    const inm = req.headers['if-none-match'];
    if (inm && inm.split(',').map((s) => s.trim()).includes(etag) && !req.headers.range) {
      res.writeHead(304, headers);
      return res.end();
    }

    const range = parseRange(req.headers.range, st.size);
    if (range === 'unsatisfiable') {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + st.size, 'Content-Length': 0 });
      return res.end();
    }
    let status = 200;
    let start = 0;
    let end = st.size - 1;
    if (range) {
      status = 206;
      ({ start, end } = range);
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
    }
    headers['Content-Length'] = st.size === 0 ? 0 : end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || st.size === 0) return res.end();
    const stream = createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  const server = createServer((req, res) => {
    const t0 = log ? performance.now() : 0;
    if (log) res.on('finish', () => console.log(req.method + ' ' + req.url + ' ' + res.statusCode + ' ' + (performance.now() - t0).toFixed(1) + 'ms' + (req.headers.range ? ' ' + req.headers.range : '')));
    handle(req, res).catch((err) => {
      if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('internal error'); }
      else res.destroy();
      console.error(err);
    });
  });
  server.keepAliveTimeout = 30000;
  if (lookups) server.on('close', () => lookups.close());
  return server;
}

function parseArgs(argv) {
  const o = { port: 12990, host: '127.0.0.1', data: null, owners: null, types: null, node: null, core: null, electrum: null, web: DEFAULT_WEB, log: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(0, eq) : a;
    const val = () => (eq > 0 ? a.slice(eq + 1) : argv[++i]);
    switch (key) {
      case '--port': o.port = Number(val()); break;
      case '--host': o.host = val(); break;
      case '--data': o.data = val(); break;
      case '--owners': o.owners = val(); break;
      case '--types': o.types = val(); break;
      case '--node': o.node = val(); break;
      case '--core': o.core = val(); break;
      case '--electrum': o.electrum = val(); break;
      case '--web': o.web = val(); break;
      case '--log': o.log = true; break;
      case '--help': case '-h':
        console.log('usage: node landscape/tools/serve.mjs --data DIR [--owners DIR] [--types DIR] [--node URL [--core URL] [--electrum tcp://HOST:PORT]] [--port 12990] [--host 127.0.0.1] [--web DIR] [--log]');
        process.exit(0);
        break;
      default: throw new Error('unknown argument ' + a);
    }
  }
  if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535) throw new Error('bad --port');
  if (o.node && !/^https?:\/\/\S+$/.test(o.node)) throw new Error('--node must be an http(s) URL, such as http://192.168.8.234:3006/api');
  if (o.node && !o.data) throw new Error('--node needs --data: the change chunks date the inputs');
  return o;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.data) {
    try {
      const st = await stat(opts.data);
      if (!st.isDirectory()) throw new Error('not a directory');
    } catch (err) {
      console.error('--data ' + opts.data + ': ' + err.message);
      process.exit(2);
    }
  }
  let server;
  try {
    server = createLandscapeServer(opts);
  } catch (err) {
    console.error('--owners or --types: ' + err.message);
    process.exit(2);
  }
  server.listen(opts.port, opts.host, () => {
    const addr = server.address();
    console.log('UTXO landscape: http://' + opts.host + ':' + addr.port + '/  web=' + resolve(opts.web) + (opts.data ? '  /dataset/=' + resolve(opts.data) : '  (no --data, /dataset/ is 404)') +
      (opts.owners ? '  /owners/=' + resolve(opts.owners) : '') + (opts.types ? '  /types/=' + resolve(opts.types) : '') + (opts.node ? '  transaction lookups=' + opts.node : ''));
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
