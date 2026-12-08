// Transaction view (docs/landscape-transactions-plan.md): a transaction as one arch from the
// coins it spent to the coins it made, ribbons rising red, white across the bridge at its top and
// falling green (ui/tx-layout.js, render/tx-ribbons.js), and a card listing every input and output.
//
// The card shares the inspector's panel (#inspector) and shows while no cell is inspected: a cell
// clicked under a ribbon opens over it, and closing the cell brings the transaction back. Answers
// come from /api/landscape/tx (the landscape Worker running the 2D explorer's lookup code) and are
// kept for the session. Opening a transaction pauses playback, seeks to its block and frames it;
// ← tx and tx → open the transaction that made or spent a coin and keep the ones before as a dim
// trail. Nothing is drawn at a block before a transaction, as in the 2D explorer; at later blocks
// the outputs spent by then are hollow. A pulse runs from the inputs to the outputs when one opens,
// and Follow a coin hops on by itself along the largest coin until it stops or the reader does.
// With owner data published, the card names the exchanges among the coins (replay/owners.js
// entitiesOf) and the ribbons carry their colour near those coins; while coinjoin types are lit
// instead, it names the types of the coins that coinjoin transactions created.
import { groupTx, txCurves, framedPoints, frameTx, ribbonStyle, nextCoin, tracedMark, MAX_RIBBONS } from './tx-layout.js';
import { fmtInt, fmtBtc, isoUtc, escapeHtml } from './format.js';
import { SHARE_ICON } from './share.js';
import { Vector3 } from 'three';

export const TXID = /^[0-9a-f]{64}$/;
export const TRAIL = 5000;           // earlier transactions kept as a dim trail, unless the tx.trail setting says otherwise
const TRAIL_RIBBONS = 40;            // ribbons per side of a trail transaction in the two newest batches
const TRAIL_RIBBONS_FAR = 4;         // and in the older ones, which are also drawn with half the segments
const TRAIL_BATCH = 16;              // trail transactions per batch: a hop rebuilds one batch, never the trail
const PREVIEW_ROWS = 12;             // rows listed before "All n"
const REBUILD_MS = 500;              // a changed block or terrain rebuilds the ribbons at most this often
const PICK_PX = 8;                   // a pointer this close to a ribbon lights it
const PULSE_MS = 2400;               // the pulse's run from the coins spent to the coins made
const SPENDS_WAIT_MS = 350;           // a transaction stays open this long before its spenders are asked for
const FOLLOW_PAUSE_MS = 500;         // Follow a coin waits this long after the pulse (1,800 ms without motion)
const ONLINE = 'https://bitcoinlandscape.com/';
const EXPLORER_2D = 'https://bitcointimelapse.com/explorer';
const ARCH_VIEW = { yaw: 40, pitch: -32 }; // framing direction: from the small amounts and the future, looking down, so coins spread along the amounts lie across the picture and not in one line
const EYE_CLEARANCE = 10;            // the framed camera stays this high above the terrain around the bridge
const MIN_DISTANCE = 60;             // even a small transaction is framed with the land around it
const FRAME_FILL = 0.55;             // the transaction takes this share of the free view, the rest is the land around it
const HOP_VIEW = { yaw: 30, pitch: -45 }; // a hop is framed from one side of the small amounts, a little steeper, so one that runs along the amounts shows its length too,
const HOP_DISTANCE = 10;             // from this many times its size, at least HOP_NEAR units and at most MIN_DISTANCE,
const HOP_NEAR = 1.2;                // so the columns round it stay in the picture;
const HOP_SMALL = 2;                 // one that reaches this far or farther is framed like an arch
const HOP_THICK = 0.03;              // a hop's ribbons are at least this share of its size (up to 0.1 units) wide per CSS px of width
// Linear colours. Value flows from red where the coins are spent (#ff3b3b) through white at the
// bridge to green where coins are made (#33e07a), over a black casing; on a light ground (Paper)
// the white is dark ink and the outputs' casing white.
const SPENT = [1, 0.044, 0.044];
const MADE = [0.033, 0.745, 0.195];
const OUT = [0.92, 0.92, 0.92];
const INK = [0.01, 0.012, 0.018];
const REST = [0.42, 0.42, 0.47];
const MARK = [1, 0.434, 0.014]; // #ffb020, the selected coin
const BLACK = [0, 0, 0];
const WHITE = [1, 1, 1];

