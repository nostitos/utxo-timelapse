#!/usr/bin/env node
// Browser checks for the app shell (landscape/SPEC.md §8) against a running app and dataset.
// Not part of node --test: it needs the server, a dataset and optionally the native explorer.
//
//   ~/.nvm/versions/node/v22.23.2/bin/node landscape/tests/shell-browser-checks.mjs \
//     --url http://127.0.0.1:12990/ [--explorer http://127.0.0.1:12989] [--shots DIR] \
//     [--browser chrome|canary|brave] [--width 1600 --height 900 --dpr 1] [--only name,name] \
//     [--query startup=high] [--audit] [--games]
//
// Each check runs landscape/tools/browser-check.mjs with a page script, then judges the
// returned values. Prints one PASS/FAIL line per expectation and exits 1 on any failure.
// Against the online site, --explorer can stay unset: the date check then only requires a
// positive block. --query adds parameters to every page URL (for example startup=high).
// --audit (or --only settings-audit) also runs the settings audit, about 30 minutes: every
// preset-governed setting moved across its range, with the image compared, and every 'needs'
// condition broken to confirm the setting then has no effect. It writes settings-audit.json
// to --shots (or the working directory). With --query auditlog=1 the page requests
// /__audit?i=N&id=ID before each setting, so a server log shows its progress.
// --games (or --only plane,fun) also runs the plane and Stack sats checks, which a normal run
// skips. The browser is always muted (browser-check.mjs), so no check makes a sound.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const checker = resolve(here, '..', 'tools', 'browser-check.mjs');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : fallback;
};
const baseUrl = new URL(opt('url', 'http://127.0.0.1:12990/'));
// These checks exercise the app; a first visit to the bare public domain shows the welcome dialog.
if (['bitcoinlandscape.com', 'www.bitcoinlandscape.com'].includes(baseUrl.hostname) && baseUrl.pathname === '/') {
  baseUrl.pathname = '/explorer';
}
const base = baseUrl.href;
const explorer = opt('explorer', 'http://127.0.0.1:12989').replace(/\/+$/, '');
const shots = opt('shots', null);
const browser = opt('browser', 'chrome');
const width = opt('width', '1600');
const height = opt('height', '900');
const dpr = opt('dpr', '1');
const only = opt('only', null);
const extraQuery = new URLSearchParams(opt('query', ''));
const audit = args.includes('--audit');
const optIns = { audit, games: args.includes('--games') };
if (shots) mkdirSync(shots, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), 'shell-checks-'));
// The online Worker names the current dataset in /dataset/index.json; serve.mjs has no index.
async function loadManifest(root) {
  try {
    const r = await fetch(new URL('/dataset/index.json', root));
    if (r.ok) {
      const index = await r.json();
      const url = index && index.current && index.current.url;
      if (url) return (await fetch(new URL('manifest.json', new URL(url.endsWith('/') ? url : url + '/', root)))).json();
    }
  } catch { /* fall back to the local layout */ }
  return (await fetch(new URL('dataset/manifest.json', root))).json();
}
const manifest = await loadManifest(base.replace(/[?#].*$/, ''));
const hashBlock = Math.min(314000, manifest.tip - 2000);

// Shared page helpers, prepended to every script.
const PRELUDE = String.raw`
const L = window.__landscape;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
const idle = async (ms = 15000) => { const t = performance.now(); while (!L.idle() && performance.now() - t < ms) await sleep(50); };
const tip = L.manifest.tip;
const inData = (b) => Math.min(b, tip - 2000);
const canvas = document.getElementById('view');
const pt = (h) => (h ? { x: h.x, y: h.y, z: h.z } : null);
const dist = (a, b) => (a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : null);
const key = (code, o = {}) => window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...o }));
const ptr = (type, x, y, o = {}) => canvas.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 7, pointerType: 'mouse', bubbles: true, cancelable: true, button: 0, buttons: 1, ...o }));
// Settings checks: camera poses, the next frame's pixels (read in the frame that drew them,
// while the WebGPU canvas still holds them) and a mean absolute RGB difference.
// back looks at the large-amount rows from behind the landscape (yaw 180 faces +z).
// map looks straight down on the most recent 370,000 blocks, so the landscape fills the frame.
const POSES = { close: { x: 845, y: 9, z: 214, yaw: -25, pitch: -16 }, low: { x: 700, y: 40, z: 260, yaw: -40, pitch: -8 },
  back: { x: 640, y: 30, z: -45, yaw: 180, pitch: -20 }, map: { x: 780, y: 225, z: 104, yaw: 0, pitch: -89 } };
// The view skips frames that would repeat the last one (render/idle.js), so a grab asks for one.
const frameImage = (w, h) => new Promise((resolve) => { L.view.invalidate(); requestAnimationFrame(() => {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, w, h); resolve(c);
}); });
async function grid() {
  const d = (await frameImage(48, 27)).getContext('2d').getImageData(0, 0, 48, 27).data;
  const out = new Uint8Array(48 * 27 * 3);
  for (let i = 0, j = 0; i < d.length; i += 4) { out[j++] = d[i]; out[j++] = d[i + 1]; out[j++] = d[i + 2]; }
  return out;
}
const gridDiff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
const jpeg = async (w = 640, h = 360) => (await frameImage(w, h)).toDataURL('image/jpeg', 0.85);
// Waits until the image stops changing: shader rebuilds, tile loads, TRAA and exposure settle.
async function settled(minMs = 400, maxMs = 5000) {
  await sleep(minMs); await idle();
  const t0 = performance.now(); let prev = await grid();
  while (performance.now() - t0 < maxMs) { await sleep(250); const next = await grid(); if (gridDiff(prev, next) < 0.3) return next; prev = next; }
  return prev;
}
const openPanel = async () => { if (!L.panel.isOpen()) document.querySelector('#timeline [data-act="settings"]').click(); await sleep(250); };
const quickButton = (cid, oid) => document.querySelector('#panel [data-quick="' + cid + '"] [data-option="' + oid + '"]');
const settingRow = (id) => document.querySelector('#panel [data-setting-id="' + id + '"]');
async function findCell() {
  for (let y = 360; y <= 680; y += 40) for (let x = 420; x <= 1180; x += 60) {
    const hit = L.view.pick(x, y);
    if (!hit) continue;
    const r = await L.inspect(x, y);
    if (r && r.cell && r.cell.countSmall + r.cell.countLarge > 0 && r.api && !r.api.offline && !r.api.error) return { x, y, r };
  }
  return null;
}
`;

// Injected into the page, so the same check works online where /dev/ is excluded.
const COLUMN_COUNT_HELPERS = readFileSync(join(here, 'column-count-browser.mjs'), 'utf8');

const INSPECTOR_STATES = readFileSync(join(here, 'inspector-state-browser.mjs'), 'utf8');

const SHARE_CHECKS = readFileSync(join(here, 'share-browser.mjs'), 'utf8');

// Recorded /api/landscape/tx answers (tests/fixtures/tx): a 1 -> 2 payment, the transaction that
// spent its output, a 224 -> 270 CoinJoin, a 1,093-input sweep and the four transactions back from
// the payment (follow-back.json), a transaction paying OKX (exchange.json), and one coin moved to the
// next amount row three blocks after it was made (hop.json). The tx checks seed them.
const TX_ANSWERS = ['payment', 'payment-spender', 'coinjoin', 'sweep-1093', 'follow-back', 'exchange', 'hop'].map((n) => readFileSync(join(here, 'fixtures', 'tx', n + '.json'), 'utf8'));
const TX_PRELUDE = 'const TX_FIXTURES = [' + TX_ANSWERS.join(',') + '];\n' +
  'for (const a of TX_FIXTURES.flat()) L.tx.seed(a);\n' +
  // The camera goes to an opened transaction only while Follow is on.
  'L.follow.set(true);\n' +
  'const TX = { payment: TX_FIXTURES[0].txid, spender: TX_FIXTURES[1].txid, coinjoin: TX_FIXTURES[2].txid, sweep: TX_FIXTURES[3].txid, back: TX_FIXTURES[4].map((a) => a.txid), exchange: TX_FIXTURES[5].txid, hop: TX_FIXTURES[6].txid };\n';


// Device balance (device-balance checks): Landscape at block 840,000 from the middle camera of the
// November 2026 measurements, values read once the tiles, the columns and the scale stop changing.
const DEVICE_BALANCE = String.raw`await idle(); await sleep(500);
      const S = L.settings; const V = L.view; const T = V.terrain;
      L.playback.pause(); L.follow.set(false);
      await L.seek(inData(840000)); await idle();
      const middle = L.controls.poseLookingAt({ x: 820, y: 0, z: 110 }, { distance: 30, yaw: 28, pitch: -30 });
      const overview = L.controls.poseLookingAt({ x: 600, y: 0, z: 104 }, { distance: 700, yaw: 36, pitch: -31 });
      const go = (p) => L.controls.setPose({ x: p.position.x, y: p.position.y, z: p.position.z, yaw: p.yaw, pitch: p.pitch });
      const steady = async () => { let last = ''; let same = 0;
        for (let i = 0; i < 160 && same < 8; i++) { await sleep(250);
          const k = [T.stats.resident, T.stats.desired, T.stats.columns, T.stats.triangles, V.stats.height].join();
          // Wanted tiles still loading (slow online) would otherwise pass for a steady view.
          if (k === last && !L.replay.busy && !T.stats.missing) same++; else { same = 0; last = k; } }
        V.invalidate(); await frame(); await frame(); };
      const whaleShadow = () => T.meshes.heightfield.find((m) => m.name === 'TerrainHeightfieldWhaleShadow');
      const stepped = () => T.meshes.heightfield.find((m) => m.name === 'TerrainHeightfieldStepped');
      // quality null keeps the device's own (phone) settings. Each measurement comes from the
      // overview, so tiles a finer setting split earlier (kept by the LOD's hysteresis) do not count.
      const measure = async (quality, sets = {}) => {
        if (quality) { S.setQuality(quality); S.setMany({ 'display.autoScale': false, ...sets }); }
        go(overview); await steady();
        go(middle);
        await steady();
        const m = whaleShadow();
        return { tris: V.stats.triangles, columns: T.stats.columns, desired: T.stats.desired, height: V.stats.height,
          whaleShadow: m ? m.castShadow && m.visible : null, steppedShadow: stepped()?.castShadow ?? null };
      };`;


const CHECKS = [
  {
    name: 'share',
    shot: 'share.png',
    script: `${SHARE_CHECKS} return await checkLandscapeSharing(L);`,
    expect: (v) => v.checks,
  },
  {
    name: 'share-mobile',
    mobile: { width:390, height:844, dpr:2 },
    shot: 'share-mobile.png',
    script: `${SHARE_CHECKS} return await checkLandscapeSharing(L);`,
    expect: (v) => v.checks,
  },
  {
    name: 'inspector-states',
    script: `${INSPECTOR_STATES} return await checkInspectorStates(L);`,
    expect: (checks) => checks,
  },
  {
    name: 'column-counts',
    timeout: 120000,
    shot: 'counted-columns.png',
    script: `${COLUMN_COUNT_HELPERS}
      L.playback.pause(); L.follow.set(false);
      L.settings.set('amp.exaggeration', 1);
      L.controls.setPose({ x: Math.min(819.65, tip / 1000 - 20), y: 0.7, z: 103.1, yaw: -15, pitch: -20 });
      await sleep(1200); await idle(45000); await sleep(500);
      const layers = await columnLayerPixels(L.view.renderer);
      const states = [await countAtlasCheck(L)];
      const start = L.replay.block;
      let deltaCells = 0;
      const off = L.replay.onFrame(f => { deltaCells += f.deltas?.counts?.length || 0; });
      await L.replay.advance(start + 3, { budgetMs: 1000 }); await idle(); await sleep(300);
      states.push(await countAtlasCheck(L));
      await L.replay.advance(start, { budgetMs: 1000 }); await idle(); await sleep(300);
      states.push(await countAtlasCheck(L)); off();
      L.settings.set('amp.measure', 'value'); await sleep(300); await idle(); await sleep(300);
      states.push(await countAtlasCheck(L));
      L.settings.set('amp.measure', 'density'); await sleep(300); await idle(); await sleep(300);
      return { layers, states, deltaCells, columns: L.view.stats.columns, frameError: L.frameError || null };`,
    expect: (v) => [
      ['1, 2, 5 and 10 UTXOs draw 0, 1, 4 and 9 internal lines; subpixel layers fade in all column shapes/styles',
        v.layers.length === 15 && v.layers.every(r => r.boundaries.every(b => b.peak > 0 && b.runs === (b.n === 1000 ? 0 : b.n - 1)))],
      ['GPU counts match the CPU atlas after full loads, playback, rewind and measure changes',
        v.states.length === 4 && v.states.every(s => s.gpuChecked > 0 && s.gpuMismatches === 0)],
      ['counts match the exact replay ledger at every resident level',
        v.states.every(s => s.exactChecked > 0 && s.exactMismatches === 0)],
      ['playback delivered count deltas', v.deltaCells > 0],
      ['real columns render without frame errors', v.columns > 0 && v.frameError === null],
    ],
  },
  {
    name: 'startup',
    shot: 'first-view.png',
    script: `await idle(); await sleep(1500);
      const out = { ready: L.ready, backend: L.view.backend, block: L.replay.block, tip, preset: L.settings.preset, frameError: L.frameError || null,
        hud: document.querySelector('[data-k="block"]').textContent, fps: L.view.stats.fps,
        onSnapshot: (L.replay.snapshotBlocks || []).includes(L.replay.block) };
      L.playback.play(); await sleep(2000); L.playback.pause(); await idle();
      out.played = L.replay.block - out.block;
      return out;`,
    expect: (v) => [
      ['ready after the first real frame', v.ready === true],
      ['starts at a snapshot at least a week before the tip (' + (v.tip - v.block) + ' blocks)',
        v.onSnapshot && v.tip - v.block >= 1008 && v.tip - v.block < 3000],
      ['HUD shows the block', v.hud === v.block.toLocaleString('en-US')],
      ['Play advances at 1x (' + v.played + ' blocks in 2 s)', v.played >= 60 && v.played <= 180],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'inspector',
    shot: 'inspector.png',
    script: `await L.flyTo(inData(314000)); await idle(); await sleep(1200);
      const f = await findCell(); await sleep(300);
      const c = L.ui.inspector.current, el = document.getElementById('inspector');
      const preview = el.querySelectorAll('.in-table tbody > tr:not(.in-output-detail)').length;
      el.querySelector('[data-show-all]')?.click();
      const all = el.querySelectorAll('.in-table tbody > tr:not(.in-output-detail)').length;
      const firstRow = el.querySelector('.in-output-row');
      const rowContext = firstRow?.querySelector('.in-created time') && firstRow?.querySelector('.in-held .in-cell-main') && firstRow.children.length === 4;
      const heads = [...el.querySelectorAll('.in-table th')];
      const aligned = firstRow && [...firstRow.children].every((td,i) => Math.abs(heads[i].getBoundingClientRect().left - td.querySelector('.in-cell-main').getBoundingClientRect().left) < 1);
      const rowHeight = firstRow?.getBoundingClientRect().height;
      el.querySelector('[data-tab="past"]')?.click();
      const pastTab = el.querySelector('[data-tab="past"]')?.getAttribute('aria-selected') === 'true';
      const pastLimit = !c?.api?.pastTruncated || el.querySelector('[role="tabpanel"]')?.textContent.includes('of ');
      el.querySelector('[data-tab="live"]')?.click();
      const details = el.querySelector('[data-disclosure="details"]'); if (details) details.open = true;
      await sleep(50);
      const diagnostics = details?.textContent.includes('Weighted density');
      if (details) details.open = false;
      el.scrollTop = 0;
      return { found: !!f, block: L.replay.block, col: c && c.col, row: c && c.row, cell: c && c.cell,
        api: c && c.api && { count: c.api.count, liveSat: c.api.liveSat, offline: !!c.api.offline }, match: c && c.match,
        preview, all, available: c?.api?.utxos?.length, rowContext: !!rowContext, aligned, rowHeight, pastTab, pastLimit, diagnostics,
        fits: el.scrollWidth <= el.clientWidth, marker: !document.getElementById('marker').hidden,
        link: (document.querySelector('.in-links a') || {}).href || null };`,
    expect: (v) => [
      ['found a cell with outputs and an explorer answer', v.found],
      ['replay and history index agree (count and sats)', !!(v.match && v.match.ok)],
      ['selection marker visible', v.marker],
      ['2D explorer link present', !!v.link],
      ['compact preview expands to every available live output', v.preview === Math.min(3, v.available) && v.all === v.available],
      ['dates and holding time are visible in every output row', v.rowContext],
      ['output columns align and two-line rows stay compact', v.aligned && v.rowHeight <= 46],
      ['earlier-spend tab and index limit are available', v.pastTab && v.pastLimit],
      ['rendering diagnostics preserved behind disclosure', v.diagnostics],
      ['inspector has no horizontal overflow', v.fits],
    ],
  },
  {
    // ui/hover.js: the card docked under the HUD names the picked cell from local data only.
    name: 'hover',
    shot: 'hover.png',
    script: `await L.flyTo(inData(314000)); await idle(); await sleep(1200);
      const card = document.getElementById('hover');
      const move = (x, y, type = 'pointermove') => canvas.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 9, pointerType: 'mouse', bubbles: true, cancelable: true }));
      const settle = async () => { for (let i = 0; i < 4; i++) await frame(); await sleep(120); await frame(); };
      let fetches = 0; const realFetch = window.fetch; window.fetch = (...a) => { fetches++; return realFetch(...a); };
      const cell = L.replay.cell.bind(L.replay); const loads = []; L.replay.cell = (l, c, r, o) => { loads.push(o && o.load); return cell(l, c, r, o); };
      let at = null;
      find: for (let y = 360; y <= 680; y += 24) for (let x = 420; x <= 1180; x += 30) {
        const h = L.view.pick(x, y); if (!h) continue;
        const c = await cell(h.level || 0, h.col, h.row, { load: false });
        if (c && c.countSmall + c.countLarge > 0) { at = { x, y, h }; break find; }
      }
      const out = { found: !!at };
      if (at) {
        move(at.x, at.y); await settle();
        const cur = L.ui.hover.current; const r = card.getBoundingClientRect(); const hud = document.getElementById('hud').getBoundingClientRect();
        const direct = await cell(cur.level, cur.col, cur.row, { load: false });
        out.sameCell = cur.level === (at.h.level || 0) && cur.col === at.h.col && cur.row === at.h.row;
        out.counts = !!(cur.cell && direct && ['countSmall', 'countLarge', 'satsSmall', 'satsLarge'].every((k) => cur.cell[k] === direct[k]));
        out.text = cur.text;
        out.docked = Math.abs(r.left - hud.left) < 1 && Math.abs(r.width - hud.width) < 1 && r.top > hud.bottom && r.top - hud.bottom <= 16;
        move(at.x + 40, at.y + 20); await settle(); const r2 = card.getBoundingClientRect(); out.staysPut = r2.left === r.left && r2.top === r.top;
        // Off the canvas the card lingers, dimmed, stays while the pointer is over it, then hides.
        const onCard = (type) => card.dispatchEvent(new PointerEvent(type, { pointerId: 9, pointerType: 'mouse' }));
        move(5, 5, 'pointerleave'); await frame(); await frame(); out.lingers = !card.hidden && card.classList.contains('linger');
        onCard('pointerenter'); await sleep(1900); await frame(); out.staysOverCard = !card.hidden;
        onCard('pointerleave'); await sleep(1900); await frame(); await frame(); out.hidesOffCanvas = card.hidden;
        move(at.x, at.y); await settle(); canvas.classList.add('dragging'); await frame(); await frame();
        out.hidesWhileDragging = card.hidden; canvas.classList.remove('dragging');
        move(at.x, at.y); await settle();
        // Its × hides it until reload: moving over cells, out and back in does not bring it back.
        out.shownBeforeClose = !card.hidden;
        card.querySelector('.box-close').click(); await frame();
        out.closeHides = card.hidden;
        for (const [dx, dy] of [[0, 0], [40, 20], [-30, -12], [0, 0]]) { move(at.x + dx, at.y + dy); await settle(); }
        move(5, 5, 'pointerleave'); await frame(); move(at.x, at.y); await settle();
        out.staysClosed = card.hidden && L.ui.hover.current === null && L.ui.hover.dismissed;
      }
      out.fetches = fetches; out.queries = loads.length; out.local = loads.length > 0 && loads.every((v) => v === false);
      window.fetch = realFetch; L.replay.cell = cell;
      return out;`,
    expect: (v) => [
      ['found a cell with outputs to hover', v.found],
      ['the card names the cell the pointer picks', !!v.sameCell],
      ['size, blocks, dates, unspent and value shown as ranges with "to" (' + (v.text || '').replace(/\s+/g, ' ') + ')',
        /UNDER THE CURSOR\s+SIZE\s+[\d,.]+ to [\d,.]+ (BTC|sat)\s+BLOCKS\s+[\d,]+ to [\d,]+\s+MINED\s+\d{4}-\d{2}-\d{2}(?: to \d{4}-\d{2}-\d{2})?\s+UNSPENT OUTPUTS\s+[\d,]+\s+VALUE\s+[\d,.]+ (BTC|sat)/i.test(v.text || '')],
      ['unspent count and value equal the replay worker', !!v.counts],
      ['card docked under the HUD, same edge and width', !!v.docked],
      ['card stays put while the pointer moves', !!v.staysPut],
      ['off the canvas it lingers dimmed, stays while pointed at, then hides', !!(v.lingers && v.staysOverCard && v.hidesOffCanvas)],
      ['hidden while dragging', !!v.hidesWhileDragging],
      ['the \u00d7 hides it, and moving over cells, out and back in keeps it hidden', !!(v.shownBeforeClose && v.closeHides && v.staysClosed)],
      ['no requests: ' + v.fetches + ' fetches, ' + v.queries + ' worker queries all load: false', v.fetches === 0 && !!v.local],
    ],
  },
  {
    name: 'playback',
    timeout: 120000,
    script: `const out = {};
      async function run(speed, seconds, from) {
        await L.seek(from); await idle(); await sleep(300);
        L.playback.setSpeed(speed);
        const b0 = L.replay.block; const t0 = performance.now(); let seeks = 0; let last = L.playback.lastOperation; const samples = [];
        L.playback.play();
        while (performance.now() < t0 + seconds * 1000) { await sleep(50); const op = L.playback.lastOperation; if (op && op !== last && op.kind === 'seek') seeks++; last = op; samples.push([performance.now(), L.replay.block]); }
        const b1 = L.replay.block; const t1 = performance.now(); const st = L.playback.state;
        // Rate over the HUD's own window (last 1.5 s), to compare with what the HUD shows.
        const w0 = samples.find((s) => s[0] >= t1 - 1500) || samples[0];
        const windowRate = (b1 - w0[1]) / ((t1 - w0[0]) / 1000);
        // Longest stretch without visible progress after the first 1.5 s (50 ms samples).
        let still = 0, longestStill = 0;
        for (let i = 1; i < samples.length; i++) {
          if (samples[i][0] < t0 + 1500) continue;
          if (samples[i][1] === samples[i - 1][1]) still += samples[i][0] - samples[i - 1][0];
          else { longestStill = Math.max(longestStill, still); still = 0; }
        }
        longestStill = Math.max(longestStill, still);
        L.playback.pause(); await idle();
        return { from: b0, blocks: b1 - b0, seconds: (t1 - t0) / 1000, rate: (b1 - b0) / ((t1 - t0) / 1000), limited: st.limited, achieved: st.achieved, windowRate, seeks, longestStill, paced: st.paced };
      }
      const busy = inData(300000);
      out.x1 = await run('1', 10, busy);
      out.x2 = await run('2', 5, busy);
      out.x5 = await run('5', 5, busy);
      // Near the tip a chunk holds about 115 blocks, so online Max is paced to the download.
      out.max = await run('max', 6, inData(840000));
      out.memoryMB = L.replay.status && Math.round(L.replay.status.memoryBytes / 1048576);
      return out;`,
    expect: (v) => [
      ['1x: about 600 blocks in 10 s, exact (' + v.x1.blocks + ')', v.x1.blocks >= 590 && v.x1.blocks <= 610 && v.x1.seeks === 0],
      ['2x: exact (no snapshot seeks)', v.x2.seeks === 0],
      ['2x: 120 blocks/s, or the HUD shows the achieved rate (measured ' + Math.round(v.x2.rate) + '/s, last 1.5 s ' + Math.round(v.x2.windowRate) +
        '/s, HUD ' + Math.round(v.x2.achieved) + '/s)', (v.x2.rate >= 114 && v.x2.rate <= 126) || Math.abs(v.x2.achieved - v.x2.windowRate) <= 0.1 * v.x2.windowRate],
      ['5x: exact (no snapshot seeks)', v.x5.seeks === 0],
      ['5x: 300 blocks/s, or the HUD shows the achieved rate (measured ' + Math.round(v.x5.rate) + '/s, last 1.5 s ' + Math.round(v.x5.windowRate) +
        '/s, HUD ' + Math.round(v.x5.achieved) + '/s)', (v.x5.rate >= 285 && v.x5.rate <= 315) || Math.abs(v.x5.achieved - v.x5.windowRate) <= 0.1 * v.x5.windowRate],
      ['Max: exact advance only (' + Math.round(v.max.rate) + '/s)', v.max.seeks === 0 && v.max.blocks > 0],
      ['Max: moves steadily, never still for 300 ms (longest ' + Math.round(v.max.longestStill) + ' ms' + (v.max.paced ? ', paced to the download' : '') + ')', v.max.longestStill < 300],
      ['worker memory <= 1.5 GB (' + v.memoryMB + ' MB)', v.memoryMB <= 1536],
    ],
  },
  {
    name: 'navigation',
    script: `await L.flyTo(inData(314000)); await idle(); await sleep(1000);
      const { Vector3 } = await import('three');
      const proj = (p) => { const v = new Vector3(p.x, p.y, p.z).project(L.view.camera); const r = canvas.getBoundingClientRect(); return [r.left + (v.x + 1) / 2 * r.width, r.top + (1 - v.y) / 2 * r.height]; };
      const out = {};
      { const g = L.view.pick(700, 450); ptr('pointerdown', 700, 450); for (let i = 1; i <= 6; i++) { ptr('pointermove', 700 + i * 20, 450 + i * 12); await frame(); } ptr('pointerup', 820, 522, { buttons: 0 }); await frame();
        const s = proj(g); out.panPx = Math.hypot(s[0] - 820, s[1] - 522); }
      { const p = L.view.pick(800, 430); ptr('pointerdown', 800, 430, { button: 2, buttons: 2 }); for (let i = 1; i <= 6; i++) { ptr('pointermove', 800 + i * 15, 430 - i * 6, { button: 2, buttons: 2 }); await frame(); } ptr('pointerup', 890, 394, { button: 2, buttons: 0 }); await frame();
        const s = proj(p); out.orbitPx = Math.hypot(s[0] - 800, s[1] - 430); }
      { const p = L.view.pick(900, 480); const c0 = L.controls.getPose(); canvas.dispatchEvent(new WheelEvent('wheel', { clientX: 900, clientY: 480, deltaY: -300, bubbles: true, cancelable: true })); await sleep(1200);
        const s = proj(p); const c1 = L.controls.getPose(); out.zoomPx = Math.hypot(s[0] - 900, s[1] - 480); out.zoomCloser = dist(c1, p) < dist(c0, p); }
      { const p = L.view.pick(650, 520); canvas.dispatchEvent(new MouseEvent('dblclick', { clientX: 650, clientY: 520, bubbles: true })); await sleep(2300);
        const r = canvas.getBoundingClientRect(); const s = proj(p); out.dblclickPx = Math.hypot(s[0] - (r.left + r.width / 2), s[1] - (r.top + r.height / 2)); }
      return out;`,
    expect: (v) => [
      ['pan keeps the grabbed point under the cursor (' + v.panPx.toFixed(3) + ' px)', v.panPx < 0.5],
      ['orbit keeps the pivot at its pixel (' + v.orbitPx.toFixed(3) + ' px)', v.orbitPx < 0.5],
      ['wheel zooms toward the cursor point (' + v.zoomPx.toFixed(3) + ' px)', v.zoomPx < 0.5 && v.zoomCloser],
      ['double-click brings the point to the centre (' + v.dblclickPx.toFixed(3) + ' px)', v.dblclickPx < 0.5],
    ],
  },
  {
    name: 'keys-inputs-scrub',
    script: `const out = {};
      await L.seek(inData(250000)); await idle();
      const b0 = L.replay.block;
      key('BracketRight', { key: ']' }); await sleep(400); const b1 = L.replay.block;
      key('BracketRight', { key: '}', shiftKey: true }); await sleep(800); await idle(); const b2 = L.replay.block;
      key('BracketLeft', { key: '[' }); await sleep(400); const b3 = L.replay.block;
      const sel = document.querySelector('.tl-speed');
      key('Digit2', { key: '2' }); const speed = L.playback.state.speed; await sleep(150); const shown2 = sel.value;
      key('Digit0', { key: '0' }); const half = L.playback.state.speed; await sleep(150); const shownHalf = sel.value;
      const bh0 = L.replay.block; key('Space', { key: ' ' }); await sleep(1000); const halfSecond = L.replay.block - bh0; key('Space', { key: ' ' }); await sleep(300); await idle();
      sel.value = '5'; sel.dispatchEvent(new Event('change', { bubbles: true })); const picked = L.playback.state.speed;
      out.menu = { options: [...sel.options].map((o) => o.textContent), shown2, half, shownHalf, halfSecond, picked, sameField: !!document.querySelector('.tl-where .tl-block') && !!document.querySelector('.tl-where .tl-date') };
      key('Digit1', { key: '1' });
      const b3b = L.replay.block;
      key('Space', { key: ' ' }); await sleep(1000); const playing = L.playback.state.playing; const b4 = L.replay.block; key('Space', { key: ' ' }); await sleep(300);
      out.keys = { b0, b1, b2, b3, speed, playing, oneSecond: b4 - b3b, paused: !L.playback.state.playing };
      const bi = document.querySelector('.tl-block'); bi.focus(); bi.value = String(inData(200000)); bi.dispatchEvent(new Event('change', { bubbles: true })); await sleep(200); await idle();
      out.blockInput = { want: inData(200000), got: L.replay.block };
      const di = document.querySelector('.tl-date'); di.focus(); di.value = '2013-01-01'; di.dispatchEvent(new Event('change', { bubbles: true })); await sleep(200); await idle();
      out.dateInput = L.replay.block;
      const s = document.querySelector('.tl-scrub'); const snaps = L.replay.snapshotBlocks; const ops = [];
      const marks = [0.55, 0.6, 0.7].map((f) => Math.round(f * tip));
      for (const m of marks) { s.value = String(m); s.dispatchEvent(new Event('input', { bubbles: true })); await sleep(250); ops.push(L.playback.lastOperation && L.playback.lastOperation.block); }
      const finalWant = marks[2] + 123; s.value = String(finalWant); s.dispatchEvent(new Event('change', { bubbles: true })); await sleep(300); await idle();
      out.scrub = { ops, expected: marks.map((m) => snaps.filter((b) => b <= m).at(-1)), final: L.replay.block, finalWant };
      return out;`,
    node: async (v) => {
      try {
        const r = await fetch(explorer + '/api/date?d=2013-01-01');
        v.explorerDate = (await r.json()).block;
      } catch {
        v.explorerDate = null;
      }
    },
    expect: (v) => [
      [']: +1 block exact', v.keys.b1 === v.keys.b0 + 1],
      ['Shift+]: +1,008 blocks', v.keys.b2 === v.keys.b1 + 1008],
      ['[: -1 block', v.keys.b3 === v.keys.b2 - 1],
      ['2 selects 2x and the speed menu shows it', v.keys.speed === '2' && v.menu.shown2 === '2'],
      ['the speed menu lists ' + v.menu.options.join(', '), v.menu.options.join(',') === '0.5\u00d7,1\u00d7,2\u00d7,5\u00d7,10\u00d7,20\u00d7,Max'],
      ['0 selects 0.5x: about 30 blocks/s (' + v.menu.halfSecond + ')', v.menu.half === '0.5' && v.menu.shownHalf === '0.5' && v.menu.halfSecond >= 24 && v.menu.halfSecond <= 36],
      ['choosing 5x in the menu sets it', v.menu.picked === '5'],
      ['the block and the date share one field', v.menu.sameField],
      ['Space plays about 60 blocks/s and pauses (' + v.keys.oneSecond + ')', v.keys.playing && v.keys.paused && v.keys.oneSecond >= 50 && v.keys.oneSecond <= 70],
      ['block input seeks exactly', v.blockInput.got === v.blockInput.want],
      ['UTC date matches the explorer /api/date (' + v.dateInput + ' vs ' + v.explorerDate + ')', v.explorerDate == null ? v.dateInput > 0 : v.dateInput === v.explorerDate],
      ['scrub seeks the snapshot at/below while dragging', JSON.stringify(v.scrub.ops) === JSON.stringify(v.scrub.expected)],
      ['scrub release seeks exactly', v.scrub.final === v.scrub.finalWant],
    ],
  },
  {
    name: 'places-flight-help',
    shot: 'flight.png',
    script: `const out = {};
      document.querySelector('[data-act="places"]').click(); await sleep(200);
      out.placesOpen = L.ui.placesMenu.open;
      out.placeItems = [...document.querySelectorAll('#places .pl-item')].map((b) => b.dataset.place);
      L.ui.placesMenu.close();
      { const b0 = L.replay.block; const p = await L.flyTo('round'); await idle();
        out.place = { kind: p && p.kind, kept: L.replay.block === b0, block: L.replay.block, b0 }; }
      // A place newer than the block goes to the latest block.
      { await L.seek(inData(300000)); await idle(); const p = await L.flyTo('dust'); await idle();
        out.later = { kind: p && p.kind, block: L.replay.block, tip }; }
      key('KeyH', { key: 'h' }); await sleep(200); out.helpOpen = L.ui.help.open;
      const guide = document.querySelector('#help a[href="/guide/"]'); out.helpGuide = !!guide && guide.target === '_blank' && /noopener/.test(guide.rel);
      key('Escape', { key: 'Escape' }); L.ui.help.close();
      await L.seek(inData(314000)); await idle();
      L.controls.setMode('flight');
      const g = L.view.heightAt(150, 120); L.controls.setPose({ x: 150, y: g - 1, z: 120, yaw: 0, pitch: 0 }); await sleep(150);
      const pc = L.controls.getPose(); out.clearance = pc.y - L.view.heightAt(pc.x, pc.z);
      L.controls.setPose({ x: Math.min(205, tip / 1000 - 60), y: 15, z: 175, yaw: -62, pitch: -13 }); await sleep(200);
      const p0 = L.controls.getPose(); key('KeyW', { key: 'w' }); await sleep(800); window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW', bubbles: true })); await sleep(700);
      const p1 = L.controls.getPose(); out.flew = Math.hypot(p1.x - p0.x, p1.z - p0.z); out.crosshair = !document.getElementById('crosshair').hidden; out.mode = L.controls.mode;
      return out;`,
    expect: (v) => [
      ['places popover opens', v.placesOpen],
      ['places lists the landmarks (' + v.placeItems.join(', ') + ')', v.placeItems.join() === 'first-line,flood-2015,round,dust,towers,tip'],
      ['a place keeps the block (' + v.place.b0 + ' -> ' + v.place.block + ')', v.place.kind === 'place' && v.place.kept],
      ['a place newer than the block goes to the latest block (' + v.later.block + ')', v.later.kind === 'place' && v.later.block === v.later.tip],
      ['help opens with H', v.helpOpen],
      ['help links to the guide (/guide/, new tab)', v.helpGuide],
      ['flight: W moves the camera (' + v.flew.toFixed(2) + ')', v.flew > 1],
      ['flight: crosshair shown', v.crosshair && v.mode === 'flight'],
      ['flight: collision keeps the camera above the surface (' + v.clearance.toFixed(3) + ')', v.clearance >= 0.079],
    ],
  },
  {
    name: 'plane',
    optIn: 'games',
    shot: 'plane.png',
    timeout: 90000,
    script: `const up = (code) => window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true }));
      const wrapDeg = (a) => ((((a + 180) % 360) + 360) % 360) - 180;
      const takeoffDone = async () => { const t = performance.now(); while (L.plane.takingOff && performance.now() - t < 4000) await sleep(30); };
      await L.seek(inData(314000)); await idle();
      L.controls.setPose({ x: Math.min(150, tip / 1000 - 40), y: 14, z: 120, yaw: -70, pitch: -14 }); await sleep(400); await idle();
      L.plane.setCraft('plane');
      L.sound.set(false);
      const out = { flyButton: !!document.querySelector('#timeline [data-act="fly"]') };
      key('KeyT', { key: 't' }); await sleep(50);
      out.modeAfterT = L.controls.mode;
      await takeoffDone();
      out.tookOff = !L.plane.takingOff && !!L.plane.state;
      const keysEl = document.getElementById('planekeys');
      // Sound is off by default: takeoff builds no engine; turning it on in flight starts it.
      out.silent = { state: L.plane.sound.state, keys: keysEl.textContent.includes('Sound off') };
      L.sound.set(true); await sleep(100);
      out.keys = keysEl.hidden ? null : keysEl.textContent;
      out.sound0 = L.plane.sound.state;
      // Bank to turn: a quarter second of D banks the plane while the heading has barely moved.
      const b0 = L.plane.pose;
      key('KeyD', { key: 'd' }); await sleep(250);
      const b1 = L.plane.pose; up('KeyD');
      out.bankFirst = { bank: b1.bank - b0.bank, heading: wrapDeg(b1.yaw - b0.yaw) };
      // Level the wings again before the long turn.
      await sleep(300); L.plane.state.bank = 0;
      // The up arrow raises the nose (Invert Y off).
      { const st = L.plane.state; st.pitch = 0; st.camPitch = 0; const p0 = L.plane.pose.pitch;
        key('ArrowUp', { key: 'ArrowUp' }); await sleep(400); up('ArrowUp');
        out.arrowUp = L.plane.pose.pitch - p0; await sleep(300); st.pitch = 0; st.camPitch = 0; }
      // The mouse is a stick that springs back: moving it right deflects the stick and banks right;
      // once it stops the stick centres and the bank stays. With pointer lock the movement comes
      // as mousemove deltas, otherwise as a drag on the canvas.
      const cr = canvas.getBoundingClientRect(); const mx = cr.left + cr.width / 2, my = cr.top + cr.height / 2;
      const locked = document.pointerLockElement === canvas;
      if (!locked) ptr('pointerdown', mx, my);
      for (let i = 1; i <= 6; i++) {
        if (locked) document.dispatchEvent(new MouseEvent('mousemove', { movementX: 12, movementY: 0, bubbles: true }));
        else ptr('pointermove', mx + i * 12, my);
        await frame();
      }
      out.stick = { roll: L.plane.state.roll, mouseX: L.plane.state.mouseX, locked };
      if (!locked) ptr('pointerup', mx + 72, my, { buttons: 0 });
      await sleep(1500);
      out.stickAfter = { mouseX: L.plane.state.mouseX, bank: L.plane.pose.bank };
      L.plane.state.bank = 0;
      const s0 = L.plane.pose;
      key('KeyW', { key: 'w' }); key('KeyD', { key: 'd' }); await sleep(1500); up('KeyW'); up('KeyD');
      const s1 = L.plane.pose;
      out.sound1 = L.plane.sound.state;
      out.detailAhead = L.view.stats.columnAhead;
      key('KeyM', { key: 'm' }); await sleep(50);
      out.muted = { state: L.plane.sound.state, keys: keysEl.textContent.includes('Sound off') };
      key('KeyM', { key: 'm' }); await sleep(50);
      out.moved = Math.hypot(s1.x - s0.x, s1.z - s0.z);
      out.turned = wrapDeg(s1.yaw - s0.yaw);
      out.throttle = [s0.throttle, s1.throttle];
      const st = L.plane.state;
      out.clearance = st.y - L.view.heightAt(st.x, st.z);
      out.model = !!(L.plane.model && L.plane.model.visible);
      out.readout = document.getElementById('planehud').hidden ? null : document.querySelector('#planehud .ph-ground').textContent;
      out.crosshair = !document.getElementById('crosshair').hidden;
      out.nose = !document.getElementById('plane-nose').hidden;
      out.hashMode = new URLSearchParams(L.hash().slice(1)).get('mode');
      await idle(); await sleep(600);
      // Bump: put the plane low in front of a wall. Walk the path with the flight model's rule
      // (0.05-unit samples, rises up to 0.35 are ridden over, taller ones bump) and take a spot
      // only where the first bump is clear (a rise over 0.6) and every step before it is clearly
      // rideable (under 0.2); heightAt blends between rows, so most columns rise over a ramp.
      let spot = null;
      for (let dz = 0; dz < 40 && !spot; dz += 0.5) for (let dx = -10; dx <= 10 && !spot; dx += 0.7) {
        const x = st.x + dx, z = st.z - dz, g0 = L.view.heightAt(x, z);
        let cy = g0 + 0.15;
        for (let d = 0.05; d < 2.5; d += 0.05) {
          const rise = L.view.heightAt(x, z - d) + 0.15 - cy;
          if (rise > 0.6) { if (d >= 0.2) spot = { x, z, g0, d }; break; }
          if (rise > 0.2) break;
          cy = Math.max(cy, cy + rise);
        }
      }
      out.spot = spot;
      if (spot) {
        // Throttle 0.75 is 5.7 units/s on the logarithmic throttle, so the column 2.5 units ahead is reached well within the wait.
        Object.assign(st, { x: spot.x, z: spot.z, y: spot.g0 + 0.15, yaw: 0, camYaw: 0, pitch: 0, camPitch: 0, bank: 0, mouseX: 0, mouseY: 0, speed: 8.6, throttle: 0.75, cooldown: 0 });
        const b0 = st.bumps; const t = performance.now();
        while (st.bumps === b0 && performance.now() - t < 2000) await sleep(16);
        out.bumped = st.bumps > b0;
        out.stoppedBefore = st.z > spot.z - spot.d;
      }
      out.frameError = L.frameError || null;
      out.backend = L.view.backend;
      key('Escape', { key: 'Escape' }); await sleep(100);
      out.afterEsc = { mode: L.controls.mode, model: !!(L.plane.model && L.plane.model.visible), readout: !document.getElementById('planehud').hidden,
        crosshair: !document.getElementById('crosshair').hidden, keys: !keysEl.hidden, sound: L.plane.sound.state.active };
      await sleep(300); out.detailAfter = L.view.stats.columnAhead;
      L.plane.takeoff(); await takeoffDone(); out.again = L.controls.mode;
      L.plane.land(); await sleep(100);
      out.afterLand = { mode: L.controls.mode, model: !!(L.plane.model && L.plane.model.visible), state: L.plane.state };
      return out;`,
    expect: (v) => [
      ['Fly button in the timeline', v.flyButton],
      ['T takes off (' + v.modeAfterT + ')', v.modeAfterT === 'plane' && v.tookOff],
      ['D banks before it turns: after 0.25 s, ' + v.bankFirst.bank.toFixed(1) + ' degrees of bank and ' + v.bankFirst.heading.toFixed(2) + ' of heading',
        v.bankFirst.bank > 5 && Math.abs(v.bankFirst.heading) < 1],
      ['the up arrow raises the nose (' + v.arrowUp.toFixed(1) + ' degrees in 0.4 s)', v.arrowUp > 3],
      ['the mouse is a stick (' + (v.stick.locked ? 'pointer lock' : 'drag') + '): moving it right banks right (stick ' + v.stick.roll.toFixed(2) + '), then springs back (' + v.stickAfter.mouseX.toFixed(3) + ') while the bank stays (' + v.stickAfter.bank.toFixed(1) + ' degrees)',
        v.stick.roll > 0.2 && Math.abs(v.stickAfter.mouseX) < 0.02 && v.stickAfter.bank > 5],
      ['W and D for 1.5 s: moves (' + v.moved.toFixed(1) + ' units) and the bank turns it right (' + v.turned.toFixed(1) + ' degrees)', v.moved > 5 && v.turned < -20],
      ['W raises the throttle (' + v.throttle.map((t) => t.toFixed(2)).join(' -> ') + ')', v.throttle[1] > v.throttle[0] + 0.4],
      ['the controls card stays visible: the craft, bank to turn, up raises the nose, next craft, Stack sats, sound, land',
        !!v.keys && /^Plane/.test(v.keys) && /banking turns/.test(v.keys) && /up raises the nose/.test(v.keys) && /Next craft: Bird/.test(v.keys) &&
        /Stack sats: 60 s/.test(v.keys) && /Sound on/.test(v.keys) && /Land in map mode/.test(v.keys)],
      ['with Sound off, takeoff builds no engine and the card says Sound off; Sound on in flight starts it',
        !v.silent.state.created && v.silent.state.muted && v.silent.keys && v.sound0.created],
      ['engine sound: built on takeoff, pitch rises with the throttle (' + (v.sound0.target ? v.sound0.target.freq.toFixed(0) : '?') + ' -> ' + (v.sound1.target ? v.sound1.target.freq.toFixed(0) : '?') + ' Hz, context ' + v.sound1.context + ')',
        v.sound0.created && v.sound0.active && v.sound1.target.freq > v.sound0.target.freq + 10],
      ['M mutes the engine and the card says so', v.muted.state.muted && v.muted.state.target.gain === 0 && v.muted.keys],
      // Cylinder columns are WebGPU-only; WebGL2 has no column disc to move.
      ['cylinder detail moves ahead of the camera while flying (' + (v.detailAhead || 0).toFixed(1) + ' units), back to centred after landing (' + (v.detailAfter || 0).toFixed(1) + ')',
        (v.backend !== 'webgpu' || v.detailAhead > 1) && v.detailAfter === 0],
      ['the plane model and the readout are visible (' + v.readout + ')', v.model && /^Blocks [\d,]+\u2013[\d,]+/.test(v.readout || '')],
      ['the nose circle marks where the plane points; no centre crosshair', v.nose && !v.crosshair],
      ['collision keeps the plane 0.15 above the surface (' + v.clearance.toFixed(3) + ')', v.clearance >= 0.149],
      ['links made while flying open in map mode (mode=' + v.hashMode + ')', v.hashMode === 'map'],
      ['flying into a tall column bumps and stops in front of it' + (v.spot ? '' : ' (no column found)'), !!v.spot && v.bumped && v.stoppedBefore],
      ['Esc returns to map mode with the plane, readout, crosshair and controls card hidden and the engine stopped',
        v.afterEsc.mode === 'map' && !v.afterEsc.model && !v.afterEsc.readout && !v.afterEsc.crosshair && !v.afterEsc.keys && !v.afterEsc.sound],
      ['land() returns to map mode', v.again === 'plane' && v.afterLand.mode === 'map' && !v.afterLand.model && v.afterLand.state === null],
      ['no frame errors (' + v.backend + ')', v.frameError === null],
    ],
  },
  {
    name: 'fly-button',
    shot: 'fly-button.png',
    script: `const btn = document.querySelector('#timeline [data-act="fly"]');
      const out = { title: btn && btn.title, pressed0: btn && btn.getAttribute('aria-pressed'), popup: btn && btn.getAttribute('aria-haspopup'),
        fun: !!document.querySelector('#timeline [data-act="fun"]') };
      key('KeyH', { key: 'h' }); await sleep(150);
      out.help = [...document.querySelectorAll('#help h3')].map((h) => h.textContent);
      L.ui.help.close(); await sleep(100);
      btn.click(); await sleep(150);
      out.menu = { open: L.fun.open, plays: [...document.querySelectorAll('#fun [data-play]')].map((b) => b.dataset.play) };
      document.querySelector('#fun [data-play="camera"]').click(); await sleep(150);
      out.on = { mode: L.controls.mode, pressed: btn.getAttribute('aria-pressed'), crosshair: !document.getElementById('crosshair').hidden, open: L.fun.open };
      out.hashMode = new URLSearchParams(L.hash().slice(1)).get('mode');
      key('Escape', { key: 'Escape' }); await sleep(150);
      out.esc = { mode: L.controls.mode, pressed: btn.getAttribute('aria-pressed') };
      key('KeyF', { key: 'f' }); await sleep(150);
      out.f = { mode: L.controls.mode, pressed: btn.getAttribute('aria-pressed') };
      btn.click(); await sleep(150);
      out.land = { mode: L.controls.mode, pressed: btn.getAttribute('aria-pressed'), open: L.fun.open };
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => [
      ['one Fly button, which says what its menu holds (' + v.title + ')',
        /^Fly: the camera, a plane, a bird or a jet, and Stack sats/.test(v.title || '') && v.pressed0 === 'false' && v.popup === 'true' && !v.fun],
      ['Fly opens the menu: Free flight, Stack sats, Camera (' + v.menu.plays.join(', ') + ')', v.menu.open && v.menu.plays.join(' ') === 'free stack-sats camera'],
      ['Camera closes the menu and enters flight mode, the button lit, with the crosshair', v.on.mode === 'flight' && v.on.pressed === 'true' && v.on.crosshair && !v.on.open],
      ['links made in flight mode keep it (mode=' + v.hashMode + ')', v.hashMode === 'flight'],
      ['Esc returns to map mode and releases the button', v.esc.mode === 'map' && v.esc.pressed === 'false'],
      ['F enters the same mode and presses the button', v.f.mode === 'flight' && v.f.pressed === 'true'],
      ['the lit Fly button lands without opening the menu', v.land.mode === 'map' && v.land.pressed === 'false' && !v.land.open],
      ['help has Fly and Crafts sections (' + v.help.join(', ') + ')', v.help.includes('Fly') && v.help.includes('Crafts') && !v.help.includes('Fun')],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    // ui/sound.js and ui/flash-sound.js: the Sound button, M, and a click per spend flash on screen.
    name: 'flash-sound',
    shot: 'sound-on.png',
    timeout: 120000,
    script: `const btn = document.querySelector('#timeline [data-act="sound"]');
      const S = () => L.flashSound.state;
      const spawned = () => L.view.terrain.flashes.stats.spawned;
      const out = { title: btn && btn.title, pressed0: btn && btn.getAttribute('aria-pressed'), on0: L.sound.on, ctx0: L.sound.state.context,
        stored0: localStorage.getItem('utxo-landscape-sound') };
      L.follow.set(false);
      await L.seek(inData(tip)); await idle();
      L.controls.setPose(POSES.map); await sleep(600); await idle();
      L.playback.setSpeed('1');
      // Off: the flashes play, silently, and no audio context exists.
      { const f0 = spawned(); L.playback.play(); await sleep(1000); L.playback.pause(); await idle();
        out.off = { flashes: spawned() - f0, voices: S().totals.voices, created: S().created, context: L.sound.state.context }; }
      btn.click(); await sleep(150);
      out.on = { pressed: btn.getAttribute('aria-pressed'), on: L.sound.on, context: L.sound.state.context,
        stored: localStorage.getItem('utxo-landscape-sound'), toast: document.getElementById('toast').textContent };
      // 1x from above the most recent blocks.
      { const v0 = S().totals.voices, fr0 = S().totals.frames; let maxLevel = 0, onScreen = 0, voiced = 0, minLead = Infinity;
        L.playback.play();
        for (let i = 0; i < 40; i++) { await sleep(50); const lf = S().lastFrame; if (lf) { maxLevel = Math.max(maxLevel, lf.maxLevel); onScreen = Math.max(onScreen, lf.onScreen); voiced = Math.max(voiced, lf.voiced); minLead = Math.min(minLead, lf.lead); } }
        L.playback.pause(); await idle();
        out.play = { voices: S().totals.voices - v0, frames: S().totals.frames - fr0, maxLevel, onScreen, voiced, minLead, dRef: S().dRef, created: S().created, mode: S().mode }; }
      // Max: dense frames mix hundreds of ticks into one buffer each.
      { let voiced = 0, gain = 0; const t0 = S().totals; L.playback.setSpeed('max'); L.playback.play();
        for (let i = 0; i < 30; i++) { await sleep(50); const lf = S().lastFrame; if (lf) { voiced = Math.max(voiced, lf.voiced); gain = Math.max(gain, lf.gain); } }
        L.playback.pause(); L.playback.setSpeed('1'); await idle(); const t1 = S().totals;
        out.dense = { voiced, gain, mainMs: (t1.mainMs - t0.mainMs) / Math.max(1, t1.frames - t0.frames), perSecond: (t1.voices - t0.voices) / 1.5 }; }
      // Close to the ground the reference distance shrinks with the view (Max may have reached the tip).
      await L.seek(inData(tip - 10000)); await idle();
      L.controls.setPose(POSES.close); await sleep(600); await idle();
      L.playback.play(); await sleep(1500); L.playback.pause(); await idle();
      out.closeRef = S().dRef;
      // M turns it off: no clicks, and the context is suspended once the sound has faded.
      key('KeyM', { key: 'm' }); await sleep(100);
      out.m = { on: L.sound.on, pressed: btn.getAttribute('aria-pressed'), stored: localStorage.getItem('utxo-landscape-sound') };
      { const v1 = S().totals.voices, f1 = spawned(); L.playback.play(); await sleep(1000); L.playback.pause(); await idle(); await sleep(400);
        out.m.voices = S().totals.voices - v1; out.m.flashes = spawned() - f1; out.m.context = L.sound.state.context; }
      // Seeking and scrubbing stay silent with the sound on.
      key('KeyM', { key: 'm' }); await sleep(100);
      { const v2 = S().totals.voices;
        await L.seek(inData(tip - 30000)); await idle();
        for (const b of [600000, 650000, 700000]) { L.playback.scrubTo(inData(b)); await sleep(200); }
        L.playback.scrubEnd(inData(700000)); await sleep(300); await idle();
        out.seek = { voices: S().totals.voices - v2, on: L.sound.on }; }
      key('KeyH', { key: 'h' }); await sleep(150);
      out.help = [...document.querySelectorAll('#help dl div')].map((d) => d.textContent).find((t) => /Sound on or off/.test(t)) || null;
      L.ui.help.close(); await sleep(100);
      L.controls.setPose(POSES.map); await sleep(300); await idle();
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => [
      ['a Sound button in the timeline, off by default (' + v.title + ')',
        /^Sound: a click for each spend flash on screen/.test(v.title || '') && v.pressed0 === 'false' && !v.on0 && v.ctx0 === null && v.stored0 === null],
      ['off: ' + v.off.flashes + ' flashes played silently, no audio context', v.off.flashes > 0 && v.off.voices === 0 && !v.off.created && v.off.context === null],
      ['the button turns sound on: pressed, remembered, context ' + v.on.context + ', notice "' + v.on.toast + '"',
        v.on.pressed === 'true' && v.on.on && v.on.context === 'running' && v.on.stored === 'on' && /Sound on/.test(v.on.toast)],
      ['1x from above: ' + v.play.voices + ' ticks over ' + v.play.frames + ' frames (up to 4,000 a second), up to ' + v.play.onScreen + ' flashes on screen and ' + v.play.voiced + ' ticks in a frame, loudest ' + v.play.maxLevel.toFixed(2),
        v.play.voices >= 3000 && v.play.voices <= 8800 && v.play.onScreen > 0 && v.play.voiced <= 400 && v.play.maxLevel > 0 && v.play.maxLevel <= 1],
      ['every frame of ticks is queued well ahead of the audio clock (closest ' + (v.play.minLead * 1000).toFixed(1) + ' ms; the schedule aims for 120 and goes on from 15)', v.play.minLead >= 0.015],
      ['ticks are synthesized on the audio thread (' + v.play.mode + ')', v.play.mode === 'worklet'],
      ['the reference distance follows the view: ' + (v.play.dRef || 0).toFixed(1) + ' from above, ' + (v.closeRef || 0).toFixed(1) + ' near the ground',
        v.play.dRef >= 1 && v.play.dRef <= 1000 && v.closeRef > 0 && v.closeRef < v.play.dRef * 0.75],
      ['Max: ' + Math.round(v.dense.perSecond) + ' ticks a second, up to ' + v.dense.voiced + ' in a frame, ' + v.dense.mainMs.toFixed(2) + ' ms of page time a frame on average (density gain up to ' + v.dense.gain.toFixed(2) + ')',
        v.dense.voiced >= 30 && v.dense.perSecond > 1000 && v.dense.mainMs < 0.5 && v.dense.gain > 0 && v.dense.gain <= 2],
      ['M turns it off: released, remembered, no clicks for ' + v.m.flashes + ' flashes, context ' + v.m.context,
        !v.m.on && v.m.pressed === 'false' && v.m.stored === 'off' && v.m.flashes > 0 && v.m.voices === 0 && v.m.context === 'suspended'],
      ['seeking and scrubbing stay silent (' + v.seek.voices + ' clicks)', v.seek.on && v.seek.voices === 0],
      ['help lists M and the Sound button', !!v.help && /M/.test(v.help) && /Sound button/.test(v.help)],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'fun',
    optIn: 'games',
    shot: 'fun.png',
    timeout: 120000,
    script: `const takeoffDone = async () => { const t = performance.now(); while (L.plane.takingOff && performance.now() - t < 4000) await sleep(30); };
      const stored = () => JSON.parse(localStorage.getItem('utxo-landscape-fun') || '{}');
      const live = () => L.plane.game.state.coins.filter((c) => c.gone == null);
      localStorage.removeItem('utxo-landscape-fun');
      await L.seek(inData(314000)); await idle();
      L.controls.setPose({ x: Math.min(150, tip / 1000 - 40), y: 14, z: 120, yaw: -70, pitch: -14 }); await sleep(400); await idle();
      const out = {};
      document.querySelector('#timeline [data-act="fly"]').click(); await sleep(150);
      out.menu = { open: L.fun.open, crafts: [...document.querySelectorAll('#fun [data-craft]')].map((b) => b.dataset.craft + '=' + b.getAttribute('aria-pressed')),
        best: document.querySelector('#fun [data-play="stack-sats"] .pl-meta').textContent };
      document.querySelector('#fun [data-craft="bird"]').click(); await sleep(100);
      out.chose = { open: L.fun.open, craft: L.plane.craft, pressed: document.querySelector('#fun [data-craft="bird"]').getAttribute('aria-pressed'), stored: stored().craft };
      document.querySelector('#fun [data-play="free"]').click(); await sleep(50);
      out.free = { open: L.fun.open, mode: L.controls.mode };
      await takeoffDone(); await sleep(400);
      const pivots = L.plane.model.getObjectByName('bird').children.filter((o) => o.type === 'Group');
      const z0 = pivots.length ? pivots[1].rotation.z : NaN; await sleep(90); const z1 = pivots.length ? pivots[1].rotation.z : NaN;
      out.bird = { craft: L.plane.state.craft, shown: L.plane.model.getObjectByName('bird').visible && !L.plane.model.getObjectByName('plane').visible,
        speed: L.plane.state.speed, head: document.querySelector('#planekeys .eyebrow').textContent, flapping: Math.abs(z1 - z0) > 0.01,
        clearance: L.plane.state.y - L.view.heightAt(L.plane.state.x, L.plane.state.z) };
      // Down to the ground: the bird skims at its 0.06 clearance.
      { const st = L.plane.state; st.y = L.view.heightAt(st.x, st.z) + 0.4; st.pitch = -1.2; st.camPitch = -1.2;
        const t = performance.now(); while (st.y - L.view.heightAt(st.x, st.z) > 0.1 && performance.now() - t < 4000) await sleep(30);
        out.bird.low = st.y - L.view.heightAt(st.x, st.z);
        // Climb clear of the columns before the jet takes over (it bumps on rises over 0.2).
        Object.assign(st, { y: st.y + 8, pitch: 0, camPitch: 0, bank: 0 }); }
      key('KeyC', { key: 'c' }); await sleep(100);
      out.jet = { craft: L.plane.state.craft, shown: L.plane.model.getObjectByName('jet').visible && !L.plane.model.getObjectByName('bird').visible, stored: stored().craft,
        head: document.querySelector('#planekeys .eyebrow').textContent, sound: L.plane.sound.state.target };
      await sleep(2500); out.jet.speed = L.plane.state.speed;
      key('Enter', { key: 'Enter' }); await sleep(50);
      out.started = L.plane.game.active;
      const t0 = performance.now();
      while (live().length < 10 && performance.now() - t0 < 3000) await sleep(30);
      out.coins = { ms: Math.round(performance.now() - t0), n: live().length, meshes: L.plane.coins ? L.plane.coins.children.filter((m) => m.visible).length : 0,
        hud: document.querySelector('#planehud .ph-game').textContent };
      key('KeyC', { key: 'c' }); await sleep(50); out.craftDuringRun = L.plane.state.craft;
      // Fly at a coin: just in front of it at its height, heading for it (collision off for this pass).
      const coin = live()[0]; const st = L.plane.state;
      L.settings.set('camera.collision', false);
      Object.assign(st, { x: coin.x, z: coin.z + 2, y: coin.y, yaw: 0, camYaw: 0, pitch: 0, camPitch: 0, bank: 0, mouseX: 0, mouseY: 0 });
      const t1 = performance.now();
      while (L.plane.game.state.collected === 0 && performance.now() - t1 < 2000) await sleep(16);
      L.settings.set('camera.collision', true);
      out.hit = { collected: L.plane.game.state.collected, score: L.plane.game.state.score, value: coin.value, pops: [...document.querySelectorAll('#funpops .ph-pop')].map((e) => e.textContent),
        hud: document.querySelector('#planehud .ph-game').textContent };
      // Follow the trail like a player: aim at the nearest coin ahead every frame for 6 s.
      { const c0 = L.plane.game.state.collected; const t2 = performance.now(); let most = 0;
        while (performance.now() - t2 < 6000 && L.plane.game.active) {
          const lv = live(); most = Math.max(most, lv.length);
          const target = lv.filter((k) => (k.x - st.x) * -Math.sin(st.yaw) + (k.z - st.z) * -Math.cos(st.yaw) > -0.3)
            .sort((u, w) => Math.hypot(u.x - st.x, u.z - st.z) - Math.hypot(w.x - st.x, w.z - st.z))[0];
          if (target) {
            const dx = target.x - st.x, dz = target.z - st.z, d = Math.hypot(dx, dz);
            Object.assign(st, { yaw: Math.atan2(-dx, -dz), pitch: Math.max(-1, Math.min(1, Math.atan2(target.y - st.y, Math.max(d, 0.5)))), bank: 0, mouseX: 0, mouseY: 0 });
          }
          await frame();
        }
        out.follow = { coins: L.plane.game.state.collected - c0, most, bumps: st.bumps }; }
      L.plane.game.stop(); await sleep(150);
      const p0 = { x: st.x, z: st.z }; await sleep(300);
      out.card = { open: L.fun.card, text: document.getElementById('funcard').textContent, mode: L.controls.mode, active: L.plane.game.active,
        flying: Math.hypot(st.x - p0.x, st.z - p0.z) > 0.5, best: stored().best && stored().best['stack-sats'] && stored().best['stack-sats'].jet };
      document.querySelector('#fun').hidden = true;
      document.querySelector('#funcard [data-card="again"]').click(); await sleep(150);
      out.again = { active: L.plane.game.active, score: L.plane.game.state.score, card: L.fun.card, mode: L.controls.mode };
      document.querySelector('#timeline [data-act="fly"]').click(); await sleep(150);
      out.landed = { open: L.fun.open, mode: L.controls.mode, active: L.plane.game.active };
      document.querySelector('#timeline [data-act="fly"]').click(); await sleep(150);
      out.menuInFlight = { open: L.fun.open, mode: L.controls.mode, active: L.plane.game.active,
        best: document.querySelector('#fun [data-play="stack-sats"] .pl-meta').textContent };
      L.fun.toggle();
      key('Enter', { key: 'Enter' }); await sleep(50);
      out.enterInMap = L.controls.mode;
      L.plane.takeoff(); await takeoffDone(); key('Enter', { key: 'Enter' }); await sleep(100); L.plane.game.stop(); await sleep(100);
      document.querySelector('#funcard [data-card="land"]').click(); await sleep(400);
      out.land = { mode: L.controls.mode, card: L.fun.card, coins: live().length, model: L.plane.model.visible };
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => [
      ['the Fun menu opens with three crafts, the plane chosen, no stack yet (' + v.menu.crafts.join(' ') + ')',
        v.menu.open && v.menu.crafts.join(' ') === 'plane=true bird=false jet=false' && v.menu.best === 'No stack yet'],
      ['choosing the bird keeps the menu open and remembers it', v.chose.open && v.chose.craft === 'bird' && v.chose.pressed === 'true' && v.chose.stored === 'bird'],
      ['Free flight closes the menu and takes off', !v.free.open && v.free.mode === 'plane'],
      ['the bird flies: its model shown, flapping, at most 4 units/s (' + v.bird.speed.toFixed(2) + ')',
        v.bird.craft === 'bird' && v.bird.shown && v.bird.flapping && v.bird.speed <= 4 && v.bird.head === 'Bird'],
      ['the bird dives to skim the ground (' + v.bird.low.toFixed(3) + ' above it, from ' + v.bird.clearance.toFixed(2) + ')', v.bird.low >= 0.059 && v.bird.low < 0.2],
      ['C switches to the jet in flight and remembers it', v.jet.craft === 'jet' && v.jet.shown && v.jet.stored === 'jet' && v.jet.head === 'Jet'],
      ['the jet speeds up past the bird (' + v.jet.speed.toFixed(1) + ' units/s)', v.jet.speed > 4],
      ['Enter starts Stack sats and a coin trail appears at once (' + v.coins.n + ' coins, ' + v.coins.meshes + ' drawn, after ' + v.coins.ms + ' ms)',
        v.started && v.coins.n >= 10 && v.coins.ms < 1000 && v.coins.meshes >= v.coins.n],
      ['the HUD shows the run (' + v.coins.hud + ')', /^Stack sats \u00b7 [01]:\d\d \u00b7 0 BTC \u00b7 0 coins$/.test(v.coins.hud)],
      ['C does not change the craft during a run', v.craftDuringRun === 'jet'],
      ['flying through a coin stacks its row amount and pops it (' + v.hit.pops.join(' ') + '; ' + v.hit.hud + ')',
        v.hit.collected >= 1 && v.hit.score >= v.hit.value && v.hit.value > 0 && v.hit.pops.length >= 1 && /^\+/.test(v.hit.pops[0]) && / [1-8] coins?$/.test(v.hit.hud)],
      ['following the trails for 6 s collects many coins (' + v.follow.coins + ', up to ' + v.follow.most + ' out at once, ' + v.follow.bumps + ' bumps)', v.follow.coins >= 8 && v.follow.most >= 12],
      ['the end card shows the stack and the new best, the craft flies on (' + v.card.text + ')',
        v.card.open && !v.card.active && v.card.mode === 'plane' && v.card.flying && /^Stack sats \u00b7 JetStacked /.test(v.card.text) && /New best with the Jet/.test(v.card.text) && !!v.card.best && v.card.best.sats > 0],
      ['Again restarts from zero', v.again.active && v.again.score === 0 && !v.again.card && v.again.mode === 'plane'],
      ['the lit Fly button lands and ends the run; the next click opens the menu with the best',
        !v.landed.open && v.landed.mode === 'map' && !v.landed.active && v.menuInFlight.open && v.menuInFlight.mode === 'map' && /^Best /.test(v.menuInFlight.best)],
      ['Enter does nothing in map mode', v.enterInMap === 'map'],
      ['Land returns to map mode, card closed, coins gone', v.land.mode === 'map' && !v.land.card && v.land.coins === 0 && !v.land.model],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'follow',
    shot: 'follow.png',
    timeout: 120000,
    script: `const out = {};
      const btn = document.querySelector('#timeline [data-act="follow"]');
      out.button = !!btn;
      // Pose change of everything but x (y, z, yaw, pitch).
      const offAxis = (a, b) => Math.max(Math.abs(a.y - b.y), Math.abs(a.z - b.z), Math.abs(a.yaw - b.yaw), Math.abs(a.pitch - b.pitch));
      const settle = async () => { await idle(); await sleep(1500); };
      // Play at 1x for ms; returns the camera's x shift against the tip's after the glide settles.
      async function playFor(ms, track = null) {
        const b0 = L.replay.block; const c0 = L.controls.getPose();
        L.playback.setSpeed('1'); L.playback.play();
        if (track) {
          const t0 = performance.now(); let lastX = c0.x; let still = 0;
          while (performance.now() - t0 < ms) {
            await frame();
            const t = performance.now(); const x = L.controls.getPose().x;
            if (t - t0 > 1000) { if (x === lastX) still++; track.frames++; track.samples.push([t, x, L.replay.block]); }
            lastX = x;
          }
          track.still = still;
        } else await sleep(ms);
        L.playback.pause(); await settle();
        const c1 = L.controls.getPose();
        return { blocks: L.replay.block - b0, dx: c1.x - c0.x, off: offAxis(c0, c1) };
      }
      await L.seek(inData(400000)); await idle();
      const tx = L.replay.block / 1000;
      const place = (x, z, up, yaw, pitch) => L.controls.setPose({ x, y: L.view.heightAt(x, z) + up, z, yaw, pitch });
      place(tx - 5, 185, 8, -50, -28); await sleep(300); await idle();
      // N turns following on without moving the camera.
      const p0 = L.controls.getPose();
      key('KeyN', { key: 'n' }); await frame(); await frame();
      const p1 = L.controls.getPose();
      out.on = { active: L.follow.active, pressed: btn && btn.getAttribute('aria-pressed'), moved: Math.max(Math.abs(p1.x - p0.x), offAxis(p0, p1)),
        hash: L.hash().includes('follow=1') };
      // 1x for 5 s: the camera moves on every frame and travels as far as the tip.
      const track = { frames: 0, samples: [] };
      out.play = await playFor(5000, track);
      const s = track.samples; const a = s[0]; const z = s[s.length - 1];
      out.play.still = track.still; out.play.frames = track.frames;
      out.play.window = { cam: z[1] - a[1], tip: (z[2] - a[2]) / 1000 };
      // A paused step of one block moves the camera one block's width.
      const q0 = L.controls.getPose(); key('BracketRight', { key: ']' }); await settle();
      out.step = L.controls.getPose().x - q0.x;
      // A seek moves the camera as far as the tip went (y only rises for ground clearance).
      const across = (a, b) => Math.max(Math.abs(a.z - b.z), Math.abs(a.yaw - b.yaw), Math.abs(a.pitch - b.pitch));
      { const c0 = L.controls.getPose(); const b0 = L.replay.block; await L.seek(b0 + 5000); await settle(); await sleep(2000);
        const c1 = L.controls.getPose(); out.seek = { blocks: L.replay.block - b0, dx: c1.x - c0.x, off: across(c0, c1), dy: c1.y - c0.y }; }
      // Dragging the scrubber: the camera moves with each seek while dragging and ends as far
      // as the tip went after the release.
      { const s = document.querySelector('.tl-scrub'); const c0 = L.controls.getPose(); const b0 = L.replay.block;
        const marks = [b0 + 8000, b0 + 16000, b0 + 24000]; let mid = null; let midScrubbing = null;
        for (const m of marks) {
          s.value = String(m); s.dispatchEvent(new Event('input', { bubbles: true }));
          if (mid === null) {
            // Still dragging: wait for the first scrub seek to land, then see the camera follow.
            const t = performance.now(); while (L.replay.block === b0 && performance.now() - t < 6000) await sleep(50);
            await sleep(800); mid = L.controls.getPose().x - c0.x; midScrubbing = L.playback.state.scrubbing;
          } else await sleep(700);
        }
        const want = b0 + 24123; s.value = String(want); s.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(300); await settle(); await sleep(2500);
        const c1 = L.controls.getPose(); out.scrub = { want, block: L.replay.block, blocks: L.replay.block - b0, dx: c1.x - c0.x, mid, midScrubbing, off: across(c0, c1) }; }
      // The block field moves it too.
      { const bi = document.querySelector('.tl-block'); const c0 = L.controls.getPose(); const b0 = L.replay.block;
        bi.focus(); bi.value = String(b0 - 1500); bi.dispatchEvent(new Event('change', { bubbles: true })); await sleep(200); await settle(); await sleep(1000);
        const c1 = L.controls.getPose(); out.blockInput = { blocks: L.replay.block - b0, dx: c1.x - c0.x }; }
      // Places sets the camera itself: following starts again from the place's pose.
      { const p = await L.flyTo(inData(314000)); await settle();
        const want = p.block / 1000 - 9 + 75 * Math.sin(28 * Math.PI / 180) * Math.cos(30 * Math.PI / 180);
        out.place = { block: L.replay.block, placeBlock: p.block, x: L.controls.getPose().x, want, lag: L.follow.lag, active: L.follow.active }; }
      // Flight mode follows the same way.
      L.controls.setMode('flight'); await sleep(200);
      out.flight = await playFor(2500); out.flight.mode = L.controls.mode;
      L.controls.setMode('map'); await sleep(200);
      // Plane mode holds following; landing does not jump, and following resumes after it.
      L.controls.setMode('plane');
      { const t = performance.now(); while (L.plane.takingOff && performance.now() - t < 4000) await sleep(30); }
      L.playback.play(); await sleep(1500); L.playback.pause(); await idle();
      out.plane = { active: L.follow.active, mode: L.controls.mode };
      const g0 = L.controls.getPose(); L.plane.land(); await frame(); await frame(); await frame(); await sleep(500);
      const g1 = L.controls.getPose(); out.plane.landing = Math.max(Math.abs(g1.x - g0.x), Math.abs(g1.y - g0.y), Math.abs(g1.z - g0.z));
      out.plane.after = await playFor(2500);
      // Export carries following; the button turns it off; a link with follow=1 turns it on.
      const json = await L.panel.exportJSON({ download: false }); out.exported = json && json.view && json.view.follow;
      btn.click(); await frame();
      out.off = { active: L.follow.active, pressed: btn.getAttribute('aria-pressed') };
      await sleep(500); out.off.hash = L.hash().includes('follow=1');
      location.hash = '#b=' + L.replay.block + '&follow=1'; await sleep(300);
      out.link = { active: L.follow.active, pressed: btn.getAttribute('aria-pressed') };
      // Screenshot: following on (turned on with the button) above the tip in map mode.
      L.follow.set(false); btn.click(); await frame();
      out.clicked = { active: L.follow.active, pressed: btn.getAttribute('aria-pressed') };
      place(L.replay.block / 1000 - 16, 200, 20, -55, -30); await sleep(300); await idle(); await sleep(800);
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => [
      ['Follow button in the timeline', v.button],
      ['N turns following on without moving the camera (' + v.on.moved + ')', v.on.active && v.on.pressed === 'true' && v.on.moved === 0],
      ['the link records follow=1', v.on.hash],
      ['1x: the camera travels as far as the tip (' + v.play.dx.toFixed(4) + ' for ' + v.play.blocks + ' blocks)',
        v.play.blocks > 100 && Math.abs(v.play.dx - v.play.blocks / 1000) < 0.002],
      ['1x: only x changes (' + v.play.off + ')', v.play.off < 1e-6],
      ['1x: the camera keeps pace with the tip (camera ' + v.play.window.cam.toFixed(4) + ', tip ' + v.play.window.tip.toFixed(4) + ' over the last 4 s)',
        Math.abs(v.play.window.cam - v.play.window.tip) < 0.02],
      ['1x: the camera moves on every frame (' + v.play.still + ' still of ' + v.play.frames + ')', v.play.frames > 30 && v.play.still <= 2],
      ['a paused 1-block step moves the camera one block (' + v.step.toFixed(6) + ')', Math.abs(v.step - 0.001) < 1e-4],
      ['a seek moves the camera as far as the tip (' + v.seek.dx.toFixed(4) + ' for ' + v.seek.blocks + ' blocks)',
        v.seek.blocks === 5000 && Math.abs(v.seek.dx - 5) < 0.002 && v.seek.off < 1e-6 && v.seek.dy >= 0],
      ['the scrubber moves the camera while dragging (' + v.scrub.mid.toFixed(3) + ') and as far as the tip after the release (' +
        v.scrub.dx.toFixed(4) + ' for ' + v.scrub.blocks + ' blocks)',
        v.scrub.block === v.scrub.want && v.scrub.midScrubbing === true && v.scrub.mid > 1 && Math.abs(v.scrub.dx - v.scrub.blocks / 1000) < 0.002 && v.scrub.off < 1e-6],
      ['the block field moves the camera as far as the tip (' + v.blockInput.dx.toFixed(4) + ' for ' + v.blockInput.blocks + ' blocks)',
        v.blockInput.blocks === -1500 && Math.abs(v.blockInput.dx + 1.5) < 0.002],
      ['Places puts the camera at the place, not shifted by the seek (x ' + v.place.x.toFixed(3) + ', place pose ' + v.place.want.toFixed(3) + ')',
        v.place.active && v.place.block === v.place.placeBlock && Math.abs(v.place.x - v.place.want) < 1e-3 && v.place.lag === 0],
      ['flight mode follows the tip (' + v.flight.dx.toFixed(4) + ' for ' + v.flight.blocks + ' blocks)',
        v.flight.mode === 'flight' && v.flight.blocks > 50 && Math.abs(v.flight.dx - v.flight.blocks / 1000) < 0.002],
      ['plane mode keeps following on; landing does not jump (' + v.plane.landing + ')', v.plane.active && v.plane.mode === 'plane' && v.plane.landing < 1e-9],
      ['following resumes after landing (' + v.plane.after.dx.toFixed(4) + ' for ' + v.plane.after.blocks + ' blocks)',
        v.plane.after.blocks > 50 && Math.abs(v.plane.after.dx - v.plane.after.blocks / 1000) < 0.002],
      ['export carries following', v.exported === true],
      ['the button turns following off', !v.off.active && v.off.pressed === 'false' && !v.off.hash],
      ['a link with follow=1 turns it on', v.link.active && v.link.pressed === 'true'],
      ['the button turns following on', v.clicked.active && v.clicked.pressed === 'true'],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'hash-export-import',
    hash: '#b=BLOCK&mode=map&cam=290.000,30.000,180.000,20.00,-25.00&preset=Film',
    script: `await idle();
      const want = Number(new URLSearchParams(location.hash.slice(1)).get('b'));
      const p = L.controls.getPose();
      const out = { block: L.replay.block, want, look: L.settings.look, quality: L.settings.quality, pose: p,
        deviceQuality: L.startup ? L.startup.preset : 'High' };
      const json = await L.panel.exportJSON({ download: false }); out.exportView = json && json.view;
      await L.seek(inData(150000)); await idle(); L.controls.setPose({ x: 50, y: 80, z: 300, yaw: 0, pitch: -40 }); L.settings.setLook('Landscape'); L.settings.setQuality('Balanced'); await sleep(200);
      await L.panel.importJSON(json, 'check.json'); await sleep(300); await idle();
      const q = L.controls.getPose(); out.after = { block: L.replay.block, look: L.settings.look, quality: L.settings.quality, x: q.x, z: q.z };
      L.settings.set('display.hud', false); L.settings.set('amp.measure', 'count'); await sleep(200);
      out.hudHidden = document.getElementById('hud').hidden; out.measures = L.replay.measures; L.settings.set('display.hud', true);
      out.hash = L.hash();
      return out;`,
    expect: (v) => [
      ['link restores the block', v.block === v.want],
      ['a link from before looks (preset=Film) opens BitcoinTimelapse.com at this device\'s quality (' + v.quality + ')', v.look === 'BitcoinTimelapse.com' && v.quality === v.deviceQuality],
      ['link restores the camera', Math.abs(v.pose.x - 290) < 1e-3 && Math.abs(v.pose.yaw - 20) < 1e-3],
      ['export carries the view', !!(v.exportView && v.exportView.b === v.want)],
      ['import restores block, look, quality and camera', v.after.block === v.want && v.after.look === 'BitcoinTimelapse.com' && v.after.quality === v.quality && Math.abs(v.after.x - 290) < 1e-3],
      ['the address names the look by its current name and no quality', /(^|&|#)look=BitcoinTimelapse\.com(&|$)/.test(v.hash) && !/(^|&|#)preset=/.test(v.hash)],
      ['display.hud hides the HUD', v.hudHidden],
      ['amp.measure reaches the worker', v.measures && v.measures.height === 'count'],
    ],
  },
  {
    // Guide links and links shared from a fast desktop used to force their quality on every
    // device. A phone opening such a link keeps its own quality and display settings.
    name: 'link-quality',
    mobile: { width: 390, height: 844, dpr: 3 },
    query: 'startup=adaptive',
    hash: '#b=BLOCK&mode=map&cam=290.000,30.000,180.000,20.00,-25.00&preset=Ultra&look=Golden+hour&light.cascades=4&camera.fov=40',
    shot: 'link-quality-phone.png',
    script: `await idle(); await sleep(500);
      const S = L.settings;
      return { quality: S.quality, look: S.look, fov: S.get('camera.fov'), cascades: S.get('light.cascades'),
        autoScale: S.get('display.autoScale'), startup: L.startup ? L.startup.preset : null, hash: L.hash(),
        block: L.replay.block, want: Number(new URLSearchParams(location.hash.slice(1)).get('b')), frameError: L.frameError || null };`,
    expect: (v) => [
      ['a phone opening an Ultra link stays at its own quality (' + v.quality + ')', v.startup === 'Performance' && v.quality === 'Performance'],
      ['the link still sets the block, look and view settings', v.block === v.want && v.look === 'Golden hour' && v.fov === 40],
      ['device settings in the link are left to the phone', v.cascades !== 4 && v.autoScale === true],
      ['the address names no quality', !/(^|[#&])preset=/.test(v.hash) && /look=Golden\+hour/.test(v.hash)],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'touch',
    mobile: { width: 390, height: 844, dpr: 3 },
    shot: 'touch-phone.png',
    timeout: 120000,
    script: `const { Vector3 } = await import('three');
      const proj = (p) => { const v = new Vector3(p.x, p.y, p.z).project(L.view.camera); const r = canvas.getBoundingClientRect(); return [r.left + (v.x + 1) / 2 * r.width, r.top + (1 - v.y) / 2 * r.height]; };
      const off = (p, x, y) => { const s = proj(p); return Math.hypot(s[0] - x, s[1] - y); };
      const touch = (steps) => new Promise((resolve) => { const id = String(Math.random()); window.__cdpTouchDone = (i, err) => { if (i === id) resolve(err); }; window.__cdpTouch(JSON.stringify({ id, steps })); });
      const pts = (list) => list.map(([x, y], i) => ({ x, y, id: i + 1 }));
      // Fingers from 'from' to 'to' ([[x, y], ...]) in n moves, one frame apart.
      const path = (from, to, n = 14) => { const s = []; for (let i = 1; i <= n; i++) s.push({ type: 'touchMove', points: pts(from.map(([x, y], k) => [x + (to[k][0] - x) * i / n, y + (to[k][1] - y) * i / n])), wait: 16 }); return s; };
      const gesture = async (from, to, n) => touch([{ type: 'touchStart', points: pts(from), wait: 30 }, ...path(from, to, n), { type: 'touchEnd', points: [], wait: 60 }]);
      const tapAt = (x, y) => [{ type: 'touchStart', points: pts([[x, y]]), wait: 40 }, { type: 'touchEnd', points: [], wait: 0 }];
      const pose = () => L.controls.getPose();
      const camPos = () => L.view.camera.position.clone();
      const home = async () => { await L.flyTo(inData(314000)); await idle(); await sleep(800); };
      const out = { errors: [] };
      const run = async (f) => { const e = await f(); if (e) out.errors.push(e); };
      await home();
      { const p = L.view.pick(195, 500); await run(() => gesture([[195, 500]], [[235, 560]])); await sleep(100); out.panPx = p ? off(p, 235, 560) : null; }
      await home();
      { const p = L.view.pick(195, 480); const d0 = camPos().distanceTo(p); await run(() => gesture([[155, 480], [235, 480]], [[115, 480], [275, 480]])); await sleep(100);
        out.pinch = { px: off(p, 195, 480), ratio: d0 / camPos().distanceTo(p) }; }
      await home();
      { const p = L.view.pick(195, 480); const pa = L.view.pick(135, 480); const y0 = pose().yaw; const r = 60, t = 30 * Math.PI / 180;
        await run(() => gesture([[195 - r, 480], [195 + r, 480]], [[195 - r * Math.cos(t), 480 - r * Math.sin(t)], [195 + r * Math.cos(t), 480 + r * Math.sin(t)]], 18)); await sleep(100);
        // The ground under the left finger turns the same way as the finger (clockwise on screen).
        const s = proj(pa); const turn = Math.atan2(s[1] - 480, s[0] - 195) - Math.atan2(0, -60);
        const wrapped = Math.atan2(Math.sin(turn), Math.cos(turn));
        out.twist = { px: off(p, 195, 480), dYaw: pose().yaw - y0, contentTurn: wrapped * 180 / Math.PI }; }
      await home();
      { const p = L.view.pick(195, 520); const q0 = pose(); const d0 = p && camPos().distanceTo(p);
        await run(() => gesture([[135, 520], [255, 520]], [[135, 460], [255, 460]])); await sleep(100);
        const q1 = pose(); out.tilt = { dPitch: q1.pitch - q0.pitch, dYaw: q1.yaw - q0.yaw, distRatio: p ? camPos().distanceTo(p) / d0 : null }; }
      await home();
      { // Pinch, lift one finger, keep panning with the other: the ground under it must not jump.
        const a0 = [[155, 480], [235, 480]], a1 = [[145, 480], [245, 480]];
        await run(() => touch([{ type: 'touchStart', points: pts(a0), wait: 30 }, ...path(a0, a1, 8), { type: 'touchEnd', points: [{ x: 245, y: 480, id: 2 }], wait: 60 }]));
        const g = L.view.pick(145, 480);
        await run(() => touch([...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ type: 'touchMove', points: [{ x: 145 + i * 5, y: 480 + i * 6, id: 1 }], wait: 16 })), { type: 'touchEnd', points: [], wait: 60 }]));
        out.liftPx = g ? off(g, 185, 528) : null; }
      await home();
      { const p = L.view.pick(195, 470); const d0 = camPos().distanceTo(p); await run(() => touch([...tapAt(195, 470).map((s, i) => (i === 1 ? { ...s, wait: 90 } : s)), ...tapAt(195, 470)])); await sleep(2200);
        const r = canvas.getBoundingClientRect(); out.doubleTap = { centrePx: off(p, r.left + r.width / 2, r.top + r.height / 2), ratio: camPos().distanceTo(p) / d0 }; }
      await home();
      { const p = L.view.pick(195, 470); const d0 = camPos().distanceTo(p); await run(() => touch([{ type: 'touchStart', points: pts([[155, 470], [235, 470]]), wait: 70 }, { type: 'touchEnd', points: [], wait: 0 }])); await sleep(900);
        out.twoTap = { ratio: camPos().distanceTo(p) / d0 }; }
      await home();
      { const p = L.view.pick(195, 470); const d0 = camPos().distanceTo(p);
        await run(() => touch([...tapAt(195, 470).map((s, i) => (i === 1 ? { ...s, wait: 90 } : s)), { type: 'touchStart', points: pts([[195, 470]]), wait: 30 }, ...path([[195, 470]], [[195, 550]], 10), { type: 'touchEnd', points: [], wait: 60 }])); await sleep(500);
        out.tapDrag = { ratio: camPos().distanceTo(p) / d0, inspectorOpen: !document.getElementById('inspector').hidden }; }
      await home();
      { L.ui.inspector.close && L.ui.inspector.close(); const p = L.view.pick(195, 470); await run(() => touch(tapAt(195, 470))); await sleep(150); const early = !!(L.ui.inspector.current); await sleep(900);
        const c = L.ui.inspector.current; out.tap = { early, opened: !!c && !document.getElementById('inspector').hidden, hasCell: !!(c && Number.isInteger(c.col)) }; }
      { // The tapped cell stays visible beside the inspector sheet.
        const mk = document.getElementById('marker'); const sh = document.getElementById('inspector').getBoundingClientRect(); const m = mk.getBoundingClientRect();
        out.tap.marker = { hidden: mk.hidden, x: m.left, y: m.top, sheet: [sh.left, sh.top, sh.width] }; }
      L.ui.inspector.close(); await sleep(300);
      { // Pinch over the empty ground beyond the landscape, just below the horizon: the camera
        // must not be flung toward the far ground point (the old behaviour moved ~6x farther).
        L.controls.setPose({ x: 1150, y: 40, z: 100, yaw: -90, pitch: -2 }); await sleep(300);
        const onCanvas = (y) => document.elementFromPoint(155, y) === canvas && document.elementFromPoint(235, y) === canvas;
        const r = canvas.getBoundingClientRect(); let y = Math.round(r.top + r.height / 2) + 30;
        while (y < r.bottom - 120 && (L.view.pick(195, y) || !onCanvas(y))) y += 10;
        const sky = !L.view.pick(195, y) && onCanvas(y); const c0 = camPos();
        const edge = new Vector3((L.manifest.tip + 1) / 1000, 0, c0.z);
        await run(() => gesture([[155, y], [235, y]], [[115, y], [275, y]])); await sleep(100);
        out.background = { sky, y, moved: camPos().distanceTo(c0), edgeDist: c0.distanceTo(edge) }; }
      // Pinch with both fingers on the HUD card, then on the timeline: the page must not zoom.
      for (const id of ['hud', 'timeline']) {
        const h = document.getElementById(id).getBoundingClientRect(); const hy = h.top + Math.min(24, h.height / 2);
        const at = (f) => h.left + f * h.width;
        await run(() => gesture([[at(0.3), hy], [at(0.7), hy]], [[at(0.03), hy], [at(0.97), hy]])); await sleep(300);
      }
      out.pageScale = window.visualViewport ? visualViewport.scale : 1;
      out.fly = { button: !!document.querySelector('#timeline [data-act="fly"]'), fun: !!document.querySelector('#timeline [data-act="fun"]') };
      { const sb = document.querySelector('#timeline [data-act="sound"]'); const hb = document.querySelector('#timeline [data-act="help"]').getBoundingClientRect();
        out.sound = { button: !!sb, right: Math.round(hb.right), width: innerWidth }; }
      key('KeyT', { key: 't' }); await sleep(100); out.fly.mode = L.controls.mode;
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => [
      ['touch input delivered', v.errors.length === 0],
      ['one finger: the ground stays under the finger (' + (v.panPx ?? NaN).toFixed(2) + ' px)', v.panPx !== null && v.panPx < 1],
      ['pinch: the point between the fingers stays put (' + v.pinch.px.toFixed(2) + ' px) and zooms 2x (' + v.pinch.ratio.toFixed(2) + ')', v.pinch.px < 1.5 && Math.abs(v.pinch.ratio - 2) < 0.15],
      ['twist: clockwise 30 degrees turns the view 30 degrees (' + v.twist.dYaw.toFixed(1) + ') about the point between the fingers (' + v.twist.px.toFixed(2) + ' px)', Math.abs(v.twist.dYaw - 30) < 1.5 && v.twist.px < 1.5],
      ['twist: the ground turns with the fingers (' + v.twist.contentTurn.toFixed(1) + ' degrees clockwise)', v.twist.contentTurn > 10],
      ['two fingers up: tilts toward the horizon (' + v.tilt.dPitch.toFixed(1) + ' degrees) without turning or zooming', v.tilt.dPitch > 10 && Math.abs(v.tilt.dYaw) < 0.5 && v.tilt.distRatio !== null && Math.abs(v.tilt.distRatio - 1) < 0.02],
      ['lifting one finger keeps panning without a jump (' + (v.liftPx ?? NaN).toFixed(2) + ' px)', v.liftPx !== null && v.liftPx < 1.5],
      ['double tap: flies closer (' + v.doubleTap.ratio.toFixed(2) + ' of the distance) and centres the point (' + v.doubleTap.centrePx.toFixed(1) + ' px)', Math.abs(v.doubleTap.ratio - 0.35) < 0.05 && v.doubleTap.centrePx < 3],
      ['two-finger tap: zooms out 2x (' + v.twoTap.ratio.toFixed(2) + ')', Math.abs(v.twoTap.ratio - 2) < 0.15],
      ['double tap and drag down: zooms in (' + v.tapDrag.ratio.toFixed(2) + ') without inspecting', v.tapDrag.ratio < 0.65 && v.tapDrag.ratio > 0.4 && !v.tapDrag.inspectorOpen],
      ['tap: inspects after the double-tap window', !v.tap.early && v.tap.opened && v.tap.hasCell],
      ['tap: the inspected cell stays visible above the sheet (marker at ' + Math.round(v.tap.marker.y) + ' px, sheet from ' + Math.round(v.tap.marker.sheet[1]) + ' px)',
        !v.tap.marker.hidden && v.tap.marker.y > 0 && (v.tap.marker.y < v.tap.marker.sheet[1] - 8 || v.tap.marker.x < v.tap.marker.sheet[0] - 8)],
      ['pinch over empty ground: no fling (' + v.background.moved.toFixed(0) + ' units, landscape edge ' + v.background.edgeDist.toFixed(0) + ' away)', v.background.sky && v.background.moved > 1 && v.background.moved < 0.6 * v.background.edgeDist],
      ['the page itself never zooms', v.pageScale === 1],
      ['touch-only: no Fly or Fun button and T does not take off', !v.fly.button && !v.fly.fun && v.fly.mode === 'map'],
      ['a Sound button on touch devices too, and the button row fits (help ends at ' + v.sound.right + ' of ' + v.sound.width + ' px)',
        v.sound.button && v.sound.right <= v.sound.width],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'owners',
    shot: 'owners.png',
    // Pixel counts assume High; an online first visit starts at Balanced (ui/online.js).
    query: 'startup=high',
    timeout: 120000,
    // The owner layer, when the server has owner data (serve.mjs --owners, or the Worker's
    // /owners/index.json); without it the check only confirms the Owners button stays hidden.
    script: `
      const out = {};
      const t0 = performance.now();
      while (!L.owners.manifest && performance.now() - t0 < 8000) await sleep(100);
      const btn = document.querySelector('#timeline [data-act="owners"]');
      out.available = !!L.owners.manifest;
      out.buttonShown = !!btn && !btn.hidden;
      if (!out.available) return out;
      const ent = L.owners.manifest.entities[0];
      out.entity = ent.id;
      await L.seek(tip); await idle();
      L.controls.setPose(POSES.map);
      const off = await settled(800, 15000);
      const mean = (g) => g.reduce((a, v) => a + v, 0) / g.length;
      btn.click(); await sleep(250);
      out.menuOpen = !document.getElementById('owners').hidden;
      document.querySelector('#owners [data-owner="' + ent.id + '"]').click();
      const t1 = performance.now();
      while (!(L.replay.meta && L.replay.meta.owners && L.replay.meta.owners.active) && performance.now() - t1 < 30000) await sleep(100);
      const meta = L.replay.meta && L.replay.meta.owners;
      out.active = !!(meta && meta.active);
      out.totals = meta && meta.entities ? meta.entities[0] : null;
      out.menuText = document.getElementById('owners').innerText;
      // The open menu follows Dim the rest when it changes elsewhere (a link, a film capture).
      L.settings.set('owners.dim', 0.5); await sleep(150);
      out.dimShown = (document.querySelector('#owners .ow-dim output') || {}).textContent || '';
      L.settings.set('owners.dim', 0.2); await sleep(150);
      // Dim the rest stops at 10% (darker is black shapes hiding the lit outputs); a link's lower value is raised.
      L.settings.set('owners.dim', 0.02); out.dimFloor = L.settings.get('owners.dim'); L.settings.set('owners.dim', 0.2);
      out.dimMin = (document.querySelector('#owners [data-dim]') || {}).min;
      // The Column width slider sets geo.columnWidth and shows it.
      const ws = document.querySelector('#owners [data-width]');
      if (ws) { ws.value = '2.5'; ws.dispatchEvent(new Event('input', { bubbles: true })); }
      out.widthSet = L.settings.get('geo.columnWidth');
      out.widthShown = ws ? ws.parentElement.querySelector('output').textContent : '';
      L.settings.set('geo.columnWidth', 1); await sleep(150);
      btn.click(); await sleep(100);
      const lit = await settled(800, 15000);
      out.hash = location.hash.includes('own=' + ent.id);
      out.legend = (document.querySelector('#legend .lg-owners') || {}).innerText || '';
      out.meanOff = Math.round(mean(off)); out.meanLit = Math.round(mean(lit));
      // A cell on screen that holds the owner's outputs: its pixel moves toward the owner's colour.
      let hit = null;
      for (let y = 60; y <= 820 && !hit; y += 10) for (let x = 40; x <= 1560 && !hit; x += 10) {
        const h = L.view.pick(x, y); if (!h) continue;
        const c = await L.replay.cell(h.level || 0, h.col, h.row, { load: false });
        if (c && c.owners && c.owners.some((o) => o.entity === 0)) hit = { x, y, level: h.level || 0, col: h.col, row: h.row };
      }
      out.found = !!hit;
      if (hit) {
        const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
        const chroma = (c) => { const s = c[0] + c[1] + c[2] || 1; return c.map((v) => v / s); };
        const away = (p) => { const a = chroma(p); const b = chroma(rgb(ent.color)); return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); };
        const pixel = async () => { const d = (await frameImage(1600, 900)).getContext('2d').getImageData(hit.x, hit.y, 1, 1).data; return [d[0], d[1], d[2]]; };
        out.pixelLit = await pixel();
        canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: hit.x, clientY: hit.y, pointerId: 9, pointerType: 'mouse', bubbles: true }));
        for (let i = 0; i < 6; i++) { await frame(); await sleep(60); }
        out.hover = (L.ui.hover.current && L.ui.hover.current.text) || '';
        // The inspector shows one L0 cell: one of the merged cell's that holds the owner's outputs.
        const Lv = L.grid.levels[hit.level];
        let l0 = null;
        for (let dc = 0; dc < 2 ** Lv.columnShift && !l0; dc++) for (let dr = 0; dr < 2 ** Lv.rowShift && !l0; dr++) {
          const col = hit.col * 2 ** Lv.columnShift + dc; const row = hit.row * 2 ** Lv.rowShift + dr;
          const c = await L.replay.cell(0, col, row);
          if (c && c.owners && c.owners.some((o) => o.entity === 0)) l0 = { col, row };
        }
        if (l0) {
          await L.ui.inspector.open({ l0Col: l0.col, l0Row: l0.row, shared: true, x: (l0.col + 0.5) * 0.064, z: (l0.row + 0.5) * 0.1 });
          await sleep(800);
        }
        out.inspector = (document.querySelector('#inspector .in-owners') || {}).innerText || '';
        L.ui.inspector.close();
        // Hide the rest: only the owner's outputs stay; unticking it brings back the dimmed view.
        L.settings.set('owners.only', true);
        await sleep(300);
        const only = await settled(800, 15000);
        out.onlyHash = location.hash.includes('owners.only=');
        out.onlyChanged = Math.round(gridDiff(lit, only) * 100) / 100;
        // Column width: over the newest edge, wider columns put more of the owner's outputs on screen.
        const pose0 = L.controls.getPose();
        const pw = L.controls.poseLookingAt({ x: tip / 1000 - 0.4, y: 0, z: 54 }, { distance: 14, yaw: 25, pitch: -38 });
        L.controls.setPose({ x: pw.position.x, y: pw.position.y, z: pw.position.z, yaw: pw.yaw, pitch: pw.pitch });
        // Bright pixels leaning toward the owner's hue: with the rest hidden its columns are the only bright
        // things, and the floor, the sky and white labels are dimmer or neutral (AgX turns a yellow pale, so
        // the hue alone would miss it).
        const tint = chroma(rgb(ent.color)).map((v) => v - 1 / 3);
        const litPx = async () => { const d = (await frameImage(1600, 900)).getContext('2d').getImageData(0, 0, 1600, 900).data; let n = 0; for (let i = 0; i < d.length; i += 4) { const s = d[i] + d[i + 1] + d[i + 2]; if (s > 480 && (d[i] / s - 1 / 3) * tint[0] + (d[i + 1] / s - 1 / 3) * tint[1] + (d[i + 2] / s - 1 / 3) * tint[2] > 0) n++; } return n; };
        await settled(800, 15000); out.widthPx1 = await litPx();
        L.settings.set('geo.columnWidth', 2.5); await settled(800, 15000); out.widthPx25 = await litPx();
        L.settings.set('geo.columnWidth', 1); L.controls.setPose(pose0); await settled(800, 15000);
        L.settings.set('owners.only', false);
        await sleep(300);
        out.onlyBack = Math.round(gridDiff(lit, await settled(800, 15000)) * 100) / 100;
        L.owners.set([]);
        await sleep(300);
        const after = await settled(800, 15000);
        out.restored = Math.round(gridDiff(off, after) * 100) / 100;
        out.pixelOff = await pixel();
        out.closer = away(out.pixelLit) < away(out.pixelOff);
      }
      // Flashes over the same blocks and view: with the owner lit, only its spends flash, larger.
      let flashes = 0;
      let px = 0;
      const unsubscribe = L.view.onFlashes((list) => { flashes += list.length; for (const f of list) px += f.minPx || 0; });
      L.controls.setPose({ x: 960, y: 150, z: 104, yaw: 0, pitch: -89 });
      const playFor = async () => {
        await L.seek(tip - 2400); await idle(); await sleep(500);
        flashes = 0; px = 0;
        L.playback.setSpeed('1'); L.playback.play();
        await sleep(4000);
        L.playback.pause(); await idle();
        return { n: flashes, px: flashes ? Math.round((px / flashes) * 10) / 10 : 0 };
      };
      ({ n: out.flashesAll, px: out.flashPxAll } = await playFor());
      L.owners.set([ent.id]);
      const t3 = performance.now();
      while (!(L.replay.meta && L.replay.meta.owners && L.replay.meta.owners.active) && performance.now() - t3 < 30000) await sleep(100);
      ({ n: out.flashesLit, px: out.flashPxLit } = await playFor());
      // A drained hot wallet is fresh coins, and every spent cell flashes: Binance's 2026 hack spent
      // 513 outputs in 305 cells of block 973,732, where the share kept for young coins allowed 100.
      if (ent.id === 'binance' && tip >= 973732) {
        await L.seek(973731); await idle();
        const pd = L.controls.poseLookingAt({ x: 973.6, y: 0, z: 54 }, { distance: 14, yaw: 25, pitch: -38 });
        L.controls.setPose({ x: pd.position.x, y: pd.position.y, z: pd.position.z, yaw: pd.yaw, pitch: pd.pitch });
        await settled(800, 15000);
        flashes = 0;
        L.playback.step(1);
        const t4 = performance.now();
        while (L.replay.block !== 973732 && performance.now() - t4 < 15000) await sleep(50);
        for (let i = 0; i < 10; i++) { await frame(); await sleep(30); }
        out.drainFlashes = flashes;
      }
      L.owners.set([]);
      unsubscribe();
      return out;`,
    expect: (v) => !v.available ? [['no owner data served: the Owners button stays hidden', !v.buttonShown]] : [
      ['the Owners button shows when owner data is served', v.buttonShown],
      ['the menu opens and its checkbox lights ' + v.entity, v.menuOpen && v.active],
      ['meta reports the owner\u2019s outputs at the tip: ' + JSON.stringify(v.totals), !!v.totals && v.totals.count > 0 && v.totals.sats > 0],
      ['the menu lists the totals', /outputs \u00b7 /.test(v.menuText || '')],
      ['the link keeps own=', v.hash],
      ['the legend names the owner: ' + JSON.stringify(v.legend), v.legend.length > 0],
      ['the rest dims (' + v.meanOff + ' \u2192 ' + v.meanLit + ' mean RGB)', v.meanLit < v.meanOff * 0.8],
      ['an owned cell is on screen', v.found],
      ['its pixel moves toward the owner colour: ' + JSON.stringify(v.pixelOff) + ' \u2192 ' + JSON.stringify(v.pixelLit), !!v.closer],
      ['the hover card lists the owner', /output/.test(v.hover || '') && (v.hover || '').toUpperCase().includes((v.entity || '').toUpperCase())],
      ['the inspector lists the owner: ' + JSON.stringify(v.inspector), /of .* outputs/.test(v.inspector || '')],
      ['Hide the rest changes the view (mean RGB difference ' + v.onlyChanged + ')', v.onlyChanged > 1],
      ['the link keeps owners.only', !!v.onlyHash],
      ['unticking Hide the rest restores the dimmed view (difference ' + v.onlyBack + ')', v.onlyBack < 3],
      ['turning it off restores the image (mean RGB difference ' + v.restored + ')', v.restored < 3],
      ['only the owner\u2019s spends flash: ' + v.flashesLit + ' flashes with it lit, ' + v.flashesAll + ' without', v.flashesAll > 0 && v.flashesLit * 3 < v.flashesAll],
      ['its flashes are larger: ' + v.flashPxLit + ' px minimum on average, against ' + v.flashPxAll + ' px', v.flashPxLit > 2 * v.flashPxAll],
      ['the open menu follows Dim the rest (' + v.dimShown + ')', v.dimShown === '50%'],
      ['Dim the rest stops at 10% (' + v.dimFloor + ', slider min ' + v.dimMin + ')', v.dimFloor === 0.1 && v.dimMin === '0.1'],
      ['the Column width slider sets the column width (' + v.widthSet + ', ' + v.widthShown + ')', v.widthSet === 2.5 && v.widthShown === '2.5\u00d7'],
      ['wider columns cover more of the screen: ' + v.widthPx1 + ' \u2192 ' + v.widthPx25 + ' owner-coloured pixels at width 1 and 2.5', v.widthPx1 > 1000 && v.widthPx25 > 1.3 * v.widthPx1],
      ['every spent cell of a drained hot wallet flashes (' + v.drainFlashes + ' at block 973,732)', v.drainFlashes === undefined || v.drainFlashes > 100],
    ],
  },
  {
    name: 'owners-group',
    shot: 'owners-group.png',
    timeout: 120000,
    // The small owners' shared row (ui/owners-menu.js ownerGroup), when the served owner data has
    // one: one row, one grey, one legend entry and one own= id for all of them.
    script: `
      const out = { members: [] };
      const t0 = performance.now();
      while (!L.owners.manifest && performance.now() - t0 < 8000) await sleep(100);
      if (!L.owners.manifest) return out;
      const ents = L.owners.manifest.entities;
      const total = ents.reduce((n, e) => n + (e.records || 0), 0);
      out.members = ents.flatMap((e, i) => (total && (e.records || 0) < total * 0.01 ? [i] : []));
      if (out.members.length < 2) return out;
      await L.seek(tip); await idle();
      L.controls.setPose(POSES.map);
      await settled(800, 15000);
      const btn = document.querySelector('#timeline [data-act="owners"]');
      btn.click(); await sleep(250);
      out.rows = document.querySelectorAll('#owners .ow-item').length;
      out.memberRows = out.members.filter((i) => document.querySelector('#owners [data-owner="' + ents[i].id + '"]')).length;
      document.querySelector('#owners [data-owner="other-exchanges"]').click();
      const t1 = performance.now();
      while (!(L.replay.meta && L.replay.meta.owners && L.replay.meta.owners.active) && performance.now() - t1 < 30000) await sleep(100);
      await sleep(300);
      out.visible = L.owners.visible.length;
      out.row = (document.querySelector('#owners [data-owner="other-exchanges"]').closest('.ow-item') || {}).innerText || '';
      btn.click(); await sleep(100);
      await settled(800, 15000);
      out.hash = (location.hash.match(/own=([^&]*)/) || [])[1] || '';
      out.legend = (document.querySelector('#legend .lg-owners') || {}).innerText || '';
      // A cell only group members hold: its pixel turns toward the group's grey and the hover card names its exchange.
      let hit = null;
      for (let y = 60; y <= 820 && !hit; y += 10) for (let x = 40; x <= 1560 && !hit; x += 10) {
        const h = L.view.pick(x, y); if (!h) continue;
        const c = await L.replay.cell(h.level || 0, h.col, h.row, { load: false });
        if (c && c.owners && c.owners.length && c.owners.every((o) => out.members.includes(o.entity))) hit = { x, y, names: c.owners.map((o) => ents[o.entity].name) };
      }
      out.found = !!hit;
      if (hit) {
        const pixel = async () => { const d = (await frameImage(1600, 900)).getContext('2d').getImageData(hit.x, hit.y, 1, 1).data; return [d[0], d[1], d[2]]; };
        const spread = (p) => Math.max(...p) - Math.min(...p);
        out.pixelLit = await pixel();
        canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: hit.x, clientY: hit.y, pointerId: 9, pointerType: 'mouse', bubbles: true }));
        for (let i = 0; i < 6; i++) { await frame(); await sleep(60); }
        const hover = (L.ui.hover.current && L.ui.hover.current.text) || '';
        out.hoverNames = hit.names.filter((n) => hover.toUpperCase().includes(n.toUpperCase()));
        L.owners.set([]); await sleep(300); await settled(800, 15000);
        out.pixelOff = await pixel();
        out.greyer = spread(out.pixelLit) < spread(out.pixelOff);
      }
      // A link naming the group, or any member, lights all of them.
      L.owners.set(['other-exchanges']); await sleep(200);
      out.fromLink = L.owners.visible.length;
      L.owners.set([ents[out.members[0]].id]); await sleep(200);
      out.fromMember = L.owners.visible.length;
      L.owners.set([]);
      return out;`,
    expect: (v) => v.members.length < 2 ? [['no group in the served owner data (fewer than two owners under 1% of the outputs)', true]] : [
      ['one row stands for the ' + v.members.length + ' small owners (' + v.rows + ' rows)', v.memberRows === 0 && v.rows < v.members.length],
      ['the row lights all of them', v.visible === v.members.length],
      ['the row shows what they hold: ' + JSON.stringify(v.row), /outputs \u00b7 /.test(v.row)],
      ['the link names the group once: own=' + v.hash, v.hash === 'other-exchanges'],
      ['the legend names it once: ' + JSON.stringify(v.legend), (v.legend.match(/Other exchanges/g) || []).length === 1],
      ['a cell only they hold is on screen', v.found],
      ['its pixel turns toward grey: ' + JSON.stringify(v.pixelOff) + ' \u2192 ' + JSON.stringify(v.pixelLit), !!v.greyer],
      ['the hover card names its exchange: ' + JSON.stringify(v.hoverNames), (v.hoverNames || []).length > 0],
      ['own=other-exchanges or a member lights all of them', v.fromLink === v.members.length && v.fromMember === v.members.length],
    ],
  },
  {
    name: 'types',
    shot: 'types.png',
    timeout: 120000,
    // The Types section, when the server has type data (serve.mjs --types, or the Worker's
    // /types/index.json): a second dataset in the Owners menu, lit one kind at a time.
    script: `
      const out = {};
      const t0 = performance.now();
      while (!L.owners.sets.some((s) => s.kind === 'types') && performance.now() - t0 < 8000) await sleep(100);
      const types = L.owners.sets.find((s) => s.kind === 'types');
      out.available = !!types;
      if (!types) return out;
      const exchanges = L.owners.sets.find((s) => s.kind === 'owners');
      const ent = types.manifest.entities[0];
      out.entity = ent.id;
      await L.seek(Math.min(tip, types.manifest.tip)); await idle();
      L.controls.setPose(POSES.map);
      await settled(800, 15000);
      const btn = document.querySelector('#timeline [data-act="owners"]');
      out.buttonShown = !!btn && !btn.hidden;
      if (exchanges) { L.owners.set([exchanges.manifest.entities[0].id]); await sleep(200); }
      btn.click(); await sleep(250);
      out.headings = [...document.querySelectorAll('#owners h3')].map((h) => h.firstChild.textContent.trim());
      document.querySelector('#owners [data-owner="' + ent.id + '"]').click();
      const lit = () => { const m = L.replay.meta && L.replay.meta.owners; return m && m.active && m.entities.length === types.manifest.entities.length; };
      const t1 = performance.now();
      while (!lit() && performance.now() - t1 < 30000) await sleep(100);
      await sleep(300);
      out.visible = L.owners.visible;
      out.checked = [...document.querySelectorAll('#owners [data-owner]:checked')].map((b) => b.dataset.owner);
      out.row = (document.querySelector('#owners [data-owner="' + ent.id + '"]').closest('.ow-item') || {}).innerText || '';
      out.sources = (document.querySelector('#owners .ow-sources') || {}).innerText || '';
      btn.click(); await sleep(100);
      await settled(800, 15000);
      out.hash = (location.hash.match(/own=([^&]*)/) || [])[1] || '';
      out.legend = (document.querySelector('#legend .lg-owners') || {}).innerText || '';
      if (exchanges) { L.owners.set([exchanges.manifest.entities[0].id]); await sleep(300); out.back = L.owners.visible; }
      L.owners.set([]);
      return out;`,
    expect: (v) => !v.available ? [['no type data on this server', true]] : [
      ['the Owners button is shown', v.buttonShown],
      ['the menu has a Types section: ' + JSON.stringify(v.headings), v.headings.includes('Types')],
      ['lighting a type leaves only it lit: ' + JSON.stringify(v.checked), v.checked.length === 1 && v.checked[0] === v.entity && v.visible.join() === v.entity],
      ['its row shows what it holds: ' + JSON.stringify(v.row), /outputs \u00b7 /.test(v.row)],
      ['the link names it: own=' + v.hash, v.hash === v.entity],
      ['the legend row is Types: ' + JSON.stringify(v.legend), /^types/i.test(v.legend)],
      ['the sources name the transaction list', /CRoCS/.test(v.sources)],
      ['lighting an owner replaces the type: ' + JSON.stringify(v.back), v.back === undefined || (v.back.length === 1 && v.back[0] !== v.entity)],
    ],
  },
  {
    name: 'owners-flat',
    shot: 'owners-flat.png',
    // Pixel counts assume High; an online first visit starts at Balanced (ui/online.js).
    query: 'startup=high',
    timeout: 180000,
    // Flatten the rest (owners.flat), when the server has owner data: heights and columns count
    // only the lit owner, every other cell keeps its colour, flat and dimmed, and near the camera
    // its terrain stays where the owner's columns stand.
    script: `
      const out = {};
      const t0 = performance.now();
      while (!L.owners.manifest && performance.now() - t0 < 8000) await sleep(100);
      out.available = !!L.owners.manifest;
      if (!out.available) return out;
      const ent = L.owners.manifest.entities[0];
      out.entity = ent.id;
      // On by default; the comparisons below start from the dimmed view with it off.
      out.byDefault = L.settings.get('owners.flat');
      L.settings.set('owners.flat', false);
      await L.seek(tip); await idle();
      L.controls.setPose(POSES.map);
      L.owners.set([ent.id]);
      const t1 = performance.now();
      while (!(L.replay.meta && L.replay.meta.owners && L.replay.meta.owners.active) && performance.now() - t1 < 30000) await sleep(100);
      const mean = (g) => g.reduce((a, v) => a + v, 0) / g.length;
      // Cells on screen with height, and flat ones (colour but no height).
      const kinds = () => {
        const k = { tall: 0, flat: 0 };
        for (let y = 60; y <= 820; y += 40) for (let x = 40; x <= 1560; x += 40) {
          const h = L.view.pick(x, y);
          if (h && h.value > 0) k.tall++;
          else if (h && h.colorValue > 0) k.flat++;
        }
        return k;
      };
      const dimmed = await settled(800, 15000);
      out.dimmed = kinds();
      out.hashOff = location.hash.includes('owners.flat=0');
      const btn = document.querySelector('#timeline [data-act="owners"]');
      btn.click(); await sleep(250);
      const box = document.querySelector('#owners [data-flat]');
      out.box = !!box;
      if (box) box.click();
      await sleep(300);
      out.setting = L.settings.get('owners.flat');
      out.dimEnabled = !(document.querySelector('#owners [data-dim]') || {}).disabled;
      btn.click(); await sleep(100);
      const flat = await settled(800, 15000);
      out.flat = kinds();
      out.legend = (document.querySelector('#legend .lg-owners') || {}).innerText || '';
      out.hash = !location.hash.includes('owners.flat=');
      out.flatChanged = Math.round(gridDiff(dimmed, flat) * 100) / 100;
      // The owner's own cells keep their height.
      let own = null;
      for (let y = 60; y <= 820 && !own; y += 10) for (let x = 40; x <= 1560 && !own; x += 10) {
        const h = L.view.pick(x, y); if (!h) continue;
        const c = await L.replay.cell(h.level || 0, h.col, h.row, { load: false });
        if (c && c.owners && c.owners.some((o) => o.entity === 0)) own = h;
      }
      out.ownHeight = own ? own.value : null;
      // Dim the rest still sets how bright the flat rest is.
      L.settings.set('owners.dim', 0.6);
      out.brighter = Math.round(mean(await settled(800, 15000)) - mean(flat));
      L.settings.set('owners.dim', 0.2);
      await settled(800, 15000);
      // Hide the rest wins: Flatten is disabled and the rest has no colour.
      L.settings.set('owners.only', true);
      btn.click(); await sleep(250);
      out.disabledUnderHide = !!(document.querySelector('#owners [data-flat]') || {}).disabled;
      btn.click(); await sleep(100);
      const hidden = await settled(800, 15000);
      out.hidden = kinds();
      out.hideDiffers = Math.round(gridDiff(hidden, flat) * 100) / 100;
      L.settings.set('owners.only', false);
      await settled(800, 15000);
      // Near the camera the heightfield gives way to columns, which stand only on cells with height:
      // the flat rest must keep its terrain there. Undimmed, a cut-out cell shows the grey ground
      // instead of its blue, so most pixels that are blue without columns must stay blue with them
      // (measured on o974310-20261104: 68% kept, 36% with the flat cells cut out).
      const pose0 = L.controls.getPose();
      const pw = L.controls.poseLookingAt({ x: tip / 1000 - 0.4, y: 0, z: 54 }, { distance: 14, yaw: 25, pitch: -38 });
      L.controls.setPose({ x: pw.position.x, y: pw.position.y, z: pw.position.z, yaw: pw.yaw, pitch: pw.pitch });
      L.settings.set('owners.dim', 1);
      // Bloom off while counting: a bright owner colour (Binance's yellow) tints the blue terrain around
      // its columns, which would read as terrain cut out.
      const bloom0 = L.settings.get('fx.bloomStrength');
      L.settings.set('fx.bloomStrength', 0);
      const blueAt = async () => {
        const d = (await frameImage(640, 360)).getContext('2d').getImageData(0, 0, 640, 360).data;
        const b = new Uint8Array(d.length / 4);
        for (let i = 0; i < d.length; i += 4) b[i / 4] = d[i + 2] > d[i] + 20 ? 1 : 0;
        return b;
      };
      await settled(800, 15000);
      const withColumns = await blueAt();
      out.columns = (L.view.stats || {}).columns || 0;
      L.settings.set('geo.columns', false);
      await settled(800, 15000);
      const without = await blueAt();
      L.settings.set('geo.columns', true);
      let blue = 0;
      let kept = 0;
      for (let i = 0; i < without.length; i++) if (without[i]) { blue++; kept += withColumns[i]; }
      out.blue = blue;
      out.kept = Math.round((kept / Math.max(1, blue)) * 100) / 100;
      L.settings.set('fx.bloomStrength', bloom0);
      L.settings.set('owners.dim', 0.2);
      L.controls.setPose(pose0);
      await settled(800, 15000);
      L.settings.set('owners.flat', false);
      out.restored = Math.round(gridDiff(dimmed, await settled(800, 15000)) * 100) / 100;
      L.owners.set([]);
      return out;`,
    expect: (v) => !v.available ? [['no owner data served: nothing to flatten', true]] : [
      ['the Owners menu has a Flatten the rest checkbox that sets owners.flat', v.box && v.setting === true],
      ['Dim the rest stays on with it', v.dimEnabled],
      ['the legend says the rest is flat: ' + JSON.stringify(v.legend), /the rest flat at 20%/.test(v.legend)],
      ['Flatten the rest is on by default', v.byDefault === true],
      ['the link names owners.flat only while it is off', v.hashOff && v.hash],
      ['dimmed, every coloured cell has height: ' + JSON.stringify(v.dimmed), v.dimmed.flat === 0 && v.dimmed.tall > 0],
      ['flattened, the rest keeps its colour without height: ' + JSON.stringify(v.flat), v.flat.flat > v.flat.tall && v.flat.flat > 20],
      ['the view changes (mean RGB difference ' + v.flatChanged + ')', v.flatChanged > 0.5],
      [v.entity + '\u2019s own cells keep their height (' + v.ownHeight + ')', v.ownHeight > 0],
      ['Dim the rest brightens the flat rest (+' + v.brighter + ' mean RGB at 60%)', v.brighter >= 2],
      ['Hide the rest wins: Flatten is disabled and the rest has no colour: ' + JSON.stringify(v.hidden), v.disabledUnderHide && v.hidden.flat === 0],
      ['hidden and flat differ (mean RGB difference ' + v.hideDiffers + ')', v.hideDiffers > 1],
      ['near the camera the flat rest keeps its terrain where columns stand: ' + v.columns + ' columns, ' + Math.round(v.kept * 100) + '% of ' + v.blue + ' blue pixels kept', v.columns > 0 && v.blue > 1000 && v.kept > 0.55],
      ['turning it off restores the dimmed view (difference ' + v.restored + ')', v.restored < 3],
    ],
  },
  {
    name: 'owners-cells',
    query: 'startup=high',
    timeout: 120000,
    // A lone lit cell is a solid block at least 3 px wide, on the smooth surface and as a column (OWNER_MIN_PX in
    // render/terrain/heightfield.js): without it sparse owners thin out to single pixels as the
    // camera nears, and with half of each cell unlit (a branch-scoped value in the shader) the block has holes.
    script: `
      const out = {};
      const t0 = performance.now();
      while (!L.owners.manifest && performance.now() - t0 < 8000) await sleep(100);
      const set = L.owners.sets.find((s) => s.kind === 'types') || L.owners.sets[0];
      out.available = !!set;
      if (!set) return out;
      // A sparse type (the last one, JoinMarket) has lone cells; an exchange outside Other exchanges keeps its own colour.
      const ent = set.manifest.entities[set.kind === 'types' ? set.manifest.entities.length - 1 : 0];
      out.entity = ent.id;
      await L.seek(Math.min(tip, set.manifest.tip)); await idle();
      L.controls.setPose(POSES.map);
      L.owners.set([ent.id]);
      const t1 = performance.now();
      while (!(L.replay.meta && L.replay.meta.owners && L.replay.meta.owners.active) && performance.now() - t1 < 30000) await sleep(100);
      await settled(800, 15000);
      const T = L.view.terrain; const A = T.atlas; const cam = L.view.camera; const v = cam.position.clone();
      const rgb = [1, 3, 5].map((i) => parseInt(ent.color.slice(i, i + 2), 16));
      // Lit like the entity: bright and leaning toward its hue (tone mapping pales it; a grid line is neutral).
      const tint = rgb.map((c) => c / (rgb[0] + rgb[1] + rgb[2]) - 1 / 3);
      const lit = (d, i) => { const s = d[i] + d[i + 1] + d[i + 2]; return s > 240 && (d[i] / s - 1 / 3) * tint[0] + (d[i + 1] / s - 1 / 3) * tint[1] + (d[i + 2] / s - 1 / 3) * tint[2] > 0.004; };
      // Lone lit cells of the drawn tiles within radius px of the middle of the view, where the camera
      // looks straight down on them: each one's lit pixels and where it is.
      const measure = async (radius) => {
        const img = (await frameImage(1600, 900)).getContext('2d');
        const cells = [];
        for (const [id] of T.drawn) {
          const slot = A.slotOf(id); if (slot < 0 || cells.length >= 8) continue;
          const lv = L.grid.levels.findIndex((g) => id >= g.firstTile && id < g.firstTile + g.tilesX * g.tilesY);
          const g = L.grid.levels[lv]; const k = id - g.firstTile;
          const col0 = (k % g.tilesX) * 256; const row0 = Math.floor(k / g.tilesX) * 256;
          const code = (lx, ly) => A.ownerData[slot * 258 * 258 + (ly + 1) * 258 + lx + 1] >>> 24;
          for (let ly = 7; ly < 249 && cells.length < 8; ly++) for (let lx = 7; lx < 249 && cells.length < 8; lx++) {
            if (!code(lx, ly)) continue;
            let alone = true;
            // Nothing else lit within 7 cells, so the 13 px window holds this cell alone (a cell is at least 1 px).
            for (let b = -7; b <= 7 && alone; b++) for (let a = -7; a <= 7 && alone; a++) if ((a || b) && code(lx + a, ly + b)) alone = false;
            if (!alone) continue;
            const x = (col0 + lx + 0.5) * 0.064 * 2 ** g.columnShift; const z = (row0 + ly + 0.5) * 0.1 * 2 ** g.rowShift;
            v.set(x, 0, z).project(cam);
            const sx = Math.round((v.x + 1) * 800); const sy = Math.round((1 - v.y) * 450);
            if (Math.hypot(sx - 800, sy - 450) > radius) continue;
            const d = img.getImageData(sx - 6, sy - 6, 13, 13).data;
            let n = 0; let x0 = 13; let x1 = -1; let y0 = 13; let y1 = -1;
            for (let y = 0; y < 13; y++) for (let x = 0; x < 13; x++) if (lit(d, (y * 13 + x) * 4)) { n++; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
            cells.push({ level: lv, px: n, w: x1 - x0 + 1, h: y1 - y0 + 1, x: Math.round(x * 1000) / 1000, z: Math.round(z * 1000) / 1000 });
          }
        }
        return cells;
      };
      out.cells = await measure(250);
      // Lower, over one of them, level 0 is drawn while a cell is still under 4 px wide: with Flatten the
      // rest (the default) the lit cells stand there as columns, as wide; with it off the heightfield draws them.
      if (out.cells.length) {
        L.controls.setPose({ ...POSES.map, x: out.cells[0].x, z: out.cells[0].z, y: 40 });
        await settled(800, 15000);
        out.columns = L.view.stats.columns;
        out.columnCells = await measure(250);
        L.settings.set('owners.flat', false); await settled(800, 15000);
        out.columnsOff = L.view.stats.columns;
        L.settings.set('owners.flat', true);
      }

      L.owners.set([]);
      return out;`,
    expect: (v) => !v.available ? [['no owner or type data served: no lit cell to measure', true]] : !v.cells.length ? [['no lone lit cell of ' + v.entity + ' near the middle of this view', true]] : [
      ['a lone lit cell of ' + v.entity + ' is at least 3 px wide and tall: ' + JSON.stringify(v.cells), v.cells.every((c) => c.w >= 3 && c.h >= 3)],
      ['and solid, at least 3/4 of its box lit', v.cells.every((c) => c.px >= 0.75 * c.w * c.h)],
      ['with Flatten the rest, lit cells under 4 px wide stand as columns: ' + v.columns + ' from height 40, ' + v.columnsOff + ' with it off', v.columns > 0 && v.columnsOff === 0],
      // Away from the middle a column leans across its window, so its box is not solid: 9 lit pixels then.
      ['a lone column there is at least 3 px wide and tall: ' + JSON.stringify(v.columnCells), v.columnCells.length > 0 && v.columnCells.every((c) => c.w >= 3 && c.h >= 3 && c.px >= 9)],
    ],
  },
  {
    // ui/tx.js with recorded answers (tests/fixtures/tx), so no lookup reaches the network.
    name: 'tx',
    timeout: 180000,
    shot: 'tx.png',
    script: TX_PRELUDE + `await idle(); await sleep(500); L.playback.pause();
      const out = { tip: L.manifest.tip };
      if (tip < 974359) return { ...out, skipped: true };
      const { Vector3 } = await import('three');
      // Framed points on the canvas and clear of the card: the bridge, and the share of the rest.
      const framing = () => {
        const f = L.tx.framed(), c = canvas.getBoundingClientRect(), k = document.getElementById('inspector').getBoundingClientRect();
        const at = ([x, y, z]) => { const v = new Vector3(x, y, z).project(L.view.camera); return [c.left + (v.x + 1) / 2 * c.width, c.top + (1 - v.y) / 2 * c.height, v.z]; };
        const free = ([x, y, z]) => z < 1 && x >= c.left && x <= c.right && y >= c.top && y <= c.bottom && !(x >= k.left && x <= k.right && y >= k.top && y <= k.bottom);
        const pts = f.points.map(at);
        return { bridge: f.bridge.map(at).every(free), share: Math.round(pts.filter(free).length / pts.length * 1000) / 1000, n: pts.length };
      };
      await L.tx.open(TX.coinjoin); await idle(); await sleep(1200);
      const s = L.tx.state;
      out.coinjoin = { ribbons: s.ribbons, vertices: s.vertices, block: L.replay.block, card: s.cardShown,
        title: document.querySelector('#inspector .tx-card h2')?.textContent, hash: location.hash.includes('tx=' + TX.coinjoin), framing: framing(),
        rows: document.querySelectorAll('#inspector .tx-card tr[data-r]').length, stub: /grey dashed line/.test(document.querySelector('#inspector').textContent) && document.querySelector('.tx-stub-tag')?.textContent === '82 inputs \u00b7 age unknown' };
      // Nothing is drawn before the transaction's block; the card offers to go there.
      await L.seek(L.replay.block - 1); await idle(); await sleep(900);
      out.before = { vertices: L.tx.state.vertices, go: !!document.querySelector('#inspector [data-tx-go]') };
      document.querySelector('#inspector [data-tx-go]')?.click(); await sleep(300); await idle(); await sleep(900);
      out.back = { block: L.replay.block, vertices: L.tx.state.vertices };
      await L.tx.open(TX.sweep); await idle(); await sleep(1200);
      out.sweep = { ribbons: L.tx.state.ribbons, framing: framing() };
      // Esc closes it; the block field opens one; a link opens one.
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }));
      await sleep(600);
      out.closed = { txid: L.tx.state.txid, vertices: L.tx.state.vertices, card: L.tx.state.cardShown, hidden: document.getElementById('inspector').hidden, hash: location.hash.includes('tx=') };
      const bi = document.querySelector('.tl-block'); bi.focus(); bi.value = TX.payment.toUpperCase(); bi.dispatchEvent(new Event('change', { bubbles: true }));
      for (let t = 0; t < 100 && L.tx.state.txid !== TX.payment; t++) await sleep(100);
      await idle(); await sleep(900);
      out.field = { txid: L.tx.state.txid, block: L.replay.block, framing: framing() };
      location.hash = '#tx=' + TX.coinjoin;
      for (let t = 0; t < 150 && L.tx.state.txid !== TX.coinjoin; t++) await sleep(100);
      await idle(); await sleep(900);
      out.link = { txid: L.tx.state.txid, block: L.replay.block, playing: L.playback.state.playing };
      // With Follow off the camera stays where it is; Fly to it goes there.
      L.follow.set(false); await sleep(300);
      { const p0 = L.controls.getPose(); await L.tx.open(TX.sweep); await idle(); await sleep(900); const p1 = L.controls.getPose();
        out.stay = { moved: Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z), txid: L.tx.state.txid === TX.sweep };
        document.querySelector('#inspector [data-tx-frame]').click(); await sleep(2500); await idle(); const p2 = L.controls.getPose();
        out.stay.flew = Math.hypot(p2.x - p1.x, p2.y - p1.y, p2.z - p1.z); out.stay.framing = framing(); }
      L.follow.set(true);
      // A transaction no answer covers: the lookup fails (no explorer locally, none such online) and nothing is drawn.
      await L.tx.open('ff'.repeat(32));
      out.missing = { failure: !!L.tx.state.failure, vertices: L.tx.state.vertices, card: L.tx.state.cardShown };
      await L.tx.open(TX.coinjoin); await idle(); await sleep(1500);
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => v.skipped ? [['dataset tip ' + v.tip + ' is before the recorded transactions; skipped', true]] : [
      ['the CoinJoin draws 73 input and 28 output ribbons and its 82 unplaced inputs on one labelled line (' + JSON.stringify(v.coinjoin.ribbons) + ')',
        v.coinjoin.ribbons.in === 73 && v.coinjoin.ribbons.out === 28 && v.coinjoin.ribbons.rest === 82 && v.coinjoin.vertices > 1000 && v.coinjoin.stub],
      ['it opens at its block with its card and link (' + v.coinjoin.block + ', "' + v.coinjoin.title + '")', v.coinjoin.block === 974290 && v.coinjoin.card && v.coinjoin.title === 'Block 974,290' && v.coinjoin.hash],
      ['the card lists rows tied to ribbons (' + v.coinjoin.rows + ')', v.coinjoin.rows >= 20],
      ['the bridge and ' + Math.round(v.coinjoin.framing.share * 100) + '% of ' + v.coinjoin.framing.n + ' framed points show beside the card', v.coinjoin.framing.bridge && v.coinjoin.framing.share >= 0.95],
      ['nothing is drawn a block earlier, and the card offers its block', v.before.vertices === 0 && v.before.go],
      ['Go to block returns and draws it again', v.back.block === 974290 && v.back.vertices > 1000],
      ['the 1,093-input sweep draws a ribbon for every input cell, within 1,000 a side (' + JSON.stringify(v.sweep.ribbons) + ')', v.sweep.ribbons.in <= 1000 && v.sweep.ribbons.in >= 300 && v.sweep.ribbons.rest === 6],
      ['the sweep frames its bridge and ' + Math.round(v.sweep.framing.share * 100) + '% of its framed points', v.sweep.framing.bridge && v.sweep.framing.share >= 0.9],
      ['Esc closes it: no ribbons, no card, no tx in the address', !v.closed.txid && v.closed.vertices === 0 && !v.closed.card && v.closed.hidden && !v.closed.hash],
      ['a txid typed in the block field opens it at its block, framed (' + Math.round(v.field.framing.share * 100) + '%)', v.field.txid && v.field.block === 974300 && v.field.framing.bridge && v.field.framing.share >= 0.95],
      ['a #tx= link opens it paused at its block', v.link.txid && v.link.block === 974290 && !v.link.playing],
      ['with Follow off the camera stays (' + v.stay.moved.toFixed(3) + ') and Fly to it goes there (' + v.stay.flew.toFixed(1) + ')', v.stay.txid && v.stay.moved < 1e-3 && v.stay.flew > 1 && v.stay.framing.bridge],
      ['a failed lookup draws nothing and says so', v.missing.failure && v.missing.vertices === 0 && v.missing.card],
      ['no frame errors', !v.frameError],
    ],
  },
  {
    name: 'tx-looks',
    timeout: 300000,
    shot: 'tx-looks.png',
    script: TX_PRELUDE + `await idle(); await sleep(500); L.playback.pause();
      if (tip < 974290) return { skipped: true, tip };
      const S = L.settings, out = { looks: {}, quality: {} };
      await L.tx.open(TX.coinjoin); await idle(); await sleep(1200);
      const group = L.view.scene.getObjectByName('TxRibbons');
      // Pixels the ribbons change: the frame with them against the same frame without them.
      async function seen() {
        const a = (await frameImage(640, 360)).getContext('2d').getImageData(0, 0, 640, 360).data;
        group.visible = false;
        const b = (await frameImage(640, 360)).getContext('2d').getImageData(0, 0, 640, 360).data;
        group.visible = true;
        let n = 0;
        for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 90) n++;
        return n;
      }
      for (const look of S.looks) {
        S.setLook(look);
        await settled(1200);
        await sleep(700);
        out.looks[look] = await seen();
        out.shots = (out.shots || 0) + 1;
      }
      S.setLook('Landscape');
      for (const q of ['Performance', 'Extreme']) {
        S.applyPreset(q); await settled(1500); await sleep(700);
        out.quality[q] = { px: await seen(), frameError: L.frameError || null };
      }
      S.applyPreset('High');
      return out;`,
    // The arch of this coinjoin covers 3,000 to 5,500 pixels, look by look (the high bridge before it covered over 4,000); ribbons a look hides leave a few hundred.
    expect: (v) => v.skipped ? [['dataset tip ' + v.tip + ' is before the recorded transactions; skipped', true]] : [
      // The camera frames the whole CoinJoin, every ribbon, from about 116 units: 1,300 to 2,600 pixels in a test on
      // 25 November 2026 (3,000 to 5,000 while it framed 98% of the value from nearer).
      ...Object.entries(v.looks).map(([look, px]) => [look + ': the ribbons stand out from the terrain at ' + px + ' pixels of 230,400', px >= 1000]),
      ...Object.entries(v.quality).map(([q, r]) => [q + ': drawn without frame errors (' + r.px + ' pixels)', r.px >= 1000 && !r.frameError]),
    ],
  },
  {
    name: 'tx-hops',
    timeout: 180000,
    shot: 'tx-hops.png',
    script: TX_PRELUDE + `await idle(); await sleep(500); L.playback.pause();
      if (tip < 974359) return { skipped: true, tip };
      const out = {};
      const card = () => document.querySelector('#inspector .tx-card');
      await L.tx.open(TX.payment); await idle(); await sleep(900);
      // tx → on the output its spender spent, then ← tx back along the same coin.
      card().querySelector('[data-tx-open="' + TX.spender + '"]').click();
      for (let t = 0; t < 100 && L.tx.state.txid !== TX.spender; t++) await sleep(100);
      await idle(); await sleep(900);
      const marked = card().querySelector('tr.tx-marked');
      out.forward = { trailGhosts: L.tx.state.trailDrawn.ghosts, txid: L.tx.state.txid, block: L.replay.block, trail: L.tx.state.trail, marked: marked ? marked.querySelector('[data-tx-open]')?.dataset.txOpen : null, first: card().querySelector('tbody tr') === marked };
      marked.querySelector('[data-tx-open]').click();
      for (let t = 0; t < 100 && L.tx.state.txid !== TX.payment; t++) await sleep(100);
      await idle(); await sleep(900);
      out.back = { txid: L.tx.state.txid, block: L.replay.block, trail: L.tx.state.trail, note: /dim trail/.test(card().textContent) };
      // A row lights its ribbon; a ribbon under the pointer lights its row.
      const row = card().querySelector('tr[data-r]');
      row.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await sleep(150);
      out.rowLights = L.tx.state.highlighted === Number(row.dataset.r);
      card().dispatchEvent(new PointerEvent('pointerleave'));
      await sleep(150);
      const id = Number(card().querySelector('tbody tr[data-r]:not(.tx-marked)')?.dataset.r ?? row.dataset.r);
      const p = L.tx.screenPoint(id);
      canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: p.x, clientY: p.y, bubbles: true }));
      await sleep(300);
      out.ribbonLights = { want: id, lit: L.tx.state.highlighted, hot: !!card().querySelector('tr.tx-hot[data-r="' + id + '"]') };
      const tipEl = document.querySelector('#labels .tx-tip');
      const tipText = () => [...tipEl.children].map((c) => c.textContent).join(' | ');
      out.tip = { shown: !tipEl.hidden, text: tipText(), pointer: canvas.classList.contains('tx-over'), key: !!tipEl.querySelector('.tx-key-in, .tx-key-out') };
      // The selected coin's ribbon and the card's key say what amber means.
      const mp = L.tx.screenPoint(Number(card().querySelector('tbody tr.tx-marked[data-r]')?.dataset.r ?? -1));
      if (mp) canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: mp.x, clientY: mp.y, bubbles: true }));
      await sleep(300);
      out.colours = { tip: tipText(), amber: !!tipEl.querySelector('.tx-key-mark'), legend: card().querySelector('.tx-legend')?.textContent || '' };
      canvas.dispatchEvent(new PointerEvent('pointerleave'));
      await sleep(200);
      out.cleared = L.tx.state.highlighted;
      out.tipGone = tipEl.hidden && !canvas.classList.contains('tx-over');
      // The card's share button opens the dialog on the transaction.
      card().querySelector('[data-tx-share]').click();
      await sleep(300);
      const dialog = document.getElementById('share');
      out.share = { open: dialog.open, tx: dialog.querySelector('[value="tx"]').checked, link: dialog.querySelector('textarea').value };
      dialog.querySelector('[data-close]').click();
      await sleep(200);
      // A cell clicked under the ribbons takes the panel; closing it brings the transaction back.
      const found = await findCell();
      out.cell = { found: !!found };
      if (found) {
        out.cell.trace = document.querySelectorAll('#inspector [data-trace]').length;
        out.cell.cardHidden = !L.tx.state.cardShown;
        document.querySelector('#inspector [data-close]').click();
        await sleep(300);
        out.cell.cardBack = L.tx.state.cardShown && L.tx.state.txid === TX.payment;
      }
      // A click on a ribbon hops along its coin; the cell behind it stays closed.
      const hopRow = card().querySelector('tbody tr[data-r="' + id + '"] [data-tx-open]');
      const q = L.tx.screenPoint(id);
      if (hopRow && q) {
        const want = hopRow.dataset.txOpen;
        for (const type of ['pointerdown', 'pointerup']) canvas.dispatchEvent(new PointerEvent(type, { clientX: q.x, clientY: q.y, pointerId: 1, button: 0, bubbles: true }));
        for (let t = 0; t < 100 && L.tx.state.txid !== want; t++) await sleep(100);
        await idle(); await sleep(600);
        out.click = { hopped: L.tx.state.txid === want, cardShown: L.tx.state.cardShown, cell: L.ui.inspector.isOpen, trail: L.tx.state.trail.length };
      }
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => v.skipped ? [['dataset tip ' + v.tip + ' is before the recorded transactions; skipped', true]] : [
      ['tx → opens the spender at its block with the payment as a trail', v.forward.txid && v.forward.block === 974359 && v.forward.trail.length === 1],
      ['the payment in the trail keeps the placeholders of its spent coins (' + v.forward.trailGhosts + ')', v.forward.trailGhosts >= 1],
      ['the coin followed is marked and listed first', v.forward.marked && v.forward.first],
      ['← tx goes back along that coin without rewinding; the trail keeps the spender', v.back.block === 974359 && v.back.trail.length === 1 && v.back.trail[0] === v.forward.txid && v.back.note],
      ['a row lights its ribbon', v.rowLights],
      ['a ribbon under the pointer lights it and its row (' + JSON.stringify(v.ribbonLights) + ')', v.ribbonLights.lit === v.ribbonLights.want && v.ribbonLights.hot],
      ['the ribbon under the pointer says what it carries and what a click opens (' + v.tip.text + ')', v.tip.shown && v.tip.pointer && v.tip.key && /(Input|Output|inputs|outputs) \u00b7 .*(BTC|sat)/.test(v.tip.text)],
      ['the selected coin\u2019s ribbon and the card\u2019s key say what the colours mean (' + v.colours.tip + ' / ' + v.colours.legend + ')', v.colours.amber && /selected coin/.test(v.colours.tip) && /coins spent.*coins made.*your selected coin/.test(v.colours.legend)],
      ['leaving the canvas clears the light and the tip', v.cleared === -1 && v.tipGone],
      ['a click on a ribbon hops along its coin and leaves the cell behind closed (' + JSON.stringify(v.click) + ')', v.click && v.click.hopped && v.click.cardShown && !v.click.cell && v.click.trail >= 1],
      ['the card shares the transaction, paused', v.share.open && v.share.tx && /[#&]tx=[0-9a-f]{64}/.test(v.share.link) && !/play=1/.test(v.share.link)],
      ...(v.cell.found ? [
        ['a cell opened over the transaction takes the panel and offers Trace (' + v.cell.trace + ' buttons)', v.cell.cardHidden && v.cell.trace > 0],
        ['closing the cell brings the transaction back', v.cell.cardBack],
      ] : [['no explorer to inspect a cell; the inspector half is skipped', true]]),
      ['no frame errors', !v.frameError],
    ],
  },
  {
    // Phase 3 of the transaction view: the pulse, hollow spent outputs and Follow a coin, on
    // recorded answers (tests/fixtures/tx/follow-back.json: four 1 -> 2 transactions, each
    // spending the larger output of the one before).
    name: 'tx-follow',
    timeout: 180000,
    shot: 'tx-follow.png',
    script: TX_PRELUDE + `await idle(); await sleep(500); L.playback.pause();
      if (tip < 974359) return { skipped: true, tip };
      const out = {};
      const card = () => document.querySelector('#inspector .tx-card');
      await L.tx.open(TX.payment);
      out.pulse = { opened: L.tx.state.pulsing };
      await sleep(2800); await sleep(200);
      out.pulse.done = !L.tx.state.pulsing;
      // Once the pulse is over a parked view stops drawing (render/idle.js).
      let idleSeen = false;
      for (let t = 0; t < 40 && !idleSeen; t++) { await sleep(100); idleSeen = L.view.stats.idle; }
      out.pulse.idle = idleSeen;
      card().querySelector('[data-tx-pulse]').click();
      await sleep(150);
      out.pulse.replay = L.tx.state.pulsing;
      // Step back is one hop at once; with Animation off no pulse runs and Follow hops without waiting for one.
      { const from = L.tx.state.txid; card().querySelector('[data-tx-step="back"]').click();
        for (let t = 0; t < 100 && L.tx.state.txid === from; t++) await sleep(100);
        await idle(); await sleep(400);
        out.step = { hopped: L.tx.state.txid === TX.back[0], following: L.tx.state.following };
        card().querySelector('[data-tx-fast]').click(); await sleep(100);
        const t0 = performance.now(); card().querySelector('[data-tx-follow="back"]').click();
        for (let t = 0; t < 300 && L.tx.state.txid !== TX.back[2]; t++) await sleep(20);
        out.fast = { on: L.tx.state.fast, reached: L.tx.state.txid === TX.back[2], ms: Math.round(performance.now() - t0), pulsing: L.tx.state.pulsing };
        card().querySelector('[data-tx-stop]')?.click(); await sleep(300);
        card().querySelector('[data-tx-fast]').click();
        await L.tx.open(from); await idle(); await sleep(3200); }
      // Follow back three transactions, then stop.
      card().querySelector('[data-tx-follow="back"]').click();
      await sleep(100);
      out.following = { on: L.tx.state.following, stopButton: !!card().querySelector('[data-tx-stop]') };
      const want = TX.back[2];
      for (let t = 0; t < 300 && L.tx.state.txid !== want; t++) await sleep(100);
      out.following.reached = L.tx.state.txid === want;
      out.following.block = L.replay.block;
      out.following.trail = L.tx.state.trail.slice();
      out.following.marked = !!card().querySelector('tr.tx-marked');
      card().querySelector('[data-tx-stop]')?.click();
      await sleep(3500);
      // A hop already on its way may still land; nothing follows it.
      out.following.stopped = { on: L.tx.state.following, inChain: TX.back.slice(2).includes(L.tx.state.txid) };
      // Hollow: at a block past both spends the payment's outputs are hollow.
      await L.tx.open(TX.payment, { block: 974600 }); await idle(); await sleep(1200);
      out.hollow = { block: L.replay.block, ribbons: L.tx.state.ribbons, note: /ribbons are hollow/.test(card().textContent) };
      await L.seek(974300); await idle(); await sleep(1200);
      out.notHollow = L.tx.state.ribbons.hollow;
      // A coin that stays where it was (one amount row on) is drawn as a hop, as an arch when the setting says so,
      // and Fly to it frames it from near. With change far away it is still a hop where the value stays, the change
      // has its own arc, and Fly to it frames both.
      await L.tx.open(TX.hop); await idle(); await sleep(600);
      out.hop = { auto: L.tx.state.shape };
      L.settings.set('tx.shape', 'arch'); await sleep(900);
      out.hop.arch = L.tx.state.shape;
      L.settings.set('tx.shape', 'auto'); await sleep(900);
      card().querySelector('[data-tx-frame]').click(); await sleep(4500);
      { const b = L.tx.framed().bridge, p = L.controls.getPose();
        out.hop.back = L.tx.state.shape;
        out.hop.distance = Math.hypot(p.x - b[0][0], p.y - b[0][1], p.z - b[0][2]); }
      await L.tx.open(TX.back[1]); await idle(); await sleep(600);
      card().querySelector('[data-tx-frame]').click(); await sleep(4500);
      { const b = L.tx.framed(), p = L.controls.getPose(), zs = b.points.map((q) => q[2]);
        out.hop.change = { shape: L.tx.state.shape, ribbons: L.tx.state.ribbons, bridge: Math.hypot(b.bridge[1][0] - b.bridge[0][0], b.bridge[1][2] - b.bridge[0][2]),
          reach: Math.max(...zs) - Math.min(...zs), distance: Math.hypot(p.x - b.bridge[0][0], p.y - b.bridge[0][1], p.z - b.bridge[0][2]) }; }
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => v.skipped ? [['dataset tip ' + v.tip + ' is before the recorded transactions; skipped', true]] : [
      ['a pulse runs when a transaction opens and ends', v.pulse.opened && v.pulse.done],
      ['after the pulse the parked view stops drawing', v.pulse.idle],
      ['Replay the flow runs it again', v.pulse.replay],
      ['Step back makes one hop and does not start following', v.step.hopped && v.step.following === null],
      ['with Animation off, Follow reaches the third transaction without a pulse (' + v.fast.ms + ' ms)', v.fast.on && v.fast.reached && !v.fast.pulsing && v.fast.ms < 2400],
      ['Follow back runs and offers Stop', v.following.on === 'back' && v.following.stopButton],
      ['it walks three transactions back on its own (' + v.following.trail.length + ' in the trail, block ' + v.following.block + ')',
        v.following.reached && v.following.block === 974300 && v.following.trail.length === 3 && v.following.marked],
      ['Stop ends it where it is', v.following.stopped.on === null && v.following.stopped.inChain],
      ['a coin that stays where it was is drawn as a hop, as an arch when Transaction shape says so (' + JSON.stringify({ ...v.hop, change: undefined }) + ')', v.hop.auto === 'hop' && v.hop.arch === 'arch' && v.hop.back === 'hop'],
      ['with change far away it is a hop where the value stays, no bar to loop to, and Fly to it frames the change too (' + JSON.stringify(v.hop.change) + ')', v.hop.change.shape === 'hop' && v.hop.change.ribbons.out === 2 && v.hop.change.bridge < 0.2 && v.hop.change.reach > 20 && v.hop.change.distance > 20],
      ['Fly to it frames a hop from near, with the columns round it (' + v.hop.distance.toFixed(2) + ' units)', v.hop.distance >= 1 && v.hop.distance < 6],
      ['outputs spent by the block shown are hollow (' + JSON.stringify(v.hollow.ribbons) + ')', v.hollow.block === 974600 && v.hollow.ribbons.hollow === 2 && v.hollow.note],
      ['coins gone by the block shown have placeholder columns (' + v.hollow.ribbons.ghosts + ')', v.hollow.ribbons.ghosts >= 2],
      ['at the transaction\u2019s own block none are', v.notHollow === 0],
      ['no frame errors', !v.frameError],
    ],
  },
  {
    // Phase 4: exchange names from the owner data (replay/owners.js entitiesOf) on a recorded
    // transaction that pays OKX (tests/fixtures/tx/exchange.json). Without owner data it only
    // confirms the card offers no lookup.
    name: 'tx-owners',
    timeout: 180000,
    shot: 'tx-owners.png',
    script: TX_PRELUDE + `await idle(); await sleep(500); L.playback.pause();
      const card = () => document.querySelector('#inspector .tx-card');
      for (let t = 0; t < 100 && !L.owners.manifest; t++) await sleep(100);
      await L.tx.open(TX.exchange); await idle(); await sleep(900);
      const out = { data: !!L.owners.manifest, button: !!card().querySelector('[data-tx-owners]') };
      if (!out.data || L.owners.manifest.tip < 974263) return out;
      const before = L.tx.state.vertices;
      card().querySelector('[data-tx-owners]').click();
      for (let t = 0; t < 600 && !card().querySelector('.tx-owners'); t++) await sleep(100);
      out.summary = card().querySelector('.tx-owners')?.textContent || card().textContent.slice(0, 300);
      out.tags = [...card().querySelectorAll('.tx-owner')].map((e) => e.textContent);
      out.stretches = L.tx.state.vertices - before;
      card().querySelector('[data-tx-light="okx"]')?.click();
      await sleep(800);
      out.lit = L.owners.visible.slice();
      // With the Owners view lit, a transaction's coins are looked up as it opens.
      await L.tx.open(TX.payment); await idle();
      for (let t = 0; t < 100 && !/known exchange addresses through/.test(card().textContent); t++) await sleep(100);
      out.auto = /No coin of this transaction pays/.test(card().textContent);
      // A coinjoin type lit instead (type data): the open card is then about coinjoin outputs and
      // keeps nothing of the exchange lookup, whose entity numbers mean other things there.
      const types = (L.owners.sets || []).find((s) => s.kind === 'types');
      if (types) {
        await L.tx.open(TX.exchange); await idle();
        for (let t = 0; t < 100 && !card().querySelector('.tx-owners'); t++) await sleep(100);
        L.owners.set([types.manifest.entities[0].id]);
        for (let t = 0; t < 300 && !/coinjoin transactions through block/.test(card().textContent); t++) await sleep(100);
        out.typesCard = (card().textContent.match(/[^.]*coinjoin transactions through block[^.]*\./) || [''])[0];
        out.typesStale = /exchange|OKX/i.test(card().textContent);
      }
      L.owners.set([]);
      await sleep(500);
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => !v.data ? [['no owner data: the card offers no exchange lookup', !v.button]] : [
      ['the card offers to look for exchanges', v.button],
      ['it finds OKX on one input and one output (' + v.summary + ')', /OKX/.test(v.summary) && /1 input, 1 output/.test(v.summary)],
      ['the rows name OKX (' + v.tags.join(', ') + ')', v.tags.length === 2 && v.tags.every((t) => t === 'OKX')],
      ['the ribbons take its colour next to its coins (' + v.stretches + ' vertices)', v.stretches > 0],
      ['Light lights OKX in the Owners view', v.lit.includes('okx')],
      ['with the Owners view lit, a transaction opens with its coins looked up', v.auto],
      ...(v.typesCard === undefined ? [] : [['with a coinjoin type lit, the card is about coinjoin outputs alone: ' + JSON.stringify(v.typesCard), /coinjoin transactions through block/.test(v.typesCard) && !v.typesStale]]),
      ['no frame errors', !v.frameError],
    ],
  },
  {
    name: 'webgl2-fallback',
    query: '?webgl=1',
    shot: 'webgl2.png',
    script: `await idle(); await sleep(800); L.settings.applyPreset('Extreme'); await sleep(400);
      const out = { backend: L.view.backend, quality: L.settings.quality, ready: L.ready, frameError: L.frameError || null };
      await openPanel();
      out.ultraOff = quickButton('quality', 'Ultra').disabled && quickButton('quality', 'Extreme').disabled;
      out.boxesOff = quickButton('cellShape', 'boxes').disabled && quickButton('cellShape', 'columns').disabled;
      L.settings.setLook('Outputs'); await sleep(600);
      out.boxes = { columns: L.settings.get('geo.columns'), stepped: L.settings.get('geo.stepped'), frameError: L.frameError || null };
      return out;`,
    expect: (v) => [
      ['?webgl=1 uses WebGL2', v.backend === 'webgl2'],
      ['quality capped at High', v.quality === 'High'],
      ['the panel disables Ultra, Extreme, Columns and Boxes', v.ultraOff && v.boxesOff],
      ['Outputs (boxes) falls back to stepped cells without errors', v.boxes.columns === false && v.boxes.stepped === true && !v.boxes.frameError],
      ['renders (ready, no frame errors)', v.ready && !v.frameError],
    ],
  },
  {
    name: 'height-scale',
    shot: 'height-scale-settings.png',
    script: `await idle(); await sleep(500); L.playback.pause();
      const S = L.settings; await openPanel();
      const out = { sections: Array.from(document.querySelectorAll('#panel .lsq-sec')).map(s => s.dataset.section) };
      const row = L.panel.quick.row('heightCurve');
      const note = () => row.querySelector('.lsq-note').textContent;
      out.start = { curve: S.get('amp.curve'), pressed: row.querySelector('[aria-pressed=true]').dataset.option, note: note() };
      const panelRect = document.querySelector('#panel').getBoundingClientRect();
      out.nearTop = row.getBoundingClientRect().top < panelRect.top + 400;
      // Direct legend link opens the main controls, with the active option focused.
      L.panel.close(); await sleep(150); document.querySelector('#legend .lg-edit-height').click(); await sleep(200);
      out.link = L.panel.isOpen() && row.contains(document.activeElement) && !L.panel.quick.domElement.hidden;
      quickButton('heightCurve', 'linear').click(); await sleep(100);
      out.linear = { curve: S.get('amp.curve'), note: note(), legend: document.querySelector('#legend').textContent,
        logHidden: L.panel.quick.row('heightExposure').hidden, powerHidden: L.panel.quick.row('heightExponent').hidden };
      const enterNumber = (id, value) => { const input = L.panel.quick.row(id).querySelector('input'); input.value = String(value); input.dispatchEvent(new Event('change', { bubbles: true })); };
      enterNumber('heightReference', 1000); enterNumber('minimumHeight', 0);
      const height = L.panel.quick.row('height').querySelector('input'); height.value = '20'; height.dispatchEvent(new Event('input', { bubbles: true })); await sleep(100);
      const { heightOfCpu } = await import('/render/terrain/curve.js');
      const p = L.view.terrain.shading.heightParams();
      out.proportional = { reference: S.get('amp.reference'), height: S.get('amp.exaggeration'), floor: S.get('amp.floor'),
        ratio: heightOfCpu(20, 1500, p) / heightOfCpu(10, 1500, p), note: note() };
      quickButton('heightCurve', 'power').click(); enterNumber('heightExponent', 0.8); await sleep(100);
      out.power = { curve: S.get('amp.curve'), exponent: S.get('amp.exponent'), visible: !L.panel.quick.row('heightExponent').hidden, note: note() };
      quickButton('heightCurve', 'log').click(); enterNumber('heightExposure', 2); await sleep(100);
      out.log = { curve: S.get('amp.curve'), exposure: S.get('amp.exposure'), visible: !L.panel.quick.row('heightExposure').hidden, note: note() };
      // Persistence and share links reproduce these values without changing the look.
      const { createSettingsStore } = await import('/settings.js'); const { SCHEMA, PRESETS } = await import('/settings.schema.js');
      S.flush(); await sleep(350);
      const fresh = createSettingsStore(SCHEMA, PRESETS, { storage: localStorage, autosave: false });
      fresh.load();
      const shared = createSettingsStore(SCHEMA, PRESETS, { storage: null }); shared.fromURL(S.toURL());
      const ids = ['amp.curve', 'amp.reference', 'amp.exaggeration', 'amp.floor', 'amp.exposure', 'amp.exponent'];
      out.persisted = ids.every(id => fresh.get(id) === S.get(id));
      out.shared = ids.every(id => shared.get(id) === S.get(id));
      fresh.dispose(); shared.dispose();
      S.setLook('Landscape'); await sleep(300);
      L.panel.quick.row('measure').scrollIntoView({ block: 'start' });
      out.frameError = L.frameError || null; return out;`,
    expect: (v) => [
      ['Data appears immediately after Look and the scale controls are near the top', v.sections[0] === 'Look' && v.sections[1] === 'Data' && v.nearTop],
      ['the active logarithmic setting and its compression are visible', v.start.curve === 'log' && v.start.pressed === 'log' && v.start.note.includes('not proportional')],
      ['Edit height scale opens and focuses the main controls', v.link],
      ['Linear changes the curve and legend, and hides irrelevant parameters', v.linear.curve === 'linear' && v.linear.legend.includes('Linear (proportional)') && v.linear.logHidden && v.linear.powerHidden],
      ['reference, drawing height and minimum height are editable; doubling the count doubles linear height', v.proportional.reference === 1000 && v.proportional.height === 20 && v.proportional.floor === 0 && Math.abs(v.proportional.ratio - 2) < 1e-9],
      ['Power and Logarithmic expose their own editable parameters', v.power.visible && v.power.exponent === 0.8 && v.log.visible && v.log.exposure === 2],
      ['scale settings survive storage reload and share links', v.persisted && v.shared],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'quick-settings',
    shot: 'quick-settings.png',
    timeout: 300000,
    script: `await idle(); await sleep(800);
      const { QUICK, quickOption } = await import('/settings.quick.js');
      const S = L.settings; const start = L.controls.getPose();
      await openPanel();
      const out = { clicks: [], bad: [], effects: {}, ui: {} };
      const select = document.querySelector('#panel [data-quick="look"] select');
      out.ui.looks = Array.from(select.options).map((o) => o.value);
      out.ui.qualities = Array.from(document.querySelectorAll('#panel [data-quick="quality"] [data-option]')).map((b) => b.dataset.option);
      // The startup quality: High locally, Balanced or Performance on a first visit online.
      out.ui.quality = S.quality;
      out.ui.status = document.querySelector('#panel .lsp-status').textContent;
      out.ui.advancedClosed = L.panel.advanced._closed;
      // Every option of every choice and toggle, clicked in the panel, selects itself.
      for (const c of QUICK.filter((q) => q.type === 'choice' || q.type === 'toggle' || q.type === 'blend')) {
        for (const o of c.options) {
          const b = quickButton(c.id, o.id);
          if (!b) { out.bad.push(c.id + '.' + o.id + ' missing'); continue; }
          b.click(); await sleep(30);
          const ok = quickOption(c, S.get) === o.id && b.getAttribute('aria-pressed') === 'true';
          out.clicks.push(c.id + '.' + o.id);
          if (!ok) out.bad.push(c.id + '.' + o.id);
        }
        S.setLook('Landscape'); await sleep(30);
      }
      // The look select and the quality buttons drive the store.
      select.value = 'Golden hour'; select.dispatchEvent(new Event('change')); await sleep(50);
      out.ui.lookAfterSelect = S.look;
      quickButton('quality', 'Balanced').click(); await sleep(50);
      out.ui.qualityAfterClick = S.quality;
      out.ui.statusAfter = document.querySelector('#panel .lsp-status').textContent;
      // Picking a quality turns auto scale off (it cut Extreme to half the pixels); Undo restores it.
      S.set('display.autoScale', true); await sleep(50);
      quickButton('quality', 'High').click(); await sleep(50);
      const box = document.querySelector('#panel .lsp-message');
      out.ui.autoScale = { afterClick: S.get('display.autoScale'), message: box.hidden ? '' : box.textContent };
      const undo = box.querySelector('button'); if (undo) undo.click(); await sleep(50);
      out.ui.autoScale.afterUndo = S.get('display.autoScale');
      S.set('display.autoScale', false);
      S.setLook('Landscape'); S.setQuality('High'); await sleep(50);
      // Each main control changes the picture: the largest of the differences between its two
      // ends at four cameras (each shows best somewhere else: the sky low, big coins from behind).
      const poses = { overview: start, close: POSES.close, low: POSES.low, back: POSES.back };
      async function effect(set0, set1) {
        const best = { diff: 0, pose: null };
        for (const [name, pose] of Object.entries(poses)) {
          L.controls.setPose(pose);
          S.setLook('Landscape'); S.setMany(set0); const a = await settled(700);
          S.setMany(set1); const b = await settled(700);
          const d = gridDiff(a, b);
          if (d > best.diff) { best.diff = Math.round(d * 100) / 100; best.pose = name; }
        }
        return best;
      }
      const P = (cid, oid) => QUICK.find((q) => q.id === cid).options.find((o) => o.id === oid).set;
      out.effects.timeOfDay = await effect(P('timeOfDay', 'night'), P('timeOfDay', 'day'));
      out.effects.sky = await effect(P('sky', 'on'), P('sky', 'off'));
      out.effects.glow = await effect(P('glow', 'off'), P('glow', 'strong'));
      out.effects.haze = await effect(P('haze', 'none'), P('haze', 'thick'));
      out.effects.cellShape = await effect(P('cellShape', 'smooth'), P('cellShape', 'boxes'));
      out.effects.height = await effect({ 'amp.exaggeration': 2 }, { 'amp.exaggeration': 30 });
      out.effects.colours = await effect({ 'color.palette': 'film' }, { 'color.palette': 'grey' });
      out.effects.bigCoins = await effect(P('bigCoins', 'normal'), P('bigCoins', 'towering'));
      S.setLook('Landscape'); L.controls.setPose(POSES.close); await settled(500);
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => [
      ['the look select lists the eleven looks (' + v.ui.looks.length + ')', v.ui.looks.join() === 'Landscape,BitcoinTimelapse.com,Daylight,Golden hour,Earth,Whales,Pulse,Outputs,Money map,Linear,Paper'],
      ['five quality buttons', v.ui.qualities.join() === 'Performance,Balanced,High,Ultra,Extreme'],
      ['status reads the look and quality; Advanced starts closed (' + v.ui.status + ')', v.ui.status === 'Landscape \u00b7 ' + v.ui.quality && v.ui.advancedClosed === true],
      ['every option of every quick control selects itself (' + v.clicks.length + ' options' + (v.bad.length ? '; failed ' + v.bad.join(', ') : '') + ')', v.clicks.length >= 30 && v.bad.length === 0],
      ['the look select and quality buttons drive the store (' + v.ui.statusAfter + ')', v.ui.lookAfterSelect === 'Golden hour' && v.ui.qualityAfterClick === 'Balanced' && v.ui.statusAfter === 'Golden hour \u00b7 Balanced'],
      ['a quality button turns auto scale off and Undo turns it back on (' + v.ui.autoScale.message + ')', v.ui.autoScale.afterClick === false
        && /^Auto scale off: High renders at 100% resolution/.test(v.ui.autoScale.message) && v.ui.autoScale.afterUndo === true],
      ...Object.entries(v.effects).map(([k, e]) => [k + ' changes the picture (mean RGB difference ' + e.diff + ' at the ' + e.pose + ' camera)', e.diff >= 10]),
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'looks',
    timeout: 480000,
    script: `await idle(); await sleep(800);
      const S = L.settings; const start = L.controls.getPose();
      const out = { cameras: {}, shots: [], count: S.looks.length };
      for (const [cam, pose] of [['overview', start], ['map', POSES.map], ['close', POSES.close]]) {
        L.controls.setPose(pose);
        const grids = {};
        for (const look of S.looks) {
          S.setLook(look);
          grids[look] = await settled(1200);
          out.shots.push([cam + '-' + look, await jpeg(640, 360)]);
        }
        const pairs = [];
        const names = Object.keys(grids);
        for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
          pairs.push([names[i] + ' / ' + names[j], Math.round(gridDiff(grids[names[i]], grids[names[j]]) * 100) / 100]);
        }
        pairs.sort((a, b) => a[1] - b[1]);
        out.cameras[cam] = { min: pairs[0], closest: pairs.slice(0, 3) };
      }
      S.setLook('Landscape');
      out.frameError = L.frameError || null;
      const ink = () => document.getElementById('labels').classList.contains('lbl-on-light');
      await sleep(100); out.labelInk = { landscape: ink() };
      S.setLook('Paper'); await sleep(100); out.labelInk.paper = ink();
      S.setLook('Landscape'); await sleep(100); out.labelInk.back = ink();
      // Earth's sea reaches the horizon: looking out past the front edge (z 207) shows water where
      // other looks show the sky's ground colour, the floor moves with the camera, and picking
      // there still finds no cell. Back on Landscape the floor covers the landscape only.
      const floor = L.view.terrain.meshes.floor;
      const seaward = { x: 600, y: 30, z: 260, yaw: 180, pitch: -25 };
      const lowerHalf = async () => {
        const d = (await frameImage(48, 27)).getContext('2d').getImageData(0, 14, 48, 13).data;
        let r = 0, g = 0, b = 0;
        for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
        const n = d.length / 4;
        return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
      };
      S.setLook('Earth'); L.controls.setPose(seaward); await settled(800);
      out.sea = { look: S.get('geo.groundHorizon'), size: floor.scale.x, offset: Math.abs(floor.position.x - L.view.camera.position.x),
        colour: await lowerHalf(), pick: L.view.pick(innerWidth / 2, innerHeight * 0.75) };
      L.controls.setPose({ ...seaward, x: 300 }); await settled(500);
      out.sea.follows = Math.abs(floor.position.x - 300) < 1e-6;
      S.setLook('Landscape'); await settled(800);
      out.noSea = { size: floor.scale.x, colour: await lowerHalf() };
      L.controls.setPose(start);
      return out;`,
    node: (v) => {
      if (shots) for (const [name, url] of v.shots) writeFileSync(join(shots, 'look-' + name.replace(/ /g, '-').toLowerCase() + '.jpg'), Buffer.from(url.split(',')[1], 'base64'));
      v.shots = v.shots.map(([name]) => name);
    },
    // From the overview the landscape is a strip over about a quarter of the frame, and the data
    // looks (Outputs, Money map, Linear) share one background, so the frame means of two of them
    // differ by about 5 even where their strips look nothing alike: there a look only has to
    // change the frame visibly (3; a look that failed to apply scores about 0). The map and close
    // cameras, where the landscape fills the frame, need 10.
    expect: (v) => [
      ...Object.entries(v.cameras).map(([cam, c]) => {
        const need = cam === 'overview' ? 3 : 10;
        return ['all ' + v.count + ' looks differ by ' + need + ' or more at the ' + cam + ' camera (closest pair ' + c.min[0] + ': ' + c.min[1] + ')', c.min[1] >= need];
      }),
      ['axis labels turn to dark ink on Paper\'s white ground and back', !v.labelInk.landscape && v.labelInk.paper && !v.labelInk.back],
      ['Earth\'s sea reaches the horizon and follows the camera (floor ' + Math.round(v.sea.size) + ' units, lower half rgb ' + v.sea.colour.join(',') + ')',
        v.sea.look === true && v.sea.size > 10000 && v.sea.offset < 1e-6 && v.sea.follows && v.sea.colour[2] > v.sea.colour[0] + 40],
      ['the sea holds no data: picking past the landscape finds nothing', v.sea.pick === null],
      ['other looks keep the floor to the landscape (' + Math.round(v.noSea.size) + ' units, lower half rgb ' + v.noSea.colour.join(',') + ')',
        v.noSea.size < 1100 && Math.abs(v.noSea.colour[2] - v.noSea.colour[0]) < 40],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'user-presets',
    timeout: 120000,
    script: `await idle(); await sleep(500);
      const S = L.settings; const out = {};
      out.quality = S.quality; // saved looks keep the quality they were saved at
      localStorage.removeItem('utxo-landscape-presets-v1');
      await openPanel();
      const row = document.querySelector('#panel [data-quick="look"]');
      const select = row.querySelector('select');
      select.value = 'Daylight'; select.dispatchEvent(new Event('change')); await sleep(50);
      quickButton('haze', 'thick').click(); quickButton('glow', 'strong').click(); await sleep(50);
      out.before = { look: S.look, modified: S.modified, status: document.querySelector('#panel .lsp-status').textContent };
      row.querySelector('[data-act="save"]').click(); await sleep(50);
      const input = row.querySelector('input.lsq-name');
      out.formOpen = !row.querySelector('.lsq-saveform').hidden && document.activeElement === input;
      input.value = 'Check hazy noon';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await sleep(100);
      out.saved = { look: S.look, modified: S.modified, status: document.querySelector('#panel .lsp-status').textContent,
        listed: Array.from(select.querySelectorAll('optgroup[label="Saved"] option')).map((o) => o.value),
        message: document.querySelector('#panel .lsp-message').textContent };
      const stored = JSON.parse(localStorage.getItem('utxo-landscape-presets-v1') || 'null');
      out.stored = stored && stored.presets.map((p) => [p.name, p.look, p.quality, Object.keys(p.overrides).sort().join(',')]);
      // A fresh store on the same storage (as after a reload) lists it and reproduces the values.
      const { createSettingsStore } = await import('/settings.js');
      const { SCHEMA, PRESETS } = await import('/settings.schema.js');
      const fresh = createSettingsStore(SCHEMA, PRESETS, { storage: localStorage, autosave: false });
      fresh.setLook('Check hazy noon');
      out.freshMatches = SCHEMA.filter((e) => e.preset !== false).every((e) => JSON.stringify(fresh.get(e.id)) === JSON.stringify(S.get(e.id)));
      // Switch away and back through the select.
      select.value = 'Landscape'; select.dispatchEvent(new Event('change')); await sleep(50);
      out.away = { look: S.look, fog: S.get('light.fogDensity') };
      select.value = 'Check hazy noon'; select.dispatchEvent(new Event('change')); await sleep(50);
      out.back = { look: S.look, fog: S.get('light.fogDensity'), modified: S.modified };
      // Delete, then undo from the message.
      row.querySelector('[data-act="delete"]').click(); await sleep(100);
      out.deleted = { look: S.look, listed: Array.from(select.querySelectorAll('optgroup[label="Saved"] option')).length,
        stored: JSON.parse(localStorage.getItem('utxo-landscape-presets-v1')).presets.length };
      document.querySelector('#panel .lsp-message button.lsp-link').click(); await sleep(100);
      out.undone = { look: S.look, stored: JSON.parse(localStorage.getItem('utxo-landscape-presets-v1')).presets.length };
      // A built-in name is refused with a message.
      row.querySelector('[data-act="save"]').click(); await sleep(50);
      input.value = 'High'; input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await sleep(50);
      out.refused = { message: document.querySelector('#panel .lsp-message').textContent, formOpen: !row.querySelector('.lsq-saveform').hidden };
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      localStorage.removeItem('utxo-landscape-presets-v1');
      return out;`,
    expect: (v) => [
      ['changing quick settings marks the look changed (' + v.before.status + ')', v.before.look === 'Daylight' && v.before.modified && v.before.status === 'Daylight \u00b7 ' + v.quality + ' \u00b7 6 changed'],
      ['Save\u2026 opens a focused name field', v.formOpen],
      ['Enter saves it as the active look (' + v.saved.status + ')', v.saved.look === 'Check hazy noon' && !v.saved.modified && v.saved.listed.join() === 'Check hazy noon' && v.saved.status === 'Check hazy noon (saved) \u00b7 ' + v.quality],
      ['stored in this browser: base look, quality and the changed settings', JSON.stringify(v.stored) === JSON.stringify([['Check hazy noon', 'Daylight', v.quality, 'fx.bloom,fx.bloomRadius,fx.bloomStrength,fx.bloomThreshold,light.fogDensity,light.fogHeightFalloff']])],
      ['a fresh store on the same storage reproduces it', v.freshMatches],
      ['choosing it again restores its values', v.away.look === 'Landscape' && v.back.look === 'Check hazy noon' && v.back.fog === 0.008 && !v.back.modified],
      ['Delete removes it and keeps the values on Daylight; Undo brings it back', v.deleted.look === 'Daylight' && v.deleted.listed === 0 && v.deleted.stored === 0 && v.undone.look === 'Check hazy noon' && v.undone.stored === 1],
      ['a built-in name is refused with a message (' + v.refused.message + ')', /built-in name/.test(v.refused.message) && v.refused.formOpen],
    ],
  },
  {
    name: 'advanced-needs',
    shot: 'advanced-needs.png',
    script: `await idle(); await sleep(500);
      const S = L.settings; const out = {};
      await openPanel();
      L.panel.reveal('fx.bloomStrength'); await sleep(100);
      out.advancedOpen = !L.panel.advanced._closed;
      const bloomIds = ['fx.bloomStrength', 'fx.bloomThreshold', 'fx.bloomRadius', 'fx.bloomMips'];
      out.bloomOnInert = bloomIds.some((id) => settingRow(id).classList.contains('lsp-inert'));
      S.set('fx.bloom', false); await sleep(100);
      out.bloomOffInert = bloomIds.every((id) => settingRow(id).classList.contains('lsp-inert'));
      out.bloomTitle = settingRow('fx.bloomStrength').querySelector('.name').title.split('\\n').pop();
      S.set('fx.bloom', true); S.set('light.shadows', false); await sleep(100);
      out.cascades = { inert: settingRow('light.cascades').classList.contains('lsp-inert'), title: settingRow('light.cascades').querySelector('.name').title.split('\\n').pop() };
      S.set('light.shadows', true); await sleep(100);
      out.advancedTitle = L.panel.advanced.$title.textContent;
      out.changedList = Array.from(document.querySelectorAll('#panel .lsp-ov-item')).length;
      // Online, a first visit also turns on auto scale (personal preferences): those may be listed.
      out.governedChanged = Object.keys(S.overrides()).filter((id) => S.entry(id).preset !== false).length;
      S.setLook('BitcoinTimelapse.com'); await sleep(100);
      const shadowRow = document.querySelector('#panel [data-quick="shadows"]');
      out.film = { shadowsInert: shadowRow.classList.contains('lsq-inert'), shadowsTitle: shadowRow.querySelector('.lsq-label').title.split('\\n').pop(),
        todInert: document.querySelector('#panel [data-quick="timeOfDay"]').classList.contains('lsq-inert'),
        sunInert: settingRow('light.sunElevation').classList.contains('lsp-inert'), status: document.querySelector('#panel .lsp-status').textContent, quality: S.quality };
      // Haze is a slider: a density between its stops is a point on it, one beyond Thick is set by hand.
      S.setLook('Landscape'); S.set('light.fogDensity', 0.003); await sleep(100);
      out.between = document.querySelector('#panel [data-quick="haze"] .lsq-mixed').hidden;
      S.set('light.fogDensity', 0.03); await sleep(100);
      out.mixed = !document.querySelector('#panel [data-quick="haze"] .lsq-mixed').hidden;
      out.matches = L.panel.filter('bloom');
      out.searching = { quickHidden: L.panel.quick.domElement.hidden, advancedOpen: !L.panel.advanced._closed };
      L.panel.filter('');
      out.afterSearch = { quickHidden: L.panel.quick.domElement.hidden };
      S.setLook('Landscape');
      return out;`,
    expect: (v) => [
      ['reveal opens Advanced', v.advancedOpen],
      ['bloom off dims the bloom settings and says why (' + v.bloomTitle + ')', !v.bloomOnInert && v.bloomOffInert && v.bloomTitle === 'No effect with Bloom off.'],
      ['shadows off dims the cascade setting (' + v.cascades.title + ')', v.cascades.inert && v.cascades.title === 'No effect with Shadows off.'],
      ['Advanced counts the changed settings (' + v.advancedTitle + ', ' + v.changedList + ' listed, ' + v.governedChanged + ' of them look or quality)', v.advancedTitle === (v.changedList ? 'Advanced \u00b7 ' + v.changedList + ' changed' : 'Advanced') && v.governedChanged === 0],
      ['BitcoinTimelapse.com dims Shadows and the sun direction, not Time of day (' + v.film.shadowsTitle + ')', v.film.shadowsInert && v.film.sunInert && !v.film.todInert && v.film.shadowsTitle === 'No effect with Sun intensity 0.' && v.film.status === 'BitcoinTimelapse.com \u00b7 ' + v.film.quality],
      ['a fog density between the Haze stops sits on its slider; one beyond Thick shows Haze as mixed', v.between && v.mixed],
      ['search finds the bloom settings and steps the quick settings aside', v.matches >= 5 && v.searching.quickHidden && v.searching.advancedOpen && !v.afterSearch.quickHidden],
    ],
  },
  {
    name: 'render-layouts',
    timeout: 120000,
    script: `await idle(); await sleep(500);
      // Every scene-pass attachment layout renders: switching effects that add or drop G-buffer
      // attachments must not leave a stale pipeline behind (which failed validation and turned the
      // frame black, render/gbuffer.js).
      const S = L.settings; const errors = [];
      const original = console.error;
      console.error = (...a) => { const t = a.map(String).join(' '); if (/GPUValidationError|Invalid CommandBuffer/.test(t)) errors.push(t.slice(0, 160)); original.apply(console, a); };
      const brightness = async () => { const d = (await frameImage(48, 27)).getContext('2d').getImageData(0, 0, 48, 27).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2]; return Math.round(s / (d.length / 4 * 3)); };
      L.controls.setPose(POSES.close); await settled(1500, 15000);
      const steps = [
        ['High', () => { S.setQuality('High'); S.setLook('Landscape'); }],
        ['Performance (no G-buffer)', () => S.setQuality('Performance')],
        ['Extreme', () => S.setQuality('Extreme')],
        ['Extreme, motion blur on', () => S.set('fx.motionBlur', true)],
        ['Extreme, motion blur off', () => S.set('fx.motionBlur', false)],
        ['SSAA 1', () => S.set('display.ssaa', 1)],
        ['TRAA', () => S.set('display.aa', 'traa')],
        ['SSAA 2 again', () => S.set('display.ssaa', 2)],
        ['GTAO through the denoise blur', () => S.set('fx.ao', 'gtao')],
        ['SSR off', () => S.set('fx.ssr', false)],
        ['AO off', () => S.set('fx.ao', 'off')],
        ['SSR on, AO off', () => S.set('fx.ssr', true)],
        ['SSGI on', () => S.set('fx.ssgi', true)],
        ['motion blur on', () => S.set('fx.motionBlur', true)],
      ];
      const out = [];
      for (const [name, fn] of steps) { fn(); await sleep(1200); await settled(500, 4000); out.push([name, await brightness()]); }
      console.error = original;
      S.setQuality('High'); S.setLook('Landscape');
      return { out, errors: errors.slice(0, 3), errorCount: errors.length, frameError: L.frameError || null };`,
    expect: (v) => [
      ['every attachment layout renders (' + v.out.map(([n, b]) => n + ' ' + b).join(', ') + ')', v.out.every(([, b]) => b > 25)],
      ['no WebGPU validation errors' + (v.errorCount ? ': ' + v.errors.join(' | ') : ''), v.errorCount === 0],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'quality-clarity',
    timeout: 240000,
    script: `await idle(); await sleep(800);
      // October 2026: High and Ultra looked softer than Balanced and shimmered with the camera
      // still (TRAA over spikes thinner than a pixel), and Extreme showed GTAO's noise tile as
      // dark speckles. At the camera where it was reported, every tier from Balanced up must be
      // still, use SMAA and SSAO at full resolution, and its ambient occlusion must be no noisier
      // than Balanced's. AO noise is the fine detail of what AO changes: the frame with AO minus
      // the frame without, less its 7 x 7 local mean. (Scores on the frame alone could not
      // tell: TRAA's shimmer raised a sharpness score, and the dark gaps between spikes swamped
      // a speckle count. Before the change: Balanced 0.82, High 2.8, Ultra 2.84, Extreme 4.67;
      // GTAO through the depth-aware blur still measured 1.9 at High and 2.78 at Extreme.)
      const S = L.settings; const errors = [];
      const original = console.error;
      console.error = (...a) => { const t = a.map(String).join(' '); if (/GPUValidationError|Invalid CommandBuffer/.test(t)) errors.push(t.slice(0, 160)); original.apply(console, a); };
      await L.seek(tip); await idle();
      S.setMany({ 'display.autoScale': false, 'camera.fov': 70, 'amp.exaggeration': 16.1 });
      const POSE = { x: 991.128, y: 34.356, z: 166.546, yaw: 60.08, pitch: -16.77 };
      // A 700 x 400 crop of the landscape (1600 x 900 frame) in the frame that drew it.
      const crop = () => new Promise((resolve) => { L.view.invalidate(); requestAnimationFrame(() => {
        const k = canvas.width / 1600; const w = Math.round(700 * k); const h = Math.round(400 * k);
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(canvas, Math.round(420 * k), Math.round(380 * k), w, h, 0, 0, w, h);
        resolve({ w, h, c, d: ctx.getImageData(0, 0, w, h).data });
      }); });
      const gray = ({ w, h, d }) => { const g = new Float32Array(w * h); for (let i = 0; i < w * h; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; return g; };
      const aoNoise = (withAO, withoutAO) => { const { w, h } = withAO; const a = gray(withAO); const b = gray(withoutAO);
        const d = new Float32Array(w * h); for (let i = 0; i < d.length; i++) d[i] = a[i] - b[i];
        const I = new Float64Array((w + 1) * (h + 1));
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) I[(y + 1) * (w + 1) + x + 1] = d[y * w + x] + I[y * (w + 1) + x + 1] + I[(y + 1) * (w + 1) + x] - I[y * (w + 1) + x];
        let s = 0; let n = 0;
        for (let y = 3; y < h - 3; y++) for (let x = 3; x < w - 3; x++) {
          const box = I[(y + 4) * (w + 1) + x + 4] - I[(y - 3) * (w + 1) + x + 4] - I[(y + 4) * (w + 1) + x - 3] + I[(y - 3) * (w + 1) + x - 3];
          s += Math.abs(d[y * w + x] - box / 49); n++;
        }
        return Math.round(s / n * 1000) / 1000; };
      const still = async () => { let prev = await crop(); let s = 0;
        for (let i = 0; i < 10; i++) { await sleep(40); const next = await crop(); let t = 0;
          for (let j = 0; j < next.d.length; j++) if (j % 4 !== 3) t += Math.abs(next.d[j] - prev.d[j]);
          s += t / (next.d.length * 0.75); prev = next; }
        return Math.round(s / 10 * 1000) / 1000; };
      const out = { tiers: {}, shots: [] };
      for (const q of ['Balanced', 'High', 'Ultra', 'Extreme']) {
        S.setQuality(q); L.controls.setPose(POSE);
        await settled(1500, 15000); await idle(); await sleep(1500);
        const img = await crop();
        const p = L.view.post.plan;
        const stillness = await still();
        S.set('fx.ao', 'off'); await settled(1200, 8000); await sleep(800);
        const noAO = await crop(); S.reset('fx.ao'); await settled(1200, 8000);
        out.tiers[q] = { still: stillness, aoNoise: aoNoise(img, noAO),
          scale: L.view.stats.scale, aa: p.traa ? 'traa' : p.smaa ? 'smaa' : p.fxaa ? 'fxaa' : 'none', motionBlur: p.motionBlur, ao: p.ao };
        out.shots.push([q, img.c.toDataURL('image/png'), await jpeg(1600, 900)]);
      }
      console.error = original;
      S.reset(['camera.fov', 'amp.exaggeration']); S.setQuality('High');
      return { ...out, errors: errors.slice(0, 3), errorCount: errors.length, frameError: L.frameError || null };`,
    node: (v) => {
      if (shots) for (const [q, crop, frame] of v.shots) {
        writeFileSync(join(shots, 'quality-' + q.toLowerCase() + '-crop.png'), Buffer.from(crop.split(',')[1], 'base64'));
        writeFileSync(join(shots, 'quality-' + q.toLowerCase() + '.jpg'), Buffer.from(frame.split(',')[1], 'base64'));
      }
      v.shots = v.shots.map(([q]) => q);
    },
    expect: (v) => {
      const t = v.tiers; const b = t.Balanced;
      const fmt = (q) => q + ' still ' + t[q].still + ', AO noise ' + t[q].aoNoise + ', ' + t[q].ao + ', ' + t[q].aa + ', scale ' + t[q].scale;
      return [
        ...Object.keys(t).map((q) => [q + ' is still with the camera parked (' + fmt(q) + ')', t[q].still < 0.3]),
        ...['High', 'Ultra', 'Extreme'].map((q) => [q + "'s ambient occlusion is no noisier than Balanced's (" + t[q].aoNoise + ' vs ' + b.aoNoise + ')', t[q].aoNoise <= 1.25 * b.aoNoise + 0.05]),
        ['Balanced to Extreme use SMAA and SSAO at full resolution without motion blur', Object.values(t).every((x) => x.aa === 'smaa' && x.ao === 'ssao' && x.scale === 1 && x.motionBlur === false)],
        ['no WebGPU validation errors' + (v.errorCount ? ': ' + v.errors.join(' | ') : ''), v.errorCount === 0],
        ['no frame errors', v.frameError === null],
      ];
    },
  },
  {
    name: 'god-rays',
    timeout: 120000,
    script: `await idle(); await sleep(500);
      // Facing a low sun, god rays change the picture. Until October 2026 their sky mask took the
      // view ray from the post pass's own camera, never met the sun, and the setting did nothing.
      const S = L.settings; const u = L.view.env.uniforms;
      S.setQuality('High'); S.setLook('Golden hour'); S.set('light.sunElevation', 6); await sleep(600);
      let best = null;
      for (let yaw = -180; yaw < 180; yaw += 5) {
        L.controls.setPose({ x: 600, y: 30, z: 120, yaw, pitch: 0 }); await sleep(40);
        const d = Math.hypot(u.sunScreen.value.x - 0.5, u.sunScreen.value.y - 0.5);
        if (u.sunVisible.value > 0.5 && (!best || d < best.d)) best = { yaw, d };
      }
      L.controls.setPose({ x: 600, y: 30, z: 120, yaw: best.yaw, pitch: 0 });
      S.set('light.godRays', false); const off = await settled(1500);
      S.set('light.godRays', true); const on = await settled(1500);
      const shot = await jpeg(640, 360);
      S.setLook('Landscape'); L.controls.setPose(POSES.close);
      return { yaw: best.yaw, diff: Math.round(gridDiff(off, on) * 100) / 100, shot, frameError: L.frameError || null };`,
    node: (v) => {
      if (shots) writeFileSync(join(shots, 'god-rays.jpg'), Buffer.from(v.shot.split(',')[1], 'base64'));
      v.shot = 'god-rays.jpg';
    },
    expect: (v) => [
      ['god rays change the picture facing a low sun (Golden hour, mean RGB difference ' + v.diff + ')', v.diff >= 5],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'earth-horizon',
    timeout: 180000,
    script: `await idle(); await sleep(500);
      // Earth's sea seen from high up (render/index.js horizonFar, render/env.js volume box).
      const S = L.settings; const start = L.controls.getPose(); const startQuality = S.quality;
      const bands = async () => {
        const d = (await frameImage(48, 27)).getContext('2d').getImageData(0, 0, 48, 27).data;
        const out = [];
        for (let band = 0; band < 9; band++) {
          let r = 0, g = 0, b = 0;
          for (let i = band * 3 * 48 * 4; i < (band + 1) * 3 * 48 * 4; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
          out.push([r, g, b].map((c) => Math.round(c / 144)));
        }
        return out;
      };
      const out = { backend: L.view.backend };
      S.setQuality('High'); S.setLook('Earth');
      // From the height ceiling, 30 degrees down: below the top band of sky every band is sea. The
      // 6,000-unit far plane cut the sea a few degrees below the horizon and left a brown band
      // (the sky beneath the horizon) between the sea and the sky.
      L.controls.setPose({ x: 480, y: 4000, z: 640, yaw: 0, pitch: -30 }); await settled(1200);
      out.top = { far: Math.round(L.view.camera.far), floor: Math.round(L.view.terrain.meshes.floor.scale.x), bands: await bands() };
      // Ultra's volumetric light 1,500 units up: next to no haze lies under the camera, so the frame
      // stays High's. With the camera above the volume box the sky leaked into the volumetric pass
      // and washed the sea out around a dark square under the camera.
      const high = { x: 480, y: 1500, z: 1400, yaw: 0, pitch: -40 };
      L.controls.setPose(high); const gHigh = await settled(1200);
      out.volumetric = { quality: S.setQuality('Ultra') };
      const gUltra = await settled(1500);
      out.volumetric.on = !!L.view.env.volumetricOn;
      out.volumetric.diff = Math.round(gridDiff(gHigh, gUltra) * 100) / 100;
      // Other looks keep the 6,000-unit far plane.
      S.setQuality('High'); S.setLook('Landscape'); await settled(600);
      out.otherFar = L.view.camera.far;
      S.setQuality(startQuality); L.controls.setPose(start);
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => [
      ['from 4,000 units up Earth\'s sea reaches the horizon: far plane ' + v.top.far + ', bands below the sky ' + v.top.bands.slice(1).map((c) => c.join(',')).join(' '),
        v.top.far > 100000 && v.top.floor >= 2.2 * v.top.far - 1 && v.top.bands.slice(1).every(([r, , b]) => b > r + 40)],
      ['Ultra\'s volumetric light leaves the sea under a high camera as High shows it (mean RGB difference ' + v.volumetric.diff + ')',
        v.backend !== 'webgpu' || (v.volumetric.on && v.volumetric.diff < 3)],
      ['other looks keep the 6,000-unit far plane (' + v.otherFar + ')', v.otherFar === 6000],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    // Detail follows the rendered pixels and Balanced keeps the whale rows out of the shadow maps
    // (November 2026). At block 840,000 in the middle view, Balanced drew 38.6M triangles a frame,
    // 7.2M of them whale-row cells redrawn by each shadow cascade; at half resolution it still
    // drew 139,000 columns.
    name: 'device-balance',
    viewport: { width: 1440, height: 900, dpr: 2 },
    timeout: 180000,
    script: DEVICE_BALANCE + `
      const out = { backend: L.view.backend };
      S.setLook('Landscape');
      out.high = await measure('High');
      out.balanced = await measure('Balanced');
      out.half = await measure('Balanced', { 'display.scale': 0.5 });
      out.double = await measure('Balanced', { 'display.scale': 2 });
      S.reset('display.scale'); S.setQuality('High');
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => [
      ['Balanced draws at most 21M triangles a frame in the middle view (' + (v.balanced.tris / 1e6).toFixed(2) + 'M; High ' + (v.high.tris / 1e6).toFixed(2) + 'M)',
        v.backend !== 'webgpu' || v.balanced.tris <= 21e6],
      ['the whale rows cast shadows at High and not at Balanced, from the smooth surface (the stepped mesh casts none)',
        v.high.whaleShadow === true && v.balanced.whaleShadow === false && v.high.steppedShadow === false],
      ['at half resolution Balanced draws at most 32,000 columns and wants at most 52 tiles (' + v.half.columns + ', ' + v.half.desired + ', buffer ' + v.half.height + ' px)',
        v.half.height === 900 && v.half.columns <= 32000 && v.half.desired <= 52],
      ['supersampling adds no columns (' + v.double.columns + ' at scale 2, ' + v.balanced.columns + ' at 1)',
        v.double.height > v.balanced.height && Math.abs(v.double.columns - v.balanced.columns) <= 0.02 * v.balanced.columns],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'device-balance-phone',
    mobile: { width: 390, height: 844, dpr: 3 },
    query: 'startup=adaptive',
    timeout: 120000,
    script: DEVICE_BALANCE + `
      const out = { startup: L.startup ? L.startup.preset : null, quality: S.quality, scaleMax: S.get('display.scaleMax'),
        tiles: S.get('geo.tileBudget'), atlasMiB: Math.round(L.view.terrain.stats.atlasBytes / 1048576 * 100) / 100 };
      out.middle = await measure(null);
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => [
      ['a phone starts at Performance with 64 tiles and renders at most 0.65 of its 3x screen (buffer height ' + v.middle.height + ')',
        v.startup === 'Performance' && v.quality === 'Performance' && v.tiles === 64 && v.scaleMax === 0.65 && v.middle.height <= 1646],
      ['tile memory at most 82 MiB (' + v.atlasMiB + ')', v.atlasMiB <= 82],
      ['the middle view draws at most 34,000 columns (' + v.middle.columns + ')', v.middle.columns <= 34000],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    // Column horizon (November 2026): beyond the columns, cards reach to cells 2 px wide (2.6 at
    // Balanced) so the end of the columns no longer shows as a line, and only cells that can show are
    // listed. The cameras of that work: a, c and e, set above the 95th percentile of the terrain ahead.
    // Triangles on master before it: Balanced 26.76M, 25.16M, 15.43M; High 81.05M, 53.37M, 55.34M.
    name: 'column-horizon',
    viewport: { width: 1600, height: 900, dpr: 2 },
    timeout: 240000,
    script: DEVICE_BALANCE + `
      const HORIZON = { a: [700, 150, 60, -8, 3], c: [500, 120, 110, -10, 5], e: [840, 110, 28, -30, 12] };
      const fwd = (yaw) => [-Math.sin(yaw * Math.PI / 180), -Math.cos(yaw * Math.PI / 180)];
      async function place(x, z, yaw, pitch, above) {
        L.controls.setPose({ x, y: 60, z, yaw, pitch: -60 }); await steady();
        const f = fwd(yaw); const hs = [];
        for (let d = 0; d <= 40; d += 0.5) for (let s = -15; s <= 15; s += 1.5) hs.push(V.heightAt(x + f[0] * d - f[1] * s, z + f[1] * d + f[0] * s) || 0);
        hs.sort((p, q) => p - q);
        L.controls.setPose({ x, y: hs[Math.floor(hs.length * 0.95)] + above, z, yaw, pitch }); await steady();
      }
      S.setLook('Landscape');
      const out = {};
      for (const q of ['Balanced', 'High']) {
        S.setQuality(q); S.setMany({ 'display.autoScale': false });
        for (const [name, p] of Object.entries(HORIZON)) {
          await place(...p);
          out[q + ' ' + name] = { tris: V.stats.triangles, cards: T.stats.cards, columnReach: T.stats.columnRadius * 0.064, cardReach: T.stats.cardRadius * 0.064 };
        }
      }
      // The founder's view (November 2026): 55 units up near the tip, looking 45 degrees down.
      // Nothing under the cards cast shadows then, so at dusk the circle they fill stayed unshaded
      // while the land beyond shaded itself: a bright circle that moved with the camera. The
      // surface hidden under the cards casts for them now. Rows of a 6 x 6 grid: how much darker
      // each gets with shadows on (unshaded, the two nearest rows darkened by 0.2 to 0.3 of the far ones).
      const rows = () => new Promise((resolve) => { V.invalidate(); requestAnimationFrame(() => requestAnimationFrame(() => {
        const c = document.createElement('canvas'); c.width = 6; c.height = 6; const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(canvas, 0, 0, 6, 6); const d = g.getImageData(0, 0, 6, 6).data; const r = [];
        for (let y = 0; y < 6; y++) { let s = 0; for (let x = 0; x < 6; x++) { const i = (y * 6 + x) * 4; s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; } r.push(s / 6); }
        resolve(r); })); });
      S.setQuality('High'); S.setMany({ 'display.autoScale': false });
      await L.seek(inData(973265)); await idle();
      L.controls.setPose({ x: 958.924, y: 54.626, z: 150.858, yaw: 74.09, pitch: -44.76 }); await steady();
      const lit = await rows(); const cards = T.stats.cards;
      // The cards are centred toward the point looked at, not on the ground under the camera:
      // how far inside their edge the centre of the screen lies (world units; negative = outside).
      const hit = V.pick(canvas.clientWidth / 2, canvas.clientHeight / 2); const cam = V.camera.position;
      const ahead = T.stats.cardAhead; const yawR = 74.09 * Math.PI / 180;
      const fx = cam.x - Math.sin(yawR) * ahead, fz = cam.z - Math.cos(yawR) * ahead;
      out.gaze = { ahead: Math.round(ahead * 10) / 10, radius: Math.round(T.stats.cardRadius * 6.4) / 100,
        inside: hit ? Math.round((T.stats.cardRadius * 0.064 - Math.hypot(hit.x - fx, hit.z - fz)) * 10) / 10 : null };
      S.set('light.shadows', false); await steady();
      const unlit = await rows(); S.reset('light.shadows'); await steady();
      out.shade = { cards, drop: unlit.map((u, i) => Math.round((u - lit[i]) * 10) / 10) };
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => {
      const before = { 'Balanced a': 26.76e6, 'Balanced c': 25.16e6, 'Balanced e': 15.43e6, 'High a': 81.05e6, 'High c': 53.37e6, 'High e': 55.34e6 };
      const rows = Object.keys(before).map((k) => [k, v[k]]);
      const f = (n) => (n / 1e6).toFixed(2) + 'M';
      const far = (v.shade.drop[0] + v.shade.drop[1] + v.shade.drop[2]) / 3;
      // The surface under the cards is drawn once more into each shadow cascade.
      const allow = (k) => (k.startsWith('Balanced') ? 1.05 : 1);
      return [
        ...rows.map(([k, r]) => ['cards reach ' + r.cardReach.toFixed(1) + ' units at ' + k + ', past the columns at ' + r.columnReach.toFixed(1) + ' (' + r.cards + ' cards)',
          r.cards > 50000 && r.cardReach >= (k.startsWith('High') ? 55 : 40) && r.cardReach > 1.5 * r.columnReach]),
        ...rows.map(([k, r]) => ['at ' + k + ' at most ' + Math.round((allow(k) - 1) * 100) + '% more triangles than before the cards (' + f(r.tris) + ' against ' + f(before[k]) + ')',
          r.tris <= allow(k) * before[k]]),
        ['from 55 units up the cards near the camera darken with shadows as the land beyond them does (' + v.shade.cards + ' cards; darker by ' + v.shade.drop.join(', ') + ' from top to bottom)',
          v.shade.cards > 50000 && far > 5 && v.shade.drop.slice(3).every((d) => d > 0.45 * far)],
        ['from 55 units up the cards reach past the centre of the screen (' + v.gaze.inside + ' units inside their edge; centre ' + v.gaze.ahead + ' ahead of the camera, radius ' + v.gaze.radius + ')',
          v.gaze.inside !== null && v.gaze.inside >= 5],
        ['no frame errors', v.frameError === null],
      ];
    },
  },
  {
    // A parked, paused view drew the same frame at the display rate (123 frames in 2 s at 60 Hz).
    name: 'idle',
    timeout: 120000,
    script: `await idle(); await sleep(500);
      L.playback.pause(); L.follow.set(false);
      const V = L.view;
      const drawn = async (ms) => { const d0 = V.stats.drawn; await sleep(ms); return V.stats.drawn - d0; };
      // The pixels of the next frame the view draws by itself (no invalidate), at most 2 s away.
      const ownFrame = () => new Promise((resolve) => { const d0 = V.stats.drawn; const t0 = performance.now();
        const tick = () => requestAnimationFrame(() => {
          if (V.stats.drawn === d0 && performance.now() - t0 < 2000) return tick();
          const c = document.createElement('canvas'); c.width = 48; c.height = 27;
          const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(canvas, 0, 0, 48, 27);
          const d = ctx.getImageData(0, 0, 48, 27).data; const g = new Uint8Array(48 * 27 * 3);
          for (let i = 0, j = 0; i < d.length; i += 4) { g[j++] = d[i]; g[j++] = d[i + 1]; g[j++] = d[i + 2]; }
          resolve({ g, own: V.stats.drawn !== d0 }); });
        tick(); });
      await sleep(1500);
      const out = { parked: await drawn(2000) };
      const p = L.controls.getPose();
      const turning = (async () => { for (let i = 1; i <= 120; i++) { L.controls.setPose({ ...p, yaw: p.yaw + i * 0.1 }); await frame(); } })();
      out.turning = await drawn(2000); await turning;
      L.controls.setPose(p); await sleep(1500);
      const before = await ownFrame();
      await L.seek(inData(600000)); await idle();
      out.afterSeek = await drawn(300);
      const after = await ownFrame();
      out.seekDiff = Math.round(gridDiff(before.g, after.g) * 100) / 100; out.ownFrames = before.own && after.own;
      L.playback.play(); await sleep(300);
      out.playing = await drawn(2000);
      L.playback.pause(); await idle();
      out.frameError = L.frameError || null;
      return out;`,
    expect: (v) => [
      ['parked and paused, at most 4 frames in 2 s (' + v.parked + ')', v.parked <= 4],
      ['a turning camera draws at least 60 frames in 2 s (' + v.turning + ')', v.turning >= 60],
      ['a seek while parked is drawn without being asked (' + v.afterSeek + ' frames in the 0.3 s after it, mean RGB difference ' + v.seekDiff + ')',
        v.ownFrames && v.afterSeek >= 5 && v.seekDiff > 1],
      ['1x playback draws at least 100 frames in 2 s (' + v.playing + ')', v.playing >= 100],
      ['no frame errors', v.frameError === null],
    ],
  },
  {
    name: 'device-lost',
    script: `await idle(); await sleep(300);
      const V = L.view; const root = document.getElementById('loading');
      V.renderer.onDeviceLost({ api: 'WebGPU', message: 'simulated by the device-lost check', reason: null });
      await sleep(200);
      const d0 = V.stats.drawn; await sleep(500);
      return { fatal: root.classList.contains('fatal') && !root.hidden, text: root.textContent.trim(), drawnAfter: V.stats.drawn - d0 };`,
    expect: (v) => [
      ['a lost GPU device shows the reload card (' + v.text.slice(0, 120) + ')', v.fatal && /graphics device was lost/.test(v.text) && /Reload the page/.test(v.text)],
      ['and the app stops drawing (' + v.drawnAfter + ' frames)', v.drawnAfter === 0],
    ],
  },
  {
    name: 'settings-audit',
    optIn: 'audit',
    timeout: 3600000,
    script: `await idle(); await sleep(800);
      const { SCHEMA } = await import('/settings.schema.js');
      const S = L.settings;
      const start = L.controls.getPose();
      const startBlock = L.replay.block;
      // Base: Extreme at the Landscape look with every switch on and a custom palette;
      // manual exposure, so brightness changes are not adapted away. (Depth of field keeps
      // SSGI out; settings that need SSGI turn depth of field off through their needs.)
      S.setQuality('Extreme'); S.setLook('Landscape');
      S.setMany({ 'fx.dof': true, 'fx.motionBlur': true, 'fx.ssgi': true, 'fx.ssr': true, 'light.volumetric': true,
        'light.godRays': true, 'color.palette': 'custom', 'display.overlay': false, 'display.autoScale': false });
      const base = S.values();
      const LUT = { name: 'invert.cube', text: 'LUT_3D_SIZE 2\\n1 1 1\\n0 1 1\\n1 0 1\\n0 0 1\\n1 1 0\\n0 1 0\\n1 0 0\\n0 0 0\\n' };
      const ACTIVITY = new Set(['color.heat', 'color.heatGain', 'amp.heatHalfLife', 'amp.heatFloor', 'amp.heatReference', 'amp.heatEdge',
        'amp.heatEdgeBlocks', 'amp.flashSize', 'amp.flashThreshold']);
      const entry = (id) => S.entry(id);
      // Cost settings are tried within safe bounds: their extremes at Extreme quality (a
      // cylinder radius of 8,192 cells, 8 million instances, 4x subdivision) can stall the GPU,
      // and these ranges already show whether a setting changes the picture.
      const SAFE = { 'geo.columnRadius': [16, 2048], 'geo.instanceBudget': [10000, 2000000], 'geo.tileBudget': [32, 320],
        'display.scale': [0.25, 1.5], 'light.volumetricSteps': [8, 128], 'fx.ssgiSamples': [4, 16], 'fx.aoSamples': [4, 32],
        'geo.pixelsPerCell': [1, 32], 'geo.lodBias': [-3, 1], 'geo.columnPixels': [2, 32] };
      const SAFE_OPTIONS = { 'display.ssaa': [1, 2], 'geo.subdivision': [1, 2] };
      const log = new URLSearchParams(location.search).has('auditlog');
      const ping = (i, id) => { if (log) fetch('/__audit?i=' + i + '&id=' + encodeURIComponent(id)).catch(() => {}); };
      const other = (e, v) => {
        if (e.type === 'bool') return !v;
        if (e.type === 'enum') return e.options.find((o) => String(o) !== String(v));
        if (e.type === 'number' || e.type === 'int') return v === e.max ? e.min : e.max;
        if (e.type === 'file') return v ? null : LUT;
        return v;
      };
      // Patches that make a condition hold (with the conditions of the setting it names), or fail.
      function holdPatch(cond, depth = 0) {
        if (cond.any) return holdPatch(cond.any[0], depth);
        const e = entry(cond.id); const v = S.get(cond.id);
        let p = {};
        if ('is' in cond) p = { [cond.id]: cond.is };
        else if ('ne' in cond) p = String(v) === String(cond.ne) ? { [cond.id]: e.type === 'enum' ? other(e, cond.ne) : (cond.ne === 0 ? 0.2 : cond.ne * 2) } : {};
        else if ('gt' in cond) p = v > cond.gt ? {} : { [cond.id]: e.default > cond.gt ? e.default : e.max / 2 };
        else if (cond.notNull) p = { [cond.id]: LUT };
        if (depth < 4 && e.needs) for (const c of e.needs) p = { ...holdPatch(c, depth + 1), ...p };
        return p;
      }
      function failPatch(cond) {
        if (cond.any) return Object.assign({}, ...cond.any.map(failPatch));
        const e = entry(cond.id);
        if ('is' in cond) return { [cond.id]: other(e, cond.is) };
        if ('ne' in cond) return { [cond.id]: cond.ne };
        if ('gt' in cond) return { [cond.id]: Math.max(e.min, Math.min(cond.gt, e.max)) };
        if (cond.notNull) return { [cond.id]: null };
        return {};
      }
      // Numbers at their minimum, default and maximum (a circular range such as hue or azimuth
      // ends where it starts, and a U-shaped one such as focus distance blurs both ends).
      function values(e) {
        if (e.type === 'bool') return [false, true];
        if (e.type === 'enum') return (SAFE_OPTIONS[e.id] || e.options).slice();
        if (e.type === 'number' || e.type === 'int') {
          const [lo, hi] = SAFE[e.id] || [e.min, e.max];
          return [...new Set([lo, Math.min(hi, Math.max(lo, e.default)), hi])];
        }
        if (e.type === 'color') return ['#000000', '#ffffff'];
        if (e.type === 'gradient') return [e.default, [...e.default].reverse().map((s, i, a) => ({ t: a.length > 1 ? i / (a.length - 1) : 0, color: s.color }))];
        return [];
      }
      // Activity settings act on spends: replay blocks after the start block, then look.
      async function capture(e) {
        if (!ACTIVITY.has(e.id)) return settled(500, 4000);
        await L.seek(startBlock); await idle();
        await L.playback.step(30); await idle(); await sleep(120);
        return grid();
      }
      async function spread(e, setup) {
        S.setMany(base); S.setMany(setup);
        const grids = [];
        for (const v of values(e)) { S.set(e.id, v); grids.push(await capture(e)); }
        let d = 0;
        for (let i = 0; i < grids.length; i++) for (let j = i + 1; j < grids.length; j++) d = Math.max(d, gridDiff(grids[i], grids[j]));
        return Math.round(d * 100) / 100;
      }
      const round = (x) => Math.round(x * 100) / 100;
      const cams = { overview: start, close: POSES.close, low: POSES.low };
      const noise = {};
      const rows = new Map();
      let n = 0;
      for (const [cam, pose] of Object.entries(cams)) {
        L.controls.setPose(pose);
        // Noise: the same settings twice, still and with replayed blocks, once the tiles for this
        // camera have loaded.
        S.setMany(base); await settled(2000, 20000);
        const n0 = await settled(800, 4000); const n1 = await settled(800, 4000);
        const g0 = await capture({ id: 'color.heatGain' }); const g1 = await capture({ id: 'color.heatGain' });
        noise[cam] = { still: round(gridDiff(n0, n1)), activity: round(gridDiff(g0, g1)) };
        for (const e of SCHEMA) {
          if (e.preset === false || e.type === 'file') continue;
          ping(n++, cam + ' ' + e.id);
          let setup = {};
          if (e.needs) { S.setMany(base); for (const c of e.needs) setup = { ...setup, ...holdPatch(c) }; }
          const row = rows.get(e.id) || { id: e.id, label: e.label, effect: {}, inertEffect: {} };
          row.effect[cam] = await spread(e, setup);
          if (e.needs) {
            // Break the first condition only (the others hold) and vary the setting again.
            const broken = failPatch(e.needs[0]);
            row.inertEffect[cam] = await spread(e, { ...setup, ...broken });
            row.broken = Object.keys(broken);
          }
          rows.set(e.id, row);
        }
      }
      S.setMany(base); S.setQuality('High'); S.setLook('Landscape'); L.controls.setPose(start);
      return { noise, rows: [...rows.values()], frameError: L.frameError || null };`,
    node: (v) => {
      writeFileSync(join(shots || '.', 'settings-audit.json'), JSON.stringify(v, null, 1));
      const ACTIVITY = ['color.heat', 'color.heatGain', 'amp.heatHalfLife', 'amp.heatFloor', 'amp.heatReference', 'amp.heatEdge', 'amp.heatEdgeBlocks', 'amp.flashSize', 'amp.flashThreshold'];
      const limit = (r, cam) => Math.max(0.5, 3 * (ACTIVITY.includes(r.id) ? v.noise[cam].activity : v.noise[cam].still));
      const best = (r, key) => Object.entries(r[key]).reduce((m, [cam, d]) => (d / limit(r, cam) > m.ratio ? { cam, d, ratio: d / limit(r, cam) } : m), { cam: null, d: 0, ratio: 0 });
      v.noEffect = v.rows.filter((r) => best(r, 'effect').ratio < 1).map((r) => r.id + ' (' + best(r, 'effect').d + ')');
      v.needsWrong = v.rows.filter((r) => r.broken && best(r, 'inertEffect').ratio >= 1).map((r) => { const b = best(r, 'inertEffect'); return r.id + ' with ' + r.broken.join('+') + ' broken (' + b.d + ' at ' + b.cam + ')'; });
    },
    expect: (v) => [
      ['audit ran over ' + v.rows.length + ' settings at ' + Object.keys(v.noise).length + ' cameras (noise ' + JSON.stringify(v.noise) + ')', v.rows.length > 100],
      ['settings without a visible effect in the audit views: ' + (v.noEffect.join(', ') || 'none'), true],
      ['needs that do not hold (the setting still changes the image): ' + (v.needsWrong.join(', ') || 'none'), v.needsWrong.length === 0],
      ['no frame errors', v.frameError === null],
    ],
  },
];

let failures = 0;
const results = {};
const skipped = [];
for (const check of CHECKS) {
  const named = !!only && only.split(',').includes(check.name);
  if (only && !named) continue;
  if (check.optIn && !optIns[check.optIn] && !named) {
    skipped.push(check.name + ' (--' + check.optIn + ')');
    continue;
  }
  const query = new URLSearchParams(check.query || '');
  for (const [k, v] of extraQuery) query.set(k, v);
  let url = base.replace(/[?#].*$/, '') + (String(query) ? '?' + query : '');
  if (check.hash) url += check.hash.replace('BLOCK', String(hashBlock));
  const file = join(tmp, check.name + '.js');
  writeFileSync(file, PRELUDE + '\n' + check.script);
  // mobile: a phone (touch input, mobile viewport); viewport: another desktop window size.
  const m = check.mobile || check.viewport;
  const cli = [checker, '--url', url, '--wait-for', 'window.__landscape && window.__landscape.ready', '--timeout', String(check.timeout || 60000),
    '--settle', '300', '--script', file, '--width', String(m ? m.width : width), '--height', String(m ? m.height : height),
    '--dpr', String(m ? m.dpr : dpr), '--browser', browser];
  if (check.mobile) cli.push('--mobile');
  if (shots && check.shot) cli.push('--screenshot', join(shots, check.shot));
  const run = spawnSync(process.execPath, cli, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: (check.timeout || 60000) + 60000 });
  let report;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    console.log('FAIL ' + check.name + ': browser-check output was not JSON: ' + (run.stderr || run.stdout).slice(0, 400));
    failures++;
    continue;
  }
  const value = report.script && report.script.value;
  if (!value) {
    console.log('FAIL ' + check.name + ': ' + JSON.stringify(report.script && report.script.error ? report.script.error : report.waitFor).slice(0, 400));
    failures++;
    continue;
  }
  if (check.node) await check.node(value);
  results[check.name] = value;
  for (const [label, ok] of check.expect(value)) {
    console.log((ok ? 'PASS ' : 'FAIL ') + check.name + ': ' + label);
    if (!ok) failures++;
  }
  if (report.exceptions && report.exceptions.length) {
    console.log('FAIL ' + check.name + ': page exceptions ' + JSON.stringify(report.exceptions).slice(0, 300));
    failures++;
  }
}
if (shots) writeFileSync(join(shots, 'results.json'), JSON.stringify(results, null, 1));
rmSync(tmp, { recursive: true, force: true });
if (skipped.length) console.log('skipped ' + skipped.join(', '));
console.log(failures ? failures + ' failed' : 'all passed');
process.exit(failures ? 1 : 0);