// Icons of the card's buttons.
const svg = (d, fill = 'none') => '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + d + '" fill="' + fill + '" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON = {
  replay: svg('M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5'),
  fly: svg('M12 2v4m0 12v4M2 12h4m12 0h4M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0z'),
  rewind: svg('M19 5v14L9 12zM5 5v14'),
  back: svg('M19 12H5m6-6-6 6 6 6'),
  forward: svg('M5 12h14m-6-6 6 6-6 6'),
  stop: svg('M7 7h10v10H7z', 'currentColor'),
  runBack: svg('M11 6l-6 6 6 6m8-12-6 6 6 6'),
  runForward: svg('M13 6l6 6-6 6M5 6l6 6-6 6'),
  fast: svg('M13 2 4 14h7l-1 8 9-12h-7z'),
};
const amountCell = (sat, extra = '') => '<td class="in-amount"><span class="in-cell-main">' + escapeHtml(fmtBtc(sat)) + '</span>' + extra + '</td>';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
// Where each kind of curve sits on the pulse's path.
const PATH = { in: [0, 0.45], rest: [0, 0.45], bridge: [0.45, 0.55], out: [0.55, 1] };
// Where along a ribbon its colour turns: the half next to the bridge, so red and green hold elsewhere.
// A curve's stretch of the pulse's path. A ribbon in two legs shares its side's: a third by the cell, the rest to the bridge.
// One that turns round into the bridge has more legs, each with its stretch (of) from the cell to the bridge.
function legPath(c) {
  const path = PATH[c.kind] || null;
  if (!path || !c.part) return path;
  if (c.of) return (c.kind === 'in' ? c.of : [1 - c.of[1], 1 - c.of[0]]).map((t) => path[0] + (path[1] - path[0]) * t);
  const cut = c.kind === 'in' ? path[0] + (path[1] - path[0]) / 3 : path[1] - (path[1] - path[0]) / 3;
  return (c.part === 'land') === (c.kind === 'in') ? [path[0], cut] : [cut, path[1]];
}
const BLEND = { in: [0.5, 1], out: [0, 0.5] };
// The leg of a ribbon that ends on its cell: the only one, or the one that comes down on it.
const byCell = (c) => !c.part || c.part === 'land';
const OWNER_STRETCH = 0.2;           // the share of a ribbon next to an exchange's coin drawn in its colour
// What the card says about the data its coins are matched against: the exchanges' addresses, or,
// while types are lit, the outputs of coinjoin transactions (docs/landscape-types.md).
const OWNER_WORDS = {
  owners: { find: 'Look for exchanges', busy: 'Looking for exchange addresses', failed: 'Exchange addresses could not be looked up',
    known: 'known exchange addresses', none: 'No coin of this transaction pays one of the', data: 'Owners', light: 'Light shows them in the Owners view' },
  types: { find: 'Look for coinjoins', busy: 'Looking for coinjoin outputs', failed: 'Coinjoin outputs could not be looked up',
    known: 'outputs of known coinjoin transactions', none: 'No coin of this transaction is one of the', data: 'Types', light: 'Light lights that type' },
};
const linear = (hex) => {
  const n = parseInt(String(hex).slice(1), 16) || 0;
  return [16, 8, 0].map((s) => ((n >> s) & 255) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
};
// The part [t0, t1] of a cubic Bézier given as 12 numbers (de Casteljau).
function stretch(p, t0, t1) {
  const at = (q, t) => {
    const l = (a, b) => [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * t);
    const [a, b, c, d] = [0, 3, 6, 9].map((o) => q.slice(o, o + 3));
    const ab = l(a, b), bc = l(b, c), cd = l(c, d), abc = l(ab, bc), bcd = l(bc, cd), m = l(abc, bcd);
    return { left: [...a, ...ab, ...abc, ...m], right: [...m, ...bcd, ...cd, ...d] };
  };
  const tail = t0 > 0 ? at(p, t0).right : p;
  return t1 < 1 ? at(tail, (t1 - t0) / (1 - t0)).left : tail;
}

export function createTxView({
  container, ribbons, camera, canvas, heightAt, rows, blocktimes, apiBase, local = false,
  seek, pause = () => {}, getBlock, poseLookingAt, flyTo, cameraFollows = () => true, trailMax = () => TRAIL, ribbonMax = () => undefined, dustMax = () => 0, txShape = () => 'auto', ghostTop = null, lightGround = () => false, inspectorOpen = () => false,
  closeInspector = () => {}, onChange = () => {}, onShare = () => {}, onRender = () => {}, signature = () => '', notice = () => {},
  owners = null, // {available, lit, tip, kind ('owners' or 'types'), entities, bytes, lookup(points), light(id)} of the Owners view, or null
  fetchImpl = (...a) => fetch(...a),
}) {
  // txid -> answer, for the session. A transaction opens on a partial answer (no spenders: the
  // node alone answers, fast) and is filled in with the whole one, which waits on mempool.space.
  const answers = new Map();
  const filling = new Map(); // txid -> the whole answer's lookup under way
  let cur = null;            // {answer, mark} of the open transaction
  let trail = [];            // earlier {answer, mark, seq}, oldest first
  let trailSeq = 0;          // the next trail entry's seq: its batch is floor(seq / TRAIL_BATCH), for good
  const trailBuilt = new Map(); // batch -> {shape, state} it was last built for
  let trailStale = false;    // some batch was built for another block or terrain: one is refreshed a frame
  let loading = null;        // txid being looked up
  let failure = null;        // {txid, message, online} of a failed open
  let choices = null;        // {created, sat, matches}: outputs of one amount to pick from
  let seq = 0;
  let built = null;          // {block, at, signature} of the ribbons drawn
  let dirty = false;
  let drawn = null;          // {group, curves, nIn} of the open transaction as drawn
  let drawnList = [];        // the open transaction's ribbons as handed to the renderer at the last rebuild
  let trailList = [];        // and the trail's batches
  let rowHover = -1, pickHover = -1, pointer = null, pointerMoved = false;
  let pulseAt = null;        // start of the running pulse (performance.now), or null
  let following = null;      // {dir} of a running Follow a coin, or null
  let fast = false;          // Animation off: no pulse, no camera flight, no pause between Follow a coin's hops
  // The owner data is one of two datasets, exchanges or coinjoin types, and an entity index means
  // something only in the one it was looked up in: results are kept per dataset.
  const ownerKind = () => (owners && owners.kind && OWNER_WORDS[owners.kind()] ? owners.kind() : 'owners');
  const ownerKey = (txid) => ownerKind() + ':' + txid;
  const ownerOf = new Map(); // ownerKey -> {inputs, outputs}: entity index per coin, -1 none, null past the owner tip
  let ownerBusy = null;      // ownerKey being looked up
  let ownerError = null;
  let cardKind = 'owners';   // the dataset the card was last drawn for (set when it is drawn: owners is not ready yet here)
  const card = document.createElement('div');
  card.className = 'tx-card';
  // The line of the inputs of unknown age names itself where it fades out, in the axis labels' layer.
  const stubTag = document.createElement('div');
  stubTag.className = 'tx-stub-tag';
  stubTag.hidden = true;
  (document.getElementById('labels') || document.body).append(stubTag);
  // What the ribbon under the pointer carries and what a click on it opens, beside the pointer.
  const tip = document.createElement('div');
  tip.className = 'tx-tip';
  tip.hidden = true;
  stubTag.after(tip);
  const v3 = new Vector3();
  let stubAt = null;         // control points of the drawn line of inputs of unknown age, or null

  async function lookup(path) {
    let r = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        r = await fetchImpl(apiBase + path);
      } catch {
        return { offline: true };
      }
      // Lookups are limited past a burst: one more try after the wait the answer names.
      if (r.status !== 429 || attempt) break;
      await new Promise((ok) => setTimeout(ok, (Number(r.headers.get('Retry-After')) || 2) * 1000 + 100));
    }
    let body = null;
    try {
      body = await r.json();
    } catch { /* not JSON */ }
    if (r.ok && body && !body.error) return { body };
    // The native explorer of a local run answers no transaction lookups.
    if (local && (r.status === 501 || (r.status === 404 && !/transaction/i.test(body?.error || '')))) return { offline: true };
    if (r.status === 429) return { error: 'Too many lookups at once. Wait a few seconds and try again.' };
    return { error: body?.error || 'The lookup failed (' + r.status + ').' };
  }

  /**
   * The whole answer of a transaction opened on a partial one, put in its place wherever it is
   * shown. wait: ms it must stay open first, so a hop only passed through costs no lookup.
   * Returns the answer, or null (it was left, or the lookup failed).
   */
  async function fill(txid, wait = SPENDS_WAIT_MS) {
    if (wait) {
      await sleep(wait);
      // Following back needs no spenders: they are asked for where it stops.
      if (!cur || cur.answer.txid !== txid || (following && following.dir === 'back')) return null;
    }
    const known = answers.get(txid);
    if (known && !known.partial) return known;
    let ask = filling.get(txid);
    if (!ask) {
      ask = lookup('/api/landscape/tx?txid=' + txid).finally(() => filling.delete(txid));
      filling.set(txid, ask);
    }
    const res = await ask;
    const here = cur && cur.answer.txid === txid;
    if (!res.body) {
      if (here && cur.answer.partial === true) {
        cur.answer = { ...cur.answer, partial: 'failed' };
        renderCard();
      }
      return null;
    }
    answers.set(txid, res.body);
    for (const t of [cur, ...trail]) if (t && t.answer.txid === txid) t.answer = res.body;
    if (here) {
      rebuild();
      renderCard();
      if (owners && owners.lit()) findOwners();
    }
    return res.body;
  }

  /** {kind: 'in' | 'out', row} of the marked coin in an answer, or null. */
  function markedRow(t) {
    if (!t.mark) return null;
    const [txid, vout] = t.mark.split(':');
    if (txid === t.answer.txid) {
      const j = t.answer.outputs.findIndex((o) => String(o.vout) === vout);
      return j >= 0 ? { kind: 'out', row: j } : null;
    }
    const i = t.answer.inputs.findIndex((p) => p.txid === txid && String(p.vout) === vout);
    return i >= 0 ? { kind: 'in', row: i } : null;
  }

  // ---- ribbons -----------------------------------------------------------------------------
  function curvesOf(t, dim, out, cap = TRAIL_RIBBONS) {
    const group = groupTx(t.answer, rows, getBlock(), { cap: dim ? cap : Math.max(2, Math.floor(Number(ribbonMax())) || MAX_RIBBONS), dust: Number(dustMax()) || 0 });
    if (!group) return null;
    // Coins no longer in their cell at the block shown: every input, and the outputs spent by then.
    // Their cell gets a placeholder as tall as the column was with them (not for merged ribbons). The trail
    // keeps its own, so a ribbon of an earlier transaction still ends at the height its coin's column had.
    const gone = !ghostTop ? null : (kind, k) => {
      const r = (kind === 'in' ? group.inputs : group.outputs)[k];
      const sats = r.level > 0 ? [] : kind === 'in' ? r.rows.map((i) => t.answer.inputs[i].satoshi)
        : r.rows.map((j) => t.answer.outputs[j]).filter((o) => o.spent && o.spent.height <= getBlock()).map((o) => o.satoshi);
      return sats.length ? ghostTop(r.x, r.z, sats) : 0;
    };
    const { curves, top, hop = 0, size = 0 } = txCurves(group, heightAt, gone, txShape());
    const near = HOP_THICK * Math.min(hop, 0.1);
    const light = lightGround();
    const outColor = light ? INK : OUT;
    const outCase = light ? WHITE : BLACK;
    const nIn = group.inputs.length;
    const m = markedRow(t);
    const markedRibbon = m ? (m.kind === 'in' ? group.inRibbon : group.outRibbon)[m.row] : -1;
    const block = getBlock();
    let hollowCount = 0, ghosts = 0;
    const found = dim ? null : ownerOf.get(ownerKey(t.answer.txid));
    const stretches = [];
    let wideIn = 0, wideOut = 0; // the widest ribbon on each side, which the bridge's ends match
    const landed = new Set(curves.filter((c) => c.part === 'land').map((c) => c.kind + c.ribbon)); // the ribbons with a leg down on their cell
    for (const c of curves) {
      let style, color = outColor, casing = outCase, to = null, id = -1, hollow = false, blend = BLEND[c.kind];
      if (c.kind === 'ghost') {
        // The placeholder of a column whose coins are gone: an outline in its ribbon's colour.
        style = dim ? { px: 4, alpha: 0.55 } : { px: 5, alpha: 0.9 };
        [color, casing, hollow] = [c.side === 'in' ? SPENT : MADE, BLACK, true];
        if (!dim) id = c.side === 'in' ? c.ribbon : nIn + c.ribbon;
        out.push({ p: c.p, px: style.px, color: [...color, style.alpha], to: null, casing: [...casing, 0.3], id, hollow: true, path: null, near });
        ghosts++;
        continue;
      }
      if (c.kind === 'pin') {
        // The thin line from a ribbon's end, above the columns round its coin, down to the coin.
        style = { px: 1.5, alpha: 0.95 };
        [color, casing] = m && m.kind === c.side && markedRibbon === c.ribbon ? [MARK, BLACK] : c.side === 'in' ? [SPENT, BLACK] : [MADE, outCase];
        if (!dim) id = c.side === 'in' ? c.ribbon : nIn + c.ribbon;
      } else if (c.kind === 'in' || c.kind === 'out') {
        const side = c.kind === 'in' ? group.inputs : group.outputs;
        style = ribbonStyle(side[c.ribbon].sat, c.kind === 'in' ? group.inSat : group.outSat, side.length);
        // A ribbon in two legs (a cell far away) turns white along the leg to the bridge; the leg down on the cell keeps its colour.
        if (c.kind === 'in') [color, casing, to] = [SPENT, BLACK, c.part === 'land' ? null : outColor];
        else {
          [color, to] = c.part === 'land' ? [MADE, null] : [outColor, MADE];
          // An output ribbon whose coins were all spent by the block shown is hollow.
          hollow = side[c.ribbon].rows.every((j) => t.answer.outputs[j].spent && t.answer.outputs[j].spent.height <= block);
        }
        if (hollow && byCell(c)) hollowCount++;
        // One that comes round into the bridge has more legs to it: its colour turns along them as along one.
        if (c.of && c.part !== 'land') {
          const from = landed.has(c.kind + c.ribbon) ? 1 / 3 : 0;
          const [a, b] = (c.kind === 'in' ? c.of : [c.of[1], c.of[0]]).map((v) => (v - from) / (1 - from)); // its ends, from the cell (0) to the bridge (1)
          const white = (v) => { const t = Math.min(1, Math.max(0, 2 * v - 1)); return t * t * (3 - 2 * t); };
          const tint = (v) => color.map((x, i) => x + (to[i] - x) * (c.kind === 'in' ? white(v) : 1 - white(v)));
          const half = Math.min(1, Math.max(0, (0.5 - a) / (b - a)));
          [color, to, blend] = [tint(a), tint(b), c.kind === 'in' ? [Math.min(half, 0.99), 1] : [0, Math.max(half, 0.01)]];
        }
        if (!dim) id = c.kind === 'in' ? c.ribbon : nIn + c.ribbon;
        // The ribbon of the selected coin is amber from end to end.
        if (m && m.kind === c.kind && markedRibbon === c.ribbon) [style, color, to] = [{ px: style.px + 2.5, alpha: 1 }, MARK, null];
        if (c.kind === 'in') wideIn = Math.max(wideIn, style.px);
        else wideOut = Math.max(wideOut, style.px);
      } else if (c.kind === 'rest') {
        style = { px: ribbonStyle(group.rest.sat, group.inSat, 1).px, alpha: 0.9 };
        [color, casing] = [REST, BLACK];
        if (!dim) id = nIn + group.outputs.length;
      } else {
        // The bridge: as wide as the widest input where they meet and the widest output where they part.
        style = { px: [wideIn || 5, Math.max(5, wideIn, wideOut), wideOut || 5], alpha: 0.95 };
      }
      const alpha = dim ? style.alpha * 0.3 : style.alpha;
      const k = dim ? 0.7 : 1;
      const px = Array.isArray(style.px) ? style.px.map((w) => w * k) : style.px * k;
      out.push({ p: c.p, px, color: [...color, alpha], to, blend, casing: [...casing, alpha * 0.75], id, dash: c.kind === 'rest', fade: c.kind === 'rest',
        hollow, path: dim ? null : legPath(c), near });
      // A ribbon holding an exchange's coin takes its colour next to that coin.
      if (found && (c.kind === 'in' || c.kind === 'out') && byCell(c)) {
        const side = c.kind === 'in' ? group.inputs : group.outputs;
        const e = side[c.ribbon].rows.map((r) => found[c.kind === 'in' ? 'inputs' : 'outputs'][r]).find((x) => x >= 0);
        const entity = e >= 0 ? owners.entities()[e] : null;
        if (entity) stretches.push({ p: c.kind === 'in' ? stretch(c.p, 0, OWNER_STRETCH) : stretch(c.p, 1 - OWNER_STRETCH, 1),
          px: style.px + 2.5, color: [...linear(entity.color), 1], casing: [...BLACK, 0.9], id, path: null, near });
      }
    }
    out.push(...stretches);
    return { group, curves, nIn, top, hop, size, hollow: hollowCount, ghosts };
  }

  function rebuild() {
    dirty = false;
    const block = getBlock();
    built = { block, at: performance.now(), signature: signature(), dust: dustMax() };
    const list = [];
    drawn = cur ? curvesOf(cur, false, list) : null;
    drawnList = list;
    ribbons.set(list);
    syncTrail();
    const stub = drawn && drawn.group.rest.count ? drawn.curves.find((c) => c.kind === 'rest') : null;
    stubAt = stub ? stub.p : null;
    if (stub) stubTag.textContent = fmtInt(drawn.group.rest.count) + (drawn.group.rest.count === 1 ? ' input' : ' inputs') + ' \u00b7 age unknown';
    placeStubTag();
    applyHover();
    onRender();
  }

  /**
   * Hands the trail to the renderer in batches. A batch whose members changed is built now; one
   * built for another block or terrain is stale, and at most one stale batch is refreshed a call
   * (update() calls again every frame while any is left), so a long trail never stalls a hop.
   */
  function syncTrail() {
    const block = getBlock();
    const state = block + '|' + signature() + '|' + lightGround() + '|' + dustMax() + '|' + txShape();
    const byBatch = new Map();
    for (const t of trail) {
      const id = Math.floor(t.seq / TRAIL_BATCH);
      if (!byBatch.has(id)) byBatch.set(id, []);
      byBatch.get(id).push(t);
    }
    const newest = trail.length ? Math.floor(trail[trail.length - 1].seq / TRAIL_BATCH) : -1;
    let refreshed = false;
    trailStale = false;
    const list = [];
    for (const [id, items] of byBatch) {
      const near = id >= newest - 1;
      const shape = items[0].seq + ':' + items.length + ':' + near;
      let rec = trailBuilt.get(id);
      if (!rec || rec.shape !== shape) trailBuilt.set(id, rec = { shape, state });
      else if (rec.state !== state) {
        if (refreshed) trailStale = true;
        else [rec.state, refreshed] = [state, true];
      }
      list.push({ key: id + ':' + rec.shape + ':' + rec.state, detail: near ? 1 : 0.5, curves: () => {
        const out = [];
        rec.ghosts = 0;
        for (const t of items) if (t.answer.height <= block) rec.ghosts += curvesOf(t, true, out, near ? TRAIL_RIBBONS : TRAIL_RIBBONS_FAR)?.ghosts || 0;
        return out;
      } });
    }
    for (const id of trailBuilt.keys()) if (!byBatch.has(id)) trailBuilt.delete(id);
    trailList = list;
    ribbons.trail(list);
    if (trailStale) onRender();
  }

  /** Keeps the label at the open end of the line of inputs of unknown age. */
  function placeStubTag() {
    if (stubAt) v3.set(stubAt[0], stubAt[1], stubAt[2]).project(camera);
    const on = !!stubAt && v3.z > -1 && v3.z < 1 && Math.abs(v3.x) <= 1 && Math.abs(v3.y) <= 1;
    stubTag.hidden = !on;
    if (!on) return;
    const r = canvas.getBoundingClientRect();
    stubTag.style.transform = 'translate(' + (r.left + ((v3.x + 1) / 2) * r.width).toFixed(1) + 'px,' + (r.top + ((1 - v3.y) / 2) * r.height).toFixed(1) + 'px)';
  }

  // ---- camera ------------------------------------------------------------------------------
  /** Flies to a pose that holds the whole transaction, every ribbon and the bridge, beside the card. */
  async function frame() {
    const from = cur;
    const first = await aim();
    // A hop is framed from so close that the terrain there was coarser before the flight, and the
    // hop stood on that: once the terrain there has settled, frame the hop as it stands now.
    if (!first || !first.hop || !first.far) return;
    let last = null;
    for (let i = 0; i < 20 && last !== (last = signature()); i++) await sleep(150);
    if (cur !== from) return;
    rebuild();
    await aim();
  }

  /** One flight of frame(). Resolves to {hop, far: the camera came from far away}, or null when nothing is drawn. */
  async function aim() {
    if (!drawn) return null;
    const c = canvas.getBoundingClientRect();
    const k = container.hidden ? null : container.getBoundingClientRect();
    // The part of the canvas the card leaves free: left of a side card, above a bottom sheet.
    let [left, top, right, bottom] = [c.left, c.top, c.right, c.bottom];
    if (k && k.width && k.left > c.left + 0.4 * c.width) right = Math.min(right, k.left);
    else if (k && k.height && k.top > c.top + 0.3 * c.height) bottom = Math.min(bottom, k.top);
    const w = Math.max(1, right - left), h = Math.max(1, bottom - top);
    const tanV = Math.tan((camera.fov * Math.PI) / 360);
    const tanH = tanV * (c.width / Math.max(1, c.height));
    const fovDeg = (2 * Math.atan(tanV * (h / Math.max(1, c.height))) * 180) / Math.PI;
    // A transaction that stays in one place (a hop) is framed from as near as its whole size allows, a small one
    // from steeper above so the columns round it do not hide it; an arch with the land around it.
    const hop = drawn.hop, size = drawn.size;
    const VIEW = hop && size < HOP_SMALL ? HOP_VIEW : ARCH_VIEW;
    const { target, distance } = frameTx(framedPoints(drawn.group, drawn.curves), { fovDeg, aspect: w / h, yawDeg: VIEW.yaw, pitchDeg: VIEW.pitch, margin: FRAME_FILL,
      minDistance: hop ? Math.min(MIN_DISTANCE, Math.max(HOP_NEAR, HOP_DISTANCE * size)) : MIN_DISTANCE,
      minEye: !hop ? drawn.top + EYE_CLEARANCE : size < HOP_SMALL ? -Infinity : drawn.top + Math.min(EYE_CLEARANCE, size) });
    const pose = poseLookingAt(target, { distance, yaw: VIEW.yaw, pitch: VIEW.pitch });
    // Shift the camera parallel to the screen so the target shows at the free part's centre.
    const ox = ((left + right) / 2 - (c.left + c.right) / 2) / (c.width / 2);
    const oy = ((c.top + c.bottom) / 2 - (top + bottom) / 2) / (c.height / 2);
    const yaw = (VIEW.yaw * Math.PI) / 180, pitch = (VIEW.pitch * Math.PI) / 180;
    const rightV = [Math.cos(yaw), 0, -Math.sin(yaw)];
    const upV = [Math.sin(yaw) * Math.sin(pitch), Math.cos(pitch), Math.cos(yaw) * Math.sin(pitch)];
    const s = -ox * distance * tanH, u = -oy * distance * tanV;
    pose.position.x += rightV[0] * s + upV[0] * u;
    pose.position.y += rightV[1] * s + upV[1] * u;
    pose.position.z += rightV[2] * s + upV[2] * u;
    const far = Math.hypot(camera.position.x - pose.position.x, camera.position.y - pose.position.y, camera.position.z - pose.position.z) > 4 * distance;
    await flyTo(fast ? { ...pose, duration: 0 } : pose);
    return { hop, far };
  }

  // ---- card --------------------------------------------------------------------------------
  function head(title, sub) {
    return '<div class="in-head"><div><span class="eyebrow">Transaction</span><h2>' + title + '</h2><p class="in-sub">' + sub + '</p></div>' +
      '<div class="tx-head-actions">' + (cur ? '<button class="icon-btn" type="button" data-tx-share aria-label="Share this transaction" title="Share this transaction">' + SHARE_ICON + '</button>' : '') +
      '<button class="icon-btn" type="button" data-tx-close aria-label="Close transaction">\u00d7</button></div></div>';
  }

  function rowsTable(kind, list, label, cells) {
    const n = list.length;
    const body = (part) => part.map(cells).join('');
    const table = (part) => '<table class="in-table tx-table"><colgroup><col class="tx-col-amount"><col><col class="tx-col-hop"></colgroup><thead><tr><th scope="col">Amount</th><th scope="col">' + label + '</th><th scope="col" aria-label="Transaction"></th></tr></thead><tbody>' + body(part) + '</tbody></table>';
    return table(list.slice(0, PREVIEW_ROWS)) +
      (n > PREVIEW_ROWS ? '<details class="in-disclosure tx-all" data-all="' + kind + '"><summary>All ' + fmtInt(n) + ' ' + kind + '</summary>' + table(list.slice(PREVIEW_ROWS)) + '</details>' : '');
  }

  /** The owners of the open transaction's coins, looked up once per transaction. */
  async function findOwners() {
    const t = cur && cur.answer;
    if (!t || !owners || !owners.available()) return;
    // The owner files tell an output by when it was spent: the whole answer first.
    if (t.partial) return void ((await fill(t.txid, 0)) && findOwners());
    const key = ownerKey(t.txid);
    if (ownerOf.has(key) || ownerBusy === key) return;
    const words = OWNER_WORDS[ownerKind()];
    ownerBusy = key;
    ownerError = null;
    renderCard();
    const ins = t.inputs.map((p) => (Number.isInteger(p.height) && p.satoshi > 0 ? { created: p.height, spent: t.height, sats: p.satoshi } : null));
    const outs = t.outputs.map((o) => (o.satoshi > 0 ? { created: t.height, spent: o.spent ? o.spent.height : null, sats: o.satoshi } : null));
    const points = [...ins, ...outs].filter(Boolean);
    try {
      const got = await owners.lookup(points);
      if (!Array.isArray(got)) throw new Error('no answer');
      let k = 0;
      const take = (p) => (p ? got[k++] : -1);
      ownerOf.set(key, { inputs: ins.map(take), outputs: outs.map(take) });
    } catch (err) {
      ownerError = words.failed + ': ' + (err && err.message ? err.message : err);
    }
    if (ownerBusy === key) ownerBusy = null;
    if (cur && cur.answer.txid === t.txid) {
      rebuild();
      renderCard();
    }
  }

  function ownersHtml(t) {
    if (!owners || !owners.available()) return '';
    const words = OWNER_WORDS[ownerKind()];
    const key = ownerKey(t.txid);
    const found = ownerOf.get(key);
    const scope = words.known + ' through block ' + fmtInt(owners.tip());
    if (!found) {
      if (ownerBusy === key) return '<p class="in-more" role="status">' + words.busy + '\u2026</p>';
      return (ownerError ? '<p class="in-warn" role="status">' + escapeHtml(ownerError) + '</p>' : '') +
        '<div class="tx-actions"><button type="button" class="tx-hop" data-tx-owners>' + words.find + '</button></div>' +
        '<p class="in-more">Matches its coins against ' + scope + '. Loads the ' + words.data + ' data (' + fmtInt(Math.round(owners.bytes() / 1048576)) + ' MB) once.</p>';
    }
    const tally = new Map();
    for (const [kind, list] of [['in', found.inputs], ['out', found.outputs]]) {
      for (const e of list) if (e >= 0) {
        const n = tally.get(e) || { in: 0, out: 0 };
        n[kind]++;
        tally.set(e, n);
      }
    }
    if (!tally.size) return '<p class="in-more">' + words.none + ' ' + scope + '.</p>';
    const entities = owners.entities();
    return '<dl class="in-owners tx-owners">' + [...tally].map(([e, n]) => {
      const what = [n.in ? fmtInt(n.in) + (n.in === 1 ? ' input' : ' inputs') : '', n.out ? fmtInt(n.out) + (n.out === 1 ? ' output' : ' outputs') : ''].filter(Boolean).join(', ');
      return '<div><dt><i class="in-swatch" style="background:' + escapeHtml(entities[e].color) + '"></i>' + escapeHtml(entities[e].name) + '</dt><dd>' + what +
        ' <button type="button" class="tx-hop" data-tx-light="' + escapeHtml(entities[e].id) + '">Light</button></dd></div>';
    }).join('') + '</dl><p class="in-more">From ' + scope + '; ' + words.light + '.</p>';
  }

  /** What a row says under its amount: that it is the selected coin, and its owner. */
  const ownerTag = (kind, i) => {
    const m = cur && markedRow(cur);
    const mark = m && m.kind === kind && m.row === i ? '<small class="tx-mark-tag">Selected coin</small>' : '';
    const e = cur && ownerOf.get(ownerKey(cur.answer.txid))?.[kind === 'in' ? 'inputs' : 'outputs'][i];
    if (!(e >= 0)) return mark;
    const entity = owners.entities()[e];
    return mark + '<small class="tx-owner"><i class="in-swatch" style="background:' + escapeHtml(entity.color) + '"></i>' + escapeHtml(entity.name) + '</small>';
  };

  function cardHtml() {
    if (choices) {
      // One row per transaction, those that made the most outputs of the amount first.
      const count = new Map();
      for (const m of choices.matches) count.set(m.txid, (count.get(m.txid) || 0) + 1);
      const list = [...count].sort((a, b) => b[1] - a[1]);
      return head('Pick a transaction', fmtInt(list.length) + ' transactions in block ' + fmtInt(choices.created) + ' made an output of ' + escapeHtml(fmtBtc(choices.sat))) +
        '<section class="in-sec"><p class="in-muted">The history keeps a coin\u2019s block and amount, not its transaction, so any of these could have made the coin you selected. Each one opens whole, with every input and output. One that made several outputs of this amount has the shape of a coinjoin.</p>' +
        '<div class="tx-choices">' + list.map(([txid, n]) =>
          '<button type="button" class="tx-hop" data-tx-pick="' + txid + '">' + txid.slice(0, 16) + '\u2026 \u00b7 ' + fmtInt(n) + (n === 1 ? ' output' : ' outputs') + ' of this amount</button>').join('') + '</div></section>';
    }
    if (!cur) {
      const txid = loading || failure?.txid || '';
      let html = head(loading ? 'Looking up\u2026' : 'Not drawn', '<span class="tx-id">' + txid + '</span>');
      if (failure?.online) {
        html += '<section class="in-sec"><p class="in-muted">Transactions are drawn in the online landscape, which looks them up.</p>' +
          '<div class="in-links"><a href="' + ONLINE + '#tx=' + txid + '" target="_blank" rel="noopener">Open it at bitcoinlandscape.com \u2197</a></div></section>';
      } else if (failure) html += '<section class="in-sec"><p class="in-warn" role="status">' + escapeHtml(failure.message) + '</p></section>';
      return html;
    }
    const t = cur.answer;
    const date = Number.isFinite(blocktimes?.[t.height]) ? isoUtc(blocktimes[t.height]) : '';
    const sum = (list) => list.reduce((s, p) => s + p.satoshi, 0);
    const inSat = sum(t.inputs), outSat = sum(t.outputs);
    const g = drawn?.group;
    const restRows = new Set(g ? g.rest.rows : []);
    const m = markedRow(cur);
    let html = head('Block ' + fmtInt(t.height), '<span class="tx-id">' + t.txid + '</span>' + (date ? '<br>' + escapeHtml(date) : ''));
    if (getBlock() < t.height) {
      html += '<p class="in-warn" role="status">This transaction is in block ' + fmtInt(t.height) + ', after the block shown. <button type="button" class="tx-hop" data-tx-go>Go to block ' + fmtInt(t.height) + '</button></p>';
    }
    html += '<section class="in-sec"><dl class="in-grid">' +
      '<div><dt>Inputs</dt><dd>' + (t.coinbase ? 'Newly mined' : fmtInt(t.inputs.length) + ' \u00b7 ' + escapeHtml(fmtBtc(inSat))) + '</dd></div>' +
      '<div><dt>Outputs</dt><dd>' + fmtInt(t.outputs.length) + ' \u00b7 ' + escapeHtml(fmtBtc(outSat)) + '</dd></div>' +
      (t.coinbase ? '' : '<div><dt>Fee</dt><dd>' + escapeHtml(fmtBtc(inSat - outSat)) + '</dd></div>') +
      '<div><dt>Spent since</dt><dd>' + (t.partial === 'failed' ? 'not looked up <button type="button" class="tx-hop" data-tx-fill>Try again</button>' : t.partial ? 'looking up\u2026' : fmtInt(t.outputs.filter((o) => o.spent).length) + ' of ' + fmtInt(t.outputs.length) + ' outputs') + '</dd></div></dl>';
    // Two rows of buttons that keep their places: a slot that does not apply is disabled, and the
    // direction being followed turns into Stop. What is going on is said under them.
    const act = (attr, inner, title, off = false) => '<button type="button" class="tx-act' + (attr === 'data-tx-stop' ? ' tx-stop' : '') + '" ' + attr + ' title="' + title + '"' + (off ? ' disabled' : '') + '>' + inner + '</button>';
    const dir = (d, inner, title, off) => (following && following.dir === d
      ? act('data-tx-stop', ICON.stop + '<span>Stop</span>', 'Stop following the coin')
      : act('data-tx-follow="' + d + '"', inner, title, off || !!following));
    html += '<div class="tx-acts">' +
      act('data-tx-pulse', ICON.replay + '<span>Replay</span>', 'Run the flow from the coins spent to the coins made again', !!following) +
      act('data-tx-frame', ICON.fly + '<span>Fly to it</span>', 'Move the camera to this transaction. With Follow on, the camera goes to each transaction you open.') +
      act('data-tx-go', ICON.rewind + '<span>To block ' + fmtInt(t.height) + '</span>', 'Show the landscape as it was at the block of this transaction', getBlock() === t.height) +
      '</div><div class="tx-acts">' +
      act('data-tx-step="back"', ICON.back + '<span>Step back</span>', 'One hop back, at once: the transaction that made the largest input', !!t.coinbase) +
      act('data-tx-step="forward"', '<span>Step forward</span>' + ICON.forward, 'One hop on, at once: the transaction that spent the largest output') +
      '</div><div class="tx-acts">' +
      dir('back', ICON.runBack + '<span>Follow back</span>', 'Keep hopping back along the largest input until newly mined coins', !!t.coinbase) +
      dir('forward', '<span>Follow forward</span>' + ICON.runForward, 'Keep hopping on along the largest output until it is unspent', false) +
      '</div><div class="tx-status-row"><p class="in-more tx-status" role="status">' + (following ? 'Following the largest coin ' + (following.dir === 'back' ? 'back' : 'forward') + '\u2026' : loading ? 'Looking up the next transaction\u2026' : '') + '</p>' +
      '<button type="button" class="tx-act tx-toggle" data-tx-fast aria-pressed="' + fast + '" title="Animation off: no pulse and no camera flight, and Follow hops as fast as the lookups answer">' + ICON.fast + '<span>Animation ' + (fast ? 'off' : 'on') + '</span></button></div>';
    const spentBy = t.outputs.filter((o) => o.spent && o.spent.height <= getBlock()).length;
    const undated = t.inputs.filter((p) => p.satoshi > 0 && p.height == null);
    // The key to the ribbons: only what this transaction shows at the block shown.
    const key = (k, words) => '<span><i class="tx-key tx-key-' + k + '"></i>' + words + '</span>';
    html += '<p class="tx-legend">' + (t.coinbase ? '' : key('in', 'coins spent')) + key('out', 'coins made') + (m ? key('mark', 'your selected coin') : '') +
      (spentBy ? key('hollow', 'already spent') : '') + (undated.length ? key('rest', 'age unknown') : '') + '</p>';
    if (spentBy) html += '<p class="in-more">' + fmtInt(spentBy) + (spentBy === 1 ? ' output was' : ' outputs were') + ' spent by block ' + fmtInt(getBlock()) + '; their ribbons are hollow.</p>';
    // The landscape has rows only for amounts of at least 1 sat.
    const zero = [...t.inputs, ...t.outputs].filter((p) => !(p.satoshi > 0)).length;
    if (g && g.dust) html += '<p class="in-more">' + fmtInt(g.dust) + (g.dust === 1 ? ' coin' : ' coins') + ' of ' + escapeHtml(fmtBtc(Number(dustMax()))) + ' or less ' + (g.dust === 1 ? 'has' : 'have') + ' no ribbon (Settings, Transactions, Hide dust); ' + (g.dust === 1 ? 'it is' : 'they are') + ' listed below.</p>';
    if (zero) html += '<p class="in-more">' + fmtInt(zero) + (zero === 1 ? ' coin is' : ' coins are') + ' worth 0 sat; the landscape has no row for them, so they have no ribbon.</p>';
    if (undated.length) html += '<p class="in-more">' + fmtInt(undated.length) + ' ' + (undated.length === 1 ? 'input' : 'inputs') + ' (' + escapeHtml(fmtBtc(sum(undated))) + ') come in on the labelled grey dashed line: other coins of the same amounts but different ages were spent in this block, and the lookup did not reach their transactions, so their age is unknown and they have no place on the ground.</p>';
    if (t.inputs.some((p) => p.shared)) html += '<p class="in-more">* Inputs of one amount whose blocks are known together: each ribbon is in the right place, but which input came from which of those blocks is not.</p>';
    if (g && [...g.inputs, ...g.outputs].some((r) => r.level > 0)) html += '<p class="in-more">The smallest coins share coarser ribbons so the largest stay apart; every coin is listed below.</p>';
    if (m) {
      const k = g ? (m.kind === 'in' ? g.inRibbon : g.outRibbon)[m.row] : -1;
      const others = k >= 0 ? (m.kind === 'in' ? g.inputs : g.outputs)[k].rows.length - 1 : 0;
      if (others) html += '<p class="in-more">Your selected coin shares its ribbon with ' + fmtInt(others) + (others === 1 ? ' other coin' : ' other coins') + ' of its cell.</p>';
    }
    html += ownersHtml(t) + '</section>';
    const order = (list, kind) => list.map((p, i) => i).sort((a, b) => (m && m.kind === kind ? (b === m.row) - (a === m.row) : 0) || list[b].satoshi - list[a].satoshi);
    const rid = (kind, i) => {
      const k = g ? (kind === 'in' ? g.inRibbon : g.outRibbon)[i] : -1;
      if (k < 0 && kind === 'in' && restRows.has(i)) return drawn.nIn + g.outputs.length;
      return k >= 0 ? (kind === 'in' ? k : drawn.nIn + k) : -1;
    };
    const tr = (kind, i, cells) => '<tr' + (rid(kind, i) >= 0 ? ' data-r="' + rid(kind, i) + '"' : '') + (m && m.kind === kind && m.row === i ? ' class="tx-marked"' : '') + '>' + cells + '</tr>';
    if (!t.coinbase) {
      html += '<section class="in-sec"><h3>Inputs <span>Coins it spent \u00b7 largest first</span></h3>' + rowsTable('inputs', order(t.inputs, 'in'), 'Created', (i) => {
        const p = t.inputs[i];
        const created = p.height == null ? '<span class="in-cell-main">\u2014</span><small>age unknown</small>' : '<span class="in-cell-main">' + fmtInt(p.height) + (p.shared ? '*' : '') + '</span>';
        return tr('in', i, amountCell(p.satoshi, ownerTag('in', i)) + '<td>' + created + '</td><td><button type="button" class="tx-hop" data-tx-open="' + p.txid + '" data-tx-mark="' + p.txid + ':' + p.vout + '" aria-label="Open the transaction that created this input">\u2190 tx</button></td>');
      }) + '</section>';
    }
    html += '<section class="in-sec"><h3>Outputs <span>Coins it made \u00b7 largest first</span></h3>' + rowsTable('outputs', order(t.outputs, 'out'), 'Spent', (j) => {
      const o = t.outputs[j];
      const spent = t.partial ? '<span class="in-cell-main">\u2026</span>' : o.spent ? '<span class="in-cell-main">' + fmtInt(o.spent.height) + '</span>' : '<span class="in-cell-main tx-unspent">unspent</span>';
      const hop = o.spent ? '<button type="button" class="tx-hop" data-tx-open="' + o.spent.txid + '" data-tx-mark="' + t.txid + ':' + o.vout + '" aria-label="Open the transaction that spent this output">tx \u2192</button>' : '';
      return tr('out', j, amountCell(o.satoshi, ownerTag('out', j)) + '<td>' + spent + '</td><td>' + hop + '</td>');
    }) + '</section>';
    if (trail.length) html += '<p class="in-more">' + fmtInt(trail.length) + (trail.length === 1 ? ' earlier transaction stays' : ' earlier transactions stay') + ' as a dim trail.</p>';
    html += '<div class="in-links"><a href="' + EXPLORER_2D + '?tx=' + t.txid + '" target="_blank" rel="noopener">Open in the 2D explorer \u2197</a>' +
      '<a href="https://mempool.space/tx/' + t.txid + '" target="_blank" rel="noopener">mempool.space \u2197</a></div>';
    return html;
  }

  function renderCard() {
    // A list opened with "All n" stays open while the same transaction is shown again.
    const keep = card.dataset.txid === (cur?.answer.txid || '') ? new Set([...card.querySelectorAll('details[open]')].map((d) => d.dataset.all)) : new Set();
    cardKind = ownerKind();
    card.innerHTML = cardHtml();
    card.dataset.txid = cur?.answer.txid || '';
    for (const d of card.querySelectorAll('details[data-all]')) d.open = keep.has(d.dataset.all);
    applyHover();
  }

  function showCard() {
    if (inspectorOpen() || !(cur || loading || failure || choices)) return;
    if (card.parentNode !== container) container.replaceChildren(card);
    container.hidden = false;
    document.body.classList.add('inspector-open', 'inspector-front');
  }

  function hideCard() {
    if (card.parentNode !== container) return;
    container.replaceChildren();
    container.hidden = true;
    document.body.classList.remove('inspector-open', 'inspector-front');
  }

  function applyHover() {
    const id = rowHover >= 0 ? rowHover : pickHover;
    if (ribbons.highlighted !== id) {
      ribbons.highlight(id);
      onRender();
    }
    for (const el of card.querySelectorAll('tr.tx-hot')) el.classList.remove('tx-hot');
    if (id >= 0) for (const el of card.querySelectorAll('tr[data-r="' + id + '"]')) el.classList.add('tx-hot');
    placeTip();
  }

  /** The coins ribbon id carries: {kind, coins, top}, top being the one a click hops along. Null where there is no ribbon. */
  function ribbonCoins(id) {
    if (!drawn || !cur || id < 0) return null;
    const g = drawn.group, t = cur.answer, k = id - drawn.nIn;
    const kind = k < 0 || k === g.outputs.length ? 'in' : 'out';
    const rows = k < 0 ? g.inputs[id].rows : kind === 'in' ? g.rest.rows : g.outputs[k]?.rows;
    if (!rows || !rows.length) return null;
    const coins = rows.map((i) => (kind === 'in' ? t.inputs : t.outputs)[i]);
    // Forward, the hop takes a coin that was spent when the ribbon has one.
    const spent = kind === 'out' && !t.partial ? coins.filter((o) => o.spent) : [];
    // What gives the ribbon its colour: the selected coin, an owner, or only its side.
    const m = markedRow(cur);
    const found = ownerOf.get(ownerKey(t.txid));
    const e = found ? rows.map((r) => found[kind === 'in' ? 'inputs' : 'outputs'][r]).find((x) => x >= 0) : -1;
    return { kind, coins, top: (spent.length ? spent : coins).reduce((a, b) => (b.satoshi > a.satoshi ? b : a)),
      key: m && m.kind === kind && rows.includes(m.row) ? 'mark' : k === g.outputs.length ? 'rest' : kind, owner: e >= 0 ? owners.entities()[e] : null };
  }

  function placeTip() {
    const c = pointer ? ribbonCoins(pickHover) : null;
    tip.hidden = !c;
    canvas.classList.toggle('tx-over', !!c);
    if (!c) return;
    const { kind, coins, top, key, owner } = c;
    const t = cur.answer, n = coins.length;
    let when = '';
    if (kind === 'in') when = n > 1 ? '' : top.height == null ? 'Age unknown' : 'Created in block ' + fmtInt(top.height);
    else if (!t.partial) when = n > 1 ? fmtInt(coins.filter((o) => o.spent).length) + ' of ' + fmtInt(n) + ' spent since' : top.spent ? 'Spent in block ' + fmtInt(top.spent.height) : 'Unspent';
    tip.innerHTML = '<b><i class="tx-key tx-key-' + key + '"></i>' + (n > 1 ? fmtInt(n) + (kind === 'in' ? ' inputs' : ' outputs') : kind === 'in' ? 'Input' : 'Output') + ' \u00b7 ' + escapeHtml(fmtBtc(coins.reduce((s, p) => s + p.satoshi, 0))) + '</b>' +
      (key === 'mark' ? '<span class="tx-tip-mark">' + (n > 1 ? 'Holds your selected coin' : 'Your selected coin') + '</span>' : '') +
      (owner ? '<span><i class="in-swatch" style="background:' + escapeHtml(owner.color) + '"></i>' + escapeHtml(owner.name) + '</span>' : '') +
      (when ? '<span>' + when + '</span>' : '') +
      (kind === 'in' || t.partial || top.spent ? '<span class="tx-tip-act">Click: open the transaction that ' + (kind === 'in' ? 'made ' : 'spent ') + (n > 1 ? 'the largest, ' + escapeHtml(fmtBtc(top.satoshi)) : 'it') + '</span>' : '');
    // On the pointer's right unless the panel or the window's edge is in the way.
    const panel = container.hidden ? 0 : container.getBoundingClientRect().left;
    tip.classList.toggle('tx-tip-left', pointer.x + tip.offsetWidth + 22 > (panel > pointer.x ? panel : window.innerWidth));
    tip.style.transform = 'translate(' + pointer.x + 'px,' + pointer.y + 'px)';
  }

  /** Hop on along output o of the open transaction, to the one that spent it. what names o in a notice. */
  async function hopOut(o, what, run = null) {
    const from = cur;
    const t = from.answer;
    let spent = o.spent;
    // A partial answer does not have the spenders yet.
    if (t.partial) {
      // A local run on its own node names one output's spender at once; elsewhere the whole answer is waited for.
      const one = await lookup('/api/landscape/spender?txid=' + t.txid + '&vout=' + o.vout);
      if (cur !== from) return null;
      if (one.body && 'spent' in one.body) spent = one.body.spent;
      else {
        if (!(await fill(t.txid, 0))) notice('The transaction that spent this output could not be looked up. Try again in a moment.', 'warn', 'tx');
        if (cur !== from || cur.answer.partial) return null;
        spent = cur.answer.outputs.find((x) => x.vout === o.vout)?.spent;
      }
    }
    if (!spent) {
      notice(what + ', ' + fmtBtc(o.satoshi) + ', is unspent at the latest block of this landscape.', 'info', 'tx');
      return null;
    }
    return api.open(spent.txid, { mark: t.txid + ':' + o.vout, hop: true, follow: run });
  }

  card.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.matches('[data-tx-close]')) return api.close();
    if (b.matches('[data-tx-share]')) return onShare();
    if (b.matches('[data-tx-go]')) return void seek(cur.answer.height);
    if (b.matches('[data-tx-pulse]')) return startPulse();
    if (b.matches('[data-tx-frame]')) return void frame();
    if (b.matches('[data-tx-fill]')) {
      cur.answer = { ...cur.answer, partial: true };
      renderCard();
      return void fill(cur.answer.txid, 0);
    }
    if (b.matches('[data-tx-owners]')) return void findOwners();
    if (b.matches('[data-tx-light]')) return owners?.light(b.dataset.txLight);
    if (b.matches('[data-tx-follow]')) return void api.follow(b.dataset.txFollow);
    if (b.matches('[data-tx-step]')) return void api.step(b.dataset.txStep);
    if (b.matches('[data-tx-fast]')) return api.setFast(!fast);
    if (b.matches('[data-tx-stop]')) {
      following = null;
      if (cur && cur.answer.partial === true) fill(cur.answer.txid, 0);
      return renderCard();
    }
    if (b.matches('[data-tx-open], [data-tx-pick]')) {
      const txid = b.dataset.txOpen || b.dataset.txPick;
      api.open(txid, { mark: b.dataset.txMark, traced: b.dataset.txPick ? choices : null, hop: b.matches('[data-tx-open]') }).catch((err) => notice(err.message || String(err), 'warn', 'tx'));
    }
  });
  card.addEventListener('pointerover', (e) => {
    const row = e.target.closest('tr[data-r]');
    const id = row ? Number(row.dataset.r) : -1;
    if (id !== rowHover) {
      rowHover = id;
      applyHover();
    }
  });
  card.addEventListener('pointerleave', () => {
    rowHover = -1;
    applyHover();
  });
  canvas.addEventListener('pointermove', (e) => {
    pointer = { x: e.clientX, y: e.clientY };
    pointerMoved = true;
  });
  canvas.addEventListener('pointerleave', () => {
    pointer = null;
    pointerMoved = true;
  });

  function startPulse() {
    if (!drawn) return;
    pulseAt = performance.now();
    onRender();
  }

  /** The ribbon id nearest the pointer within PICK_PX, or -1. */
  function pickAt(x, y) {
    const picks = ribbons.picks;
    if (!picks.length || !drawn) return -1;
    const r = canvas.getBoundingClientRect();
    const screen = new Float32Array((picks.length / 4) * 3);
    for (let i = 0, j = 0; i < picks.length; i += 4, j += 3) {
      v3.set(picks[i + 1], picks[i + 2], picks[i + 3]).project(camera);
      screen[j] = r.left + ((v3.x + 1) / 2) * r.width;
      screen[j + 1] = r.top + ((1 - v3.y) / 2) * r.height;
      screen[j + 2] = v3.z;
    }
    let best = -1, bestD = PICK_PX;
    for (let i = 0, j = 0; i + 4 < picks.length; i += 4, j += 3) {
      if (picks[i] !== picks[i + 4] || Math.abs(screen[j + 2]) > 1 || Math.abs(screen[j + 5]) > 1) continue;
      const ax = screen[j], ay = screen[j + 1], bx = screen[j + 3], by = screen[j + 4];
      const dx = bx - ax, dy = by - ay;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
      const d = Math.hypot(x - ax - t * dx, y - ay - t * dy);
      if (d < bestD) {
        bestD = d;
        best = picks[i];
      }
    }
    return best;
  }

  const api = {
    get isOpen() {
      return !!cur;
    },
    /** A transaction, a lookup, a failed lookup or a pick list holds the card (Esc closes it). */
    get active() {
      return !!(cur || loading || failure || choices);
    },
    /** The open transaction's txid, or null. */
    get txid() {
      return cur ? cur.answer.txid : null;
    },
    /** For the share dialog: the open transaction in a few words. */
    get description() {
      return cur ? 'Transaction ' + cur.answer.txid.slice(0, 16) + '\u2026 \u00b7 block ' + fmtInt(cur.answer.height) : '';
    },
    /** Test hook and session cache: answers given here are never looked up. */
    seed(answer) {
      if (answer && TXID.test(answer.txid)) answers.set(answer.txid, answer);
    },
    /**
     * Checks: the open transaction's bridge and framed control points ([[x, y, z], ...]), or null. all: the control
     * points of every ribbon drawn, the trail's too (a curve stays inside its control points), for a camera that
     * must keep the whole of it in view rather than the ribbons carrying most of the value.
     */
    framed(all = false) {
      if (!drawn) return null;
      const bridge = drawn.curves.find((c) => c.kind === 'bridge').p;
      const every = () => [...drawnList, ...trailList.flatMap((b) => b.curves())].flatMap((c) => [0, 3, 6, 9].map((i) => [c.p[i], c.p[i + 1], c.p[i + 2]]));
      return { bridge: [bridge.slice(0, 3), bridge.slice(9)], top: drawn.top, points: all ? every() : framedPoints(drawn.group, drawn.curves) };
    },
    /** Checks: where ribbon id crosses the middle of its length on screen (CSS px), or null. */
    screenPoint(id) {
      const picks = ribbons.picks;
      for (let i = 0; i < picks.length; i += 4) {
        if (picks[i] !== id) continue;
        const k = i + 4 * 4; // the middle of its nine samples
        v3.set(picks[k + 1], picks[k + 2], picks[k + 3]).project(camera);
        const r = canvas.getBoundingClientRect();
        return { x: r.left + ((v3.x + 1) / 2) * r.width, y: r.top + ((1 - v3.y) / 2) * r.height };
      }
      return null;
    },
    get state() {
      return {
        txid: api.txid, height: cur ? cur.answer.height : null, loading, failure: failure && { ...failure }, choices: !!choices,
        trail: trail.map((t) => t.answer.txid), trailDrawn: { ...ribbons.trailStats, ghosts: [...trailBuilt.values()].reduce((s, r) => s + (r.ghosts || 0), 0) }, built: built && built.block,
        ribbons: drawn ? { in: drawn.group.inputs.length, out: drawn.group.outputs.length, rest: drawn.group.rest.count, hollow: drawn.hollow, ghosts: drawn.ghosts } : null,
        shape: drawn ? (drawn.hop ? 'hop' : 'arch') : null,
        vertices: ribbons.vertices, highlighted: ribbons.highlighted, cardShown: card.parentNode === container && !container.hidden,
        pulsing: pulseAt !== null, following: following ? following.dir : null, fast, partial: cur ? cur.answer.partial || false : null,
        ownersBusy: !!ownerBusy,
      };
    },
    /**
     * Open a transaction. mark: "txid:vout" of the coin to light. block: the block to show (its own
     * block by default). frame: fly the camera to it (when not given, only while Follow is on). hop: it was reached from the open one, which
     * then joins the trail; any other open starts a new trail. Any open but Follow a coin's own
     * (follow: its run) stops it. traced: {sat, spent} of the output Trace started from, which
     * then is the marked coin.
     */
    async open(txid, { mark = null, traced = null, block = null, own = false, frame: framing = null, hop = false, follow = null } = {}) {
      txid = String(txid || '').trim().toLowerCase();
      if (!TXID.test(txid)) throw new Error('A transaction id is 64 hexadecimal characters.');
      if (follow !== following) following = null;
      const my = ++seq;
      pause();
      choices = null;
      pulseAt = null;
      ribbons.pulse(null);
      let answer = answers.get(txid);
      // Trace marks its coin by when it was spent, which a partial answer does not say.
      if (traced && answer && answer.partial) answer = null;
      if (!answer) {
        loading = txid;
        if (!hop) {
          cur = null;
          failure = null;
          trail = [];
          rebuild();
        }
        renderCard();
        showCard();
        const res = await lookup('/api/landscape/tx?txid=' + txid + (traced ? '' : '&spends=0'));
        if (my !== seq) return null;
        loading = null;
        if (!res.body) {
          if (hop && cur) {
            renderCard();
            notice(res.offline ? 'Transactions are drawn in the online landscape.' : res.error, 'warn', 'tx');
            return null;
          }
          failure = { txid, message: res.error || '', online: !!res.offline };
          renderCard();
          showCard();
          onChange();
          return null;
        }
        answer = res.body;
        answers.set(txid, answer);
      }
      if (hop && cur && cur.answer.txid !== txid) trail.push({ ...cur, seq: trailSeq++ });
      else if (!hop) trail = [];
      const k = trail.findIndex((t) => t.answer.txid === txid);
      if (k >= 0) trail.splice(k, 1);
      const max = Math.max(0, Math.floor(Number(trailMax())) || 0);
      if (trail.length > max) trail.splice(0, trail.length - max);
      cur = { answer, mark: traced ? tracedMark(answer, traced.sat, traced.spent) : mark || null };
      failure = null;
      rowHover = pickHover = -1;
      // Opening a transaction never hides what came after it: the block shown stays unless the
      // transaction is later. own: go to its block anyway (a link that names no block).
      const target = Number.isInteger(block) ? block : own ? answer.height : Math.max(getBlock(), answer.height);
      rebuild();
      renderCard();
      showCard();
      card.scrollTop = 0;
      container.scrollTop = 0;
      onChange();
      if (answer.partial) fill(txid);
      if (getBlock() !== target) await seek(target);
      if (my !== seq) return null;
      rebuild();
      renderCard();
      // The camera goes to the transaction only while Follow is on, or when the caller says so.
      if (framing ?? cameraFollows()) await frame();
      if (my !== seq) return null;
      rebuild();
      if (!fast && (follow || !reducedMotion())) startPulse();
      // With the Owners view lit its data is loaded, so the coins' owners cost one lookup.
      if (owners && owners.lit()) findOwners();
      return answer;
    },
    /**
     * One hop of Follow a coin, at once: the transaction that made the largest input (back) or
     * spent the largest output (forward). It replaces whatever was still playing. run: the Follow
     * a coin it belongs to. Returns the answer, or null where the coin ends or the lookup fails.
     */
    async step(dir, run = null) {
      if (!cur) return null;
      if (dir !== 'back') {
        const outs = cur.answer.outputs;
        return outs.length ? hopOut(outs.reduce((a, b) => (b.satoshi > a.satoshi ? b : a)), 'The largest output', run) : null;
      }
      const next = nextCoin(cur.answer, 'back');
      if (next.stop) {
        notice('Followed back to newly mined coins in block ' + fmtInt(cur.answer.height) + '.', 'info', 'tx');
        return null;
      }
      return api.open(next.txid, { mark: next.mark, hop: true, follow: run });
    },
    /**
     * A click on the view at (x, y), CSS px. On a ribbon it hops along the ribbon's coin, the largest
     * when it carries several: back to the transaction that made an input, on to the one that
     * spent an output. Returns true when a ribbon took the click, so the cell behind stays closed.
     */
    clickAt(x, y) {
      const c = ribbonCoins(pickAt(x, y));
      if (!c) return false;
      const hop = c.kind === 'in' ? api.open(c.top.txid, { mark: c.top.txid + ':' + c.top.vout, hop: true }) : hopOut(c.top, 'This output');
      hop.catch((err) => notice(err.message || String(err), 'warn', 'tx'));
      return true;
    },
    /**
     * Follow a coin: hop back along the largest input or forward along the largest output, one
     * transaction after another, each pulse played through, until the coin was newly mined or is
     * unspent, a lookup fails, or the reader stops it (Stop, Esc, or opening anything else).
     */
    async follow(dir) {
      if (!cur) return;
      const run = { dir: dir === 'back' ? 'back' : 'forward' };
      following = run;
      renderCard();
      try {
        while (following === run && cur) {
          while (pulseAt !== null && following === run) await sleep(100);
          // Animation off: one short breath a hop, so each transaction is drawn before the next.
          await sleep(fast ? 60 : reducedMotion() ? 1800 : FOLLOW_PAUSE_MS);
          if (following !== run || !cur) break;
          if (!(await api.step(run.dir, run))) break;
        }
      } finally {
        if (following === run) {
          following = null;
          renderCard();
          if (cur && cur.answer.partial === true) fill(cur.answer.txid, 0);
        }
      }
    },
    /** Open the transaction that created the output of sat created in block created (the inspector's Trace). */
    async trace(created, sat, spent = null) {
      const my = ++seq;
      notice('Looking up the transaction that created this output\u2026', 'info', 'tx');
      const res = await lookup('/api/landscape/txid?height=' + created + '&satoshi=' + sat);
      if (my !== seq) return null;
      if (!res.body) {
        notice(res.offline ? 'Tracing a coin needs the online landscape at bitcoinlandscape.com.' : res.error, 'warn', 'tx');
        return null;
      }
      const matches = res.body.matches || [];
      if (!matches.length) {
        notice('No output of ' + fmtBtc(sat) + ' was created in block ' + fmtInt(created) + '.', 'warn', 'tx');
        return null;
      }
      // The answer takes the panel from the cell it was traced from.
      closeInspector();
      if (new Set(matches.map((m) => m.txid)).size === 1) return api.open(matches[0].txid, { traced: { sat, spent } });
      choices = { created, sat, spent, matches };
      renderCard();
      showCard();
      return null;
    },
    close() {
      seq++;
      following = null;
      pulseAt = null;
      ribbons.pulse(null);
      cur = null;
      trail = [];
      loading = null;
      failure = null;
      choices = null;
      rowHover = pickHover = -1;
      rebuild();
      hideCard();
      onChange();
    },
    /** The inspector closed: the transaction's card takes the panel back. */
    showCard() {
      if (cur || failure || choices) {
        renderCard();
        showCard();
      }
    },
    /** Settings changed (look, heights, ground colour): rebuild the ribbons soon. */
    refresh() {
      dirty = true;
    },
    /** Captures: rebuild the ribbons and the whole trail now for the block and terrain shown, without waiting for the next updates. */
    rebuildNow() {
      if (!cur && !trail.length) return;
      rebuild();
      while (trailStale) syncTrail();
    },
    /** Run the pulse again (the card's Replay). */
    replay() {
      startPulse();
    },
    /** Animation off (true) or on: off, no pulse runs, the camera jumps and Follow pauses 60 ms a hop. */
    setFast(on) {
      fast = !!on;
      if (fast) {
        pulseAt = null;
        ribbons.pulse(null);
      }
      renderCard();
    },
    /** Per frame, before drawing: ribbon widths, rebuilds, the pulse and the ribbon under the pointer. True while the pulse runs. */
    update(now = performance.now()) {
      if (!cur && !trail.length) return false;
      ribbons.update(camera, canvas.clientHeight);
      // Lighting the other dataset changes what the card and the ribbons name.
      if (cur && cardKind !== ownerKind()) {
        ownerError = null;
        dirty = true;
        renderCard();
        if (owners.lit()) findOwners();
      }
      placeStubTag();
      const stale = !built || dirty || getBlock() !== built.block || (now - built.at > 1000 && signature() !== built.signature);
      if (stale && now - (built ? built.at : 0) > REBUILD_MS) {
        // The card changes only when the view crosses the transaction's block.
        const wasBefore = !!(built && cur && built.block < cur.answer.height);
        const dustWas = built && built.dust;
        rebuild();
        if (cur && (wasBefore !== built.block < cur.answer.height || dustWas !== built.dust)) renderCard();
      } else if (trailStale) syncTrail();
      if (pointerMoved) {
        pointerMoved = false;
        const id = pointer ? pickAt(pointer.x, pointer.y) : -1;
        if (id !== pickHover) {
          pickHover = id;
          applyHover();
        } else placeTip();
      }
      if (pulseAt === null) return false;
      const k = (now - pulseAt) / PULSE_MS;
      if (k < 1) {
        ribbons.pulse(-0.1 + 1.2 * k);
        return true;
      }
      pulseAt = null;
      ribbons.pulse(null);
      onRender();
      return false;
    },
  };
  return api;
}
