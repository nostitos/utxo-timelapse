// Transaction view layout (ui/tx.js, docs/landscape-transactions-plan.md). Pure module: no DOM,
// no three.js.
//
// A transaction is one arch from the coins it spent to the coins it made, its top a short white
// bridge: inputs rise from their cells into the bridge's start and outputs leave its end for
// theirs, each in the bridge's own direction where they meet (txCurves). A transaction does not record which input paid which output, so this draws
// n + m ribbons, never n x m. Coins in one L0 cell share a ribbon; past MAX_RIBBONS on a side,
// the largest half keep their own cell and the rest merge by the coarser cells of the grid's own
// levels until the count fits. Inputs whose creation block the lookup left unknown are counted in
// rest and drawn as one labelled dashed line that fades in from the past.
import { BLOCKS_PER_COLUMN, BLOCKS_PER_WORLD_UNIT, ROWS_PER_WORLD_UNIT, LEVELS, MAX_ROW_SHIFT } from '../data/grid.js';
import { rowOfAmount } from '../data/axis.js';

export const MAX_RIBBONS = 1000; // a side, unless the tx.ribbons setting says otherwise: the largest coinjoins have about 550 coins a side

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const cellX = (col) => ((col + 0.5) * BLOCKS_PER_COLUMN) / BLOCKS_PER_WORLD_UNIT;
const cellZ = (row) => (row + 0.5) / ROWS_PER_WORLD_UNIT;

/** Ribbons of one side: points {col, row, sat, index} merged by cell, at most cap. */
function bundle(points, cap) {
  const byCell = (list, level) => {
    const shift = Math.min(level, MAX_ROW_SHIFT);
    const m = new Map();
    for (const p of list) {
      const key = (p.col >> level) * 4096 + (p.row >> shift);
      let b = m.get(key);
      if (!b) m.set(key, (b = { level, col: p.col >> level, row: p.row >> shift, sat: 0, x: 0, z: 0, rows: [] }));
      // Value-weighted position: a merged ribbon lands where its coins' value is.
      b.sat += p.sat;
      b.x += cellX(p.col) * p.sat;
      b.z += cellZ(p.row) * p.sat;
      b.rows.push(p.index);
    }
    return [...m.values()].map((b) => ({ ...b, x: b.x / b.sat, z: b.z / b.sat }));
  };
  const cells = byCell(points, 0).sort((a, b) => b.sat - a.sat);
  if (cells.length <= cap) return cells;
  const keep = cells.slice(0, cap >> 1);
  const byIndex = new Map(points.map((p) => [p.index, p]));
  const rest = cells.slice(cap >> 1).flatMap((c) => c.rows.map((index) => byIndex.get(index)));
  for (let level = 1; level < LEVELS; level++) {
    const merged = byCell(rest, level);
    if (keep.length + merged.length <= cap) return keep.concat(merged.sort((a, b) => b.sat - a.sat));
  }
  // Even the coarsest level has too many: the smallest of those become one ribbon.
  const coarse = byCell(rest, LEVELS - 1).sort((a, b) => b.sat - a.sat);
  const tail = coarse.slice(cap - keep.length - 1);
  const sat = tail.reduce((s, b) => s + b.sat, 0);
  const last = { level: LEVELS, col: -1, row: -1, sat, rows: tail.flatMap((b) => b.rows),
    x: tail.reduce((s, b) => s + b.x * b.sat, 0) / sat, z: tail.reduce((s, b) => s + b.z * b.sat, 0) / sat };
  return keep.concat(coarse.slice(0, cap - keep.length - 1), [last]);
}

/**
 * Ribbons of a /api/landscape/tx answer seen at block, or null when the transaction is after
 * it. minAmt: the row table (rows.bin). Returns {height, hub: {x, z}, inputs, outputs, rest,
 * inSat, outSat, inRibbon, outRibbon}: a ribbon is {x, z, col, row, level, sat, rows} (rows index
 * answer.inputs or answer.outputs); rest {count, sat, rows} holds the inputs without a creation
 * block; inRibbon[i] and outRibbon[j] name the ribbon of each input and output (-1: none, as for
 * zero-value outputs). dust: coins of at most this many sat get no ribbon either (spam and dust),
 * unless the transaction has no larger coin; the result's dust is how many that left out.
 */
export function groupTx(answer, minAmt, block, { cap = MAX_RIBBONS, dust = 0 } = {}) {
  if (!answer || !Number.isInteger(answer.height) || !(block >= answer.height)) return null;
  const floor = [...answer.inputs, ...answer.outputs].some((p) => p.satoshi > dust) ? Math.max(0, dust) : 0;
  let trimmed = 0;
  const drawn = (p) => {
    if (p.satoshi > floor) return true;
    if (p.satoshi > 0) trimmed++;
    return false;
  };
  const at = (height, sat, index) => ({ col: Math.floor(height / BLOCKS_PER_COLUMN), row: rowOfAmount(minAmt, sat), sat, index });
  const rest = { count: 0, sat: 0, rows: [] };
  const ins = [];
  answer.inputs.forEach((input, i) => {
    if (!drawn(input)) return;
    if (Number.isInteger(input.height) && input.height <= answer.height) ins.push(at(input.height, input.satoshi, i));
    else {
      rest.count++;
      rest.sat += input.satoshi;
      rest.rows.push(i);
    }
  });
  const outs = [];
  answer.outputs.forEach((output, j) => {
    if (drawn(output)) outs.push(at(answer.height, output.satoshi, j));
  });
  const inputs = bundle(ins, cap);
  const outputs = bundle(outs, cap);
  const index = (ribbons, n) => {
    const out = new Array(n).fill(-1);
    ribbons.forEach((r, k) => { for (const i of r.rows) out[i] = k; });
    return out;
  };
  const sum = (list) => list.reduce((s, p) => s + (p.satoshi || 0), 0);
  const outSat = sum(answer.outputs);
  return {
    height: answer.height,
    // The bridge stands on the transaction's block, at the row of the value it moved, where the
    // 2D explorer puts its point.
    hub: { x: answer.height / BLOCKS_PER_WORLD_UNIT, z: cellZ(rowOfAmount(minAmt, Math.max(1, outSat))) },
    inputs, outputs, rest, inSat: sum(answer.inputs), outSat, dust: trimmed,
    inRibbon: index(inputs, answer.inputs.length), outRibbon: index(outputs, answer.outputs.length),
  };
}

/** Width (CSS px) and opacity of a ribbon carrying sat of a side's total, among n ribbons. */
export function ribbonStyle(sat, total, n) {
  const share = Math.sqrt(total > 0 ? Math.min(1, sat / total) : 0);
  return { px: 1.6 + 9 * share, alpha: (0.4 + 0.6 * share) * clamp(14 / Math.sqrt(Math.max(1, n)), 0.45, 1) };
}

/**
 * The next step of Follow a coin (ui/tx.js) from a /api/landscape/tx answer. forward: the largest
 * output and the transaction that spent it; back: the largest input and the transaction that made
 * it (the first of equal amounts). Returns {txid, mark: "txid:vout" of the coin, sat}, or {stop:
 * 'mined' | 'unspent', sat} when the coin has no transaction that way.
 */
export function nextCoin(answer, dir) {
  const largest = (list) => list.reduce((a, b) => (b.satoshi > a.satoshi ? b : a), list[0]);
  if (dir === 'back') {
    if (answer.coinbase || !answer.inputs.length) return { stop: 'mined', sat: 0 };
    const i = largest(answer.inputs);
    return { txid: i.txid, mark: i.txid + ':' + i.vout, sat: i.satoshi };
  }
  const o = largest(answer.outputs);
  if (!o || !o.spent) return { stop: 'unspent', sat: o ? o.satoshi : 0 };
  return { txid: o.spent.txid, mark: answer.txid + ':' + o.vout, sat: o.satoshi };
}

/**
 * The output of a /api/landscape/tx answer that the inspector's Trace started from: one of sat
 * that was spent in block spent (null: unspent), or the first of that amount when none fits.
 * Returns "txid:vout", or null when the transaction made no output of sat.
 */
export function tracedMark(answer, sat, spent) {
  const same = answer.outputs.filter((o) => o.satoshi === sat);
  const fit = same.find((o) => (spent == null ? !o.spent : o.spent && o.spent.height === spent)) || same[0];
  return fit ? answer.txid + ':' + fit.vout : null;
}

const KNOT_RISE = 1;          // the bridge stands at least this far above its coins and the columns under it (world units)
const RIBBON_CLEARANCE = 0.8; // and a ribbon this far above the columns under its middle
const END_CLEARANCE = 0.3;    // a ribbon ends this far above the tallest column round its coin
const PIN_FROM = 0.15;        // when the coin's own cell is at least this much lower, a pin goes down to it
const BRIDGE_BACK = 2;        // a coin spent about when it was made goes this many times as far back to the bridge as it lies from the coins made in amount
const TURN = 0.15;            // a ribbon that comes round into the bridge from behind it turns on a circle at least this share of its coin's distance in radius,
const TURN_SIDE = 0.08;       // one from beside the bridge's end this share, so that it swings little past its coin,
const TURN_MAX = 24;          // which is at most this many world units,
const TURN_REST = Math.PI / 18; // and it leaves the circle 10 degrees short of facing its coin: the rest of the ribbon bends that far on its way
const TURN_FALL = 0.1;        // the turn loses at most this share of the ribbon's height
const CELL_W = BLOCKS_PER_COLUMN / BLOCKS_PER_WORLD_UNIT;
const CELL_D = 1 / ROWS_PER_WORLD_UNIT;
export const HOP_MAX = 1;     // style 'auto': coins within this of the place most of a transaction's value lies at (world units: 1,000 blocks, 10 amount rows) are at its hub
const HUB_SHARE = 0.5;        // a transaction has a hub when more than this share of its BTC, spent and made, lies there
const HOP_RISE = 0.6;         // a hop is this high for its length
const HOP_BRIDGE = 0.1;       // and half its bridge this long

// The highest terrain under a line, sampled about every half unit.
// shortcut: a tall column between two samples is missed, sample by cell if ribbons are seen cutting through columns.
function ridgeOver(g, ax, az, bx, bz) {
  const n = clamp(Math.ceil(2 * Math.hypot(bx - ax, bz - az)), 4, 48);
  let m = 0;
  for (let i = 0; i <= n; i++) m = Math.max(m, g(ax + ((bx - ax) * i) / n, az + ((bz - az) * i) / n));
  return m;
}

// f at share q of the list's sat (0.5: the median by value), which a small coin far away does not move.
function quantile(list, f, q) {
  const s = list.map((r) => [f(r), r.sat]).sort((a, b) => a[0] - b[0]);
  const stop = q * s.reduce((t, v) => t + v[1], 0);
  let acc = 0;
  for (const [v, w] of s) if ((acc += w) >= stop) return v;
  return s.length ? s[s.length - 1][0] : 0;
}

/**
 * The place a transaction's value stays at: {x, z} of the coin with the most BTC within HOP_MAX of
 * it, spent and made together, when that is more than HUB_SHARE of all of it and holds coins of
 * both sides; else null (its value travels: an arch).
 */
function hubOf(group) {
  const coins = [...group.inputs.map((r) => [r, 0]), ...group.outputs.map((r) => [r, 1])];
  const total = coins.reduce((s, [r]) => s + r.sat, 0);
  let best = null;
  // shortcut: only the 12 largest coins are tried as the centre, try more if a hub of many small coins round none of them is drawn as an arch.
  for (const [c] of coins.slice().sort((a, b) => b[0].sat - a[0].sat).slice(0, 12)) {
    const v = [0, 0];
    for (const [r, side] of coins) if (Math.hypot(r.x - c.x, r.z - c.z) <= HOP_MAX) v[side] += r.sat;
    if (v[0] > 0 && v[1] > 0 && (!best || v[0] + v[1] > best.v)) best = { x: c.x, z: c.z, v: v[0] + v[1] };
  }
  return best && best.v > HUB_SHARE * total ? best : null;
}

/**
 * The hop: txCurves for a transaction whose value stays where it was (hubOf), down to one coin
 * that moves one cell. The coins at the hub are joined by a small arch exactly as large as they lie
 * apart (S, returned as hop): its bridge stands HOP_RISE * S above them and no ribbon backs away
 * from where it is going. It stays at the coins instead of climbing over the columns round them;
 * render/tx-ribbons.js shows it through the columns in front. Coins of both sides in one cell stand
 * on its past half (spent) and its future half (made).
 *
 * Every other coin of the transaction has its own ribbon between the bridge and its cell, which
 * leaves the bridge toward that coin: one arc, as high as its length asks and over the columns on a
 * long way, that comes down on the coin over its last stretch (parts 'travel' and 'land'). Nothing
 * loops: value that stays is a hop, value that leaves or arrives is an arc. size is how far the
 * whole of it reaches, for the camera. The hop keeps its true size at any distance: from far away
 * it is the point the arcs meet at, and the camera has to come near to show it. Returns null when force is off and there is no hub; with
 * force every coin is at the hub.
 */
function hopCurves(group, ground, gone, force) {
  const g = (x, z) => Math.max(0, Number(ground(x, z)) || 0);
  const hub = force ? null : hubOf(group);
  if (!force && !hub) return null;
  const near = (r) => !hub || Math.hypot(r.x - hub.x, r.z - hub.z) <= HOP_MAX;
  const centre = (l) => (l.length ? { x: quantile(l, (r) => r.x, 0.5), z: quantile(l, (r) => r.z, 0.5) } : null);
  const cb0 = centre(group.outputs.filter(near)) || centre(group.inputs.filter(near));
  if (!cb0) return null;
  const ca0 = centre(group.inputs.filter(near)) || cb0;
  const split = Math.abs(cb0.x - ca0.x) < CELL_W / 2 && Math.abs(cb0.z - ca0.z) < CELL_D / 2 ? 0.3 * CELL_W : 0;
  const ca = { x: ca0.x - split, z: ca0.z }, cb = { x: cb0.x + split, z: cb0.z };
  const span = Math.hypot(cb.x - ca.x, cb.z - ca.z);
  const mid = [(ca.x + cb.x) / 2, (ca.z + cb.z) / 2];
  const from = (r) => Math.hypot(r.x - mid[0], r.z - mid[1]);
  const all = [...group.inputs, ...group.outputs];
  const S = Math.max(span, 2 * Math.max(0, ...all.filter(near).map(from)));
  const curves = [];
  const line = (a, b) => [...a, ...a.map((v, i) => v + (b[i] - v) / 3), ...a.map((v, i) => v + (2 * (b[i] - v)) / 3), ...b];
  // A ribbon ends on top of its coin's column, or of the placeholder of the column its coins made.
  const feet = (list, kind, dx) => list.map((r, k) => {
    const now = g(r.x, r.z);
    const was = gone ? Number(gone(kind, k)) || 0 : 0;
    if (was - now > 0.05) curves.push({ kind: 'ghost', ribbon: k, side: kind, p: line([r.x, now, r.z], [r.x, was, r.z]) });
    return { x: r.x + (near(r) ? dx : 0), y: Math.max(now, was), z: r.z, sat: r.sat, near: near(r) };
  });
  const fin = feet(group.inputs, 'in', -split), fout = feet(group.outputs, 'out', split);
  const level = (l) => (l.some((f) => f.near) ? quantile(l.filter((f) => f.near), (f) => f.y, 0.5) : 0);
  const base = Math.max(level(fin), level(fout));
  const T = span > 1e-9 ? [(cb.x - ca.x) / span, (cb.z - ca.z) / span] : [1, 0];
  const H = base + Math.min(HOP_RISE * S, 18);
  const end = (dir) => [mid[0] + dir * T[0] * HOP_BRIDGE * S, H, mid[1] + dir * T[1] * HOP_BRIDGE * S];
  const a = end(-1), b = end(1);
  const back = (p) => [9, 6, 3, 0].flatMap((i) => p.slice(i, i + 3));
  // A coin away from the hub, from the bridge's end e to its foot f.
  const away = (e, f, dh) => {
    const h = [(f.x - e[0]) / dh, (f.z - e[2]) / dh];
    // As high as a hop of its length when short and as an arch when long, and over the columns on a long way.
    const low = Math.max(e[1], f.y) + Math.min(0.5 * dh, 0.2 * dh + 1, 18);
    const top = low + clamp((dh - 1) / 3, 0, 1) * Math.max(0, ridgeOver(g, e[0], e[2], f.x, f.z) + RIBBON_CLEARANCE - low);
    const run = Math.min(top - f.y, 0.3 * dh);
    const s = [f.x - h[0] * run, f.y + 0.7 * (top - f.y), f.z - h[1] * run]; // the shoulder, where it starts down on the coin
    const L = dh - run;
    const yP = (top - (e[1] + s[1]) / 8) / 0.75; // the height of both middle control points that puts the arc's middle at top
    const d = [h[0] * 0.35 * L, s[1] - yP, h[1] * 0.35 * L];
    const v = d.map((x) => x / Math.hypot(...d));
    return [{ part: 'travel', p: [...e, e[0] + h[0] * 0.25 * L, yP, e[2] + h[1] * 0.25 * L, s[0] - d[0], yP, s[2] - d[2], ...s] },
      { part: 'land', p: [...s, ...s.map((x, i) => x + v[i] * 0.4 * run), f.x - h[0] * 0.35 * run, f.y + 0.6 * (s[1] - f.y), f.z - h[1] * 0.35 * run, f.x, f.y, f.z] }];
  };
  const side = (list, kind, e, dir) => list.forEach((f, k) => {
    const dh = Math.hypot(f.x - e[0], f.z - e[2]);
    const out = [e[0] + dir * T[0] * 0.5 * Math.max(dh, 0.3 * S), H, e[2] + dir * T[1] * 0.5 * Math.max(dh, 0.3 * S)];
    const legs = f.near ? [{ p: [...e, ...out, f.x, f.y + Math.max(0.8 * (H - f.y), 0.3 * (H - base)), f.z, f.x, f.y, f.z] }] : away(e, f, dh);
    // Built from the bridge to the cell; an input's curves run the other way.
    for (const leg of dir < 0 ? legs.reverse() : legs) curves.push({ kind, ribbon: k, ...(leg.part ? { part: leg.part } : {}), p: dir < 0 ? back(leg.p) : leg.p });
  });
  side(fin, 'in', a, -1);
  side(fout, 'out', b, 1);
  const size = 2 * Math.max(0, ...all.map(from));
  if (group.rest.count) {
    const w = clamp(0.125 * size, 3 * S, 24);
    curves.push({ kind: 'rest', ribbon: -1, p: [a[0] - w, H + 0.35 * w, a[2], a[0] - 0.7 * w, H + 0.35 * w, a[2], a[0] - 0.35 * w, H, a[2], ...a] });
  }
  curves.push({ kind: 'bridge', ribbon: -1, p: line(a, b) });
  return { hubY: H, top: Math.max(base, g(mid[0], mid[1])), curves, hop: S, size };
}

/**
 * Cubic Bézier control points of every curve of a grouped transaction. ground(x, z) is the
 * terrain height (world units). Returns {hubY, top, curves}: hubY is the top of the arch, top the
 * highest terrain under the bridge; each curve is {kind ('in', 'out', 'rest' or 'bridge'), ribbon
 * (index on its side, or -1), p: [x0, y0, z0, ... x3, y3, z3]}; inputs run from their cell to the
 * bridge's start, outputs from its end to their cell. A ribbon to a cell far away is two curves in
 * that order, with part 'travel' (to above the cell) and part 'land' (down on it). One that comes
 * round into the bridge has curves of part 'turn' next to the bridge as well, and each of its
 * curves carries of, the stretch of the ribbon it is, from the cell (0) to the bridge (1).
 *
 * A transaction is one arch from where the value it spent lay to where the value it made lies.
 * The short bridge is the top of that arch. Its position follows the time midpoint unless
 * the coins lie close together in time, where the amount gap gives the curve space to turn.
 * Every ribbon meets its side's end along the bridge's tangent. A ribbon from far away stays
 * high until it approaches its cell, and a ribbon coming round to the bridge makes a wide turn.
 *
 * A ribbon never ends down among columns: it ends on top of its coin's column, or, when taller
 * columns stand round it, above those, and a curve of kind 'pin' (ribbon: its index, side: 'in' or
 * 'out'), a straight line ui/tx.js draws thin, goes down from there to the coin's own cell.
 *
 * gone(kind, k): the height ribbon k's cell had with its coins that are no longer there (0: they
 * all are, or it is unknown). Such a cell gets a curve of kind 'ghost' (ribbon, side), the
 * placeholder of the column those coins made, from the terrain up to that height, and the ribbon
 * ends on top of it, so a ribbon never points at a column that is gone.
 *
 * style: 'arch' is all of the above. 'hop' draws hopCurves instead, and 'auto' does when the
 * transaction's value stays in one place (hubOf); the result then carries hop, the size of the hop
 * at that place, and size, how far the whole transaction reaches.
 */
export function txCurves(group, ground, gone = null, style = 'arch') {
  const hop = style === 'arch' ? null : hopCurves(group, ground, gone, style === 'hop');
  if (hop) return hop;
  const g = (x, z) => Math.max(0, Number(ground(x, z)) || 0);
  const ridge = (ax, az, bx, bz) => ridgeOver(g, ax, az, bx, bz);
  const center = (list) => {
    const sat = list.reduce((s, r) => s + r.sat, 0);
    return sat > 0 ? { x: list.reduce((s, r) => s + r.x * r.sat, 0) / sat, z: list.reduce((s, r) => s + r.z * r.sat, 0) / sat } : null;
  };
  // Where each side's value lies; a side without ribbons (newly mined coins) shares the other's.
  const cb = center(group.outputs) || center(group.inputs) || group.hub;
  const ca = center(group.inputs) || cb;
  const mid0 = { x: (ca.x + cb.x) / 2, z: (ca.z + cb.z) / 2 };
  const span = Math.hypot(cb.x - ca.x, cb.z - ca.z);
  let reach = 0, sat = 0, weighted = 0;
  for (const r of [...group.inputs, ...group.outputs]) {
    const d = Math.hypot(r.x - mid0.x, r.z - mid0.z);
    reach = Math.max(reach, d);
    sat += r.sat;
    weighted += r.sat * d;
  }
  const mean = sat > 0 ? weighted / sat : 0; // how far the value lies from the middle
  // The arch runs from the inputs' value to the outputs'. The closer the two lie for how far their
  // coins spread (a coinjoin, a payment and its change), the more it runs toward the future
  // instead: inputs then come in on the past side and outputs leave on the future side.
  const apart = clamp(span / (2 * mean + 1e-6), 0, 1);
  const lean = (1 - apart) * (2 * mean + 0.5);
  const tl = Math.hypot(cb.x - ca.x + lean, cb.z - ca.z);
  const T = { x: (cb.x - ca.x + lean) / tl, z: (cb.z - ca.z) / tl };
  // Half the arch's base: wide enough for its farthest ribbons too, so the bridge's ends stay gentle.
  const half = Math.max(span / 2, 0.5 * mean, 0.15 * reach, 0.5);
  const rise = clamp(0.2 * Math.max(span, mean), KNOT_RISE, 18);
  let mid = mid0;
  let hb = Math.max(0.25, 0.1 * half);
  if (group.inputs.length && group.outputs.length) {
    // Start from each input's time midpoint. For coins close in time, the amount separation
    // gives the curve room to turn. Use the latest candidate so a recent input stays local.
    let back = Infinity;
    for (const coin of group.inputs) {
      const gap = Math.max(0, cb.x - coin.x);
      const amount = Math.abs(cb.z - coin.z);
      const near = amount > 0 ? clamp(1 - gap / amount, 0, 1) : 0;
      back = Math.min(back, gap / 2 + BRIDGE_BACK * amount * near * near * (3 - 2 * near));
    }
    // Leave room for the outputs to fan out and descend.
    const outSat = group.outputs.reduce((total, coin) => total + coin.sat, 0);
    const spread = group.outputs.reduce((total, coin) => total + coin.sat * Math.abs(coin.z - cb.z), 0) / outSat;
    back = Math.max(back, BRIDGE_BACK * spread + hb, rise + hb);
    hb = Math.min(hb, Math.max(0.25, 0.2 * back));
    const gap = cb.x - ca.x;
    const towardInputs = gap > 0 ? Math.min(0.5, back / gap) : 0.5;
    mid = { x: cb.x - back, z: cb.z + (ca.z - cb.z) * towardInputs };
  }
  const q = (hb / half) ** 2;
  const at = (dir) => [mid.x + dir * T.x * hb, mid.z + dir * T.z * hb];
  // The columns under the bridge and within its own length around it. Its height comes from its
  // coins, not from tall columns farther off: a coin under the bridge would climb a tall stick to it.
  let under = ridge(...at(-1), ...at(1));
  const around = hb;
  for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) under = Math.max(under, g(mid.x + (i * around) / 2, mid.z + (j * around) / 2));
  // Where each ribbon ends: {y0: the top of its coin's cell, y: the ribbon's end}, over the tallest
  // column within three cells each way.
  const footOf = (r, k, kind) => {
    const now = g(r.x, r.z);
    const was = gone ? Number(gone(kind, k)) || 0 : 0;
    if (was - now > 0.05) {
      const at = (t) => [r.x, now + (was - now) * t, r.z];
      curves.push({ kind: 'ghost', ribbon: k, side: kind, p: [...at(0), ...at(1 / 3), ...at(2 / 3), ...at(1)] });
    }
    const y0 = Math.max(now, was);
    let top = y0;
    for (let i = -3; i <= 3; i++) for (let j = -3; j <= 3; j++) top = Math.max(top, g(r.x + i * CELL_W, r.z + j * CELL_D));
    return { y0, y: top - y0 > PIN_FROM ? top + END_CLEARANCE : y0 };
  };
  const curves = [];
  const feet = { in: group.inputs.map((r, k) => footOf(r, k, 'in')), out: group.outputs.map((r, k) => footOf(r, k, 'out')) };
  // The height its ribbons end at, by value: the arch stands over that.
  const ends = (list, f) => {
    const total = list.reduce((s, r) => s + r.sat, 0);
    return total > 0 ? list.reduce((s, r, k) => s + r.sat * f[k].y, 0) / total : 0;
  };
  const base = Math.max(ends(group.inputs, feet.in), ends(group.outputs, feet.out));
  // That high over its coins, and clear of those columns.
  const hubY = Math.max(base + rise, base + (under + KNOT_RISE - base) / (1 - q));
  const endY = hubY - (hubY - base) * q;
  // The arch's slope where the bridge ends.
  const slope = (2 * (hubY - base) * hb) / (half * half);
  const side = (list, kind, dir) => {
    const [ex0, ez0] = at(dir);
    const end = [ex0, endY, ez0];
    const out = [dir * T.x, dir * T.z]; // this side's way out of the bridge
    list.forEach((r, k) => {
      const y0 = feet[kind][k].y;
      const cell = [r.x, y0, r.z];
      // Curves are built from the bridge to the cell; an input's run the other way.
      const legs = [];
      // Every ribbon meets the bridge at its side's end, in the bridge's direction. e, way and
      // down: where the rest of the ribbon goes on from, which way and how steeply down.
      let e = end, way = out, down = slope;
      // A ribbon that has to turn back can use the space between the coin and the bridge's line.
      // For a coin already well beyond its end, ease the turn into the rest of the ribbon.
      const fore = (r.x - ex0) * out[0] + (r.z - ez0) * out[1];
      const lat = (r.z - ez0) * out[0] - (r.x - ex0) * out[1];
      const off = Math.abs(lat), far = Math.hypot(fore, off);
      if (Math.atan2(off, fore) > TURN_REST) {
        const N = lat < 0 ? [out[1], -out[0]] : [-out[1], out[0]]; // the coin's side of the bridge's line
        const room = Math.max(0, off - Math.max(0, fore)) / 2;
        const least = Math.min(far * (TURN_SIDE + (TURN - TURN_SIDE) * clamp(-fore / far, 0, 1)), TURN_MAX);
        // A coin made lies at the transaction's own block, where the landscape ends: its turn stays before that.
        const edge = dir > 0 && r.x > ex0 ? (r.x - ex0) / (1 + N[0]) : Infinity;
        const R = Math.min(Math.max(room, least), (0.4 * far * far) / off, edge);
        // It leaves the circle with TURN_REST still to turn, which the rest of the ribbon does on its way.
        const D = Math.hypot(fore, off - R);
        let phi = Math.atan2(off - R, fore) - TURN_REST - Math.acos(Math.min(1, (R * Math.cos(TURN_REST)) / D)) + Math.PI / 2;
        phi -= 2 * Math.PI * Math.floor((phi + Math.PI / 2) / (2 * Math.PI));
        if (R * phi > 0.5) {
          const pieces = Math.ceil(phi / (Math.PI / 2));
          const step = phi / pieces;
          const handle = (4 / 3) * Math.tan(step / 4) * R;
          const pos = (a) => [ex0 + (out[0] * Math.sin(a) + N[0] * (1 - Math.cos(a))) * R, ez0 + (out[1] * Math.sin(a) + N[1] * (1 - Math.cos(a))) * R];
          const head = (a) => [out[0] * Math.cos(a) + N[0] * Math.sin(a), out[1] * Math.cos(a) + N[1] * Math.sin(a)];
          // The turn is level, but for its piece by the bridge, which comes off it at the arch's slope and loses a tenth of the ribbon's height at most.
          const fall = Math.min(TURN_FALL * Math.max(0, endY - y0), 0.5 * slope * R * step);
          const yT = endY - fall;
          for (let i = 0; i < pieces; i++) {
            const [pa, pb, ha, hc] = [pos(i * step), pos((i + 1) * step), head(i * step), head((i + 1) * step)];
            const first = i ? handle : Math.max(0.1 * handle, Math.min(handle, fall / Math.max(slope, 1e-9)));
            legs.push({ part: 'turn', p: [pa[0], i ? yT : endY, pa[1], pa[0] + ha[0] * first, i ? yT : endY - slope * first, pa[1] + ha[1] * first,
              pb[0] - hc[0] * handle, yT, pb[1] - hc[1] * handle, pb[0], yT, pb[1]] });
          }
          const from = pos(phi);
          [e, way, down] = [[from[0], yT, from[1]], head(phi), 0];
        }
      }
      const [ex, ez] = [e[0], e[2]];
      const drop = e[1] - y0;
      const dh = Math.hypot(r.x - ex, r.z - ez);
      // Away from the bridge and down its arch.
      const n = [way[0], -down, way[1]].map((v) => v / Math.hypot(1, down));
      const along = (r.x - ex) * way[0] + (r.z - ez) * way[1];
      const steep = Math.max(1e-6, -n[1]);
      const run = Math.max(1, drop);
      // Keep the tangent after an output turn inside its block as well.
      const handleLimit = dir > 0 && legs.length && n[0] > 0
        ? Math.max(0.01, (r.x - ex) / n[0]) : Infinity;
      if (drop > 1 && dh > 2.5 * run) {
        // A cell far from the bridge, in two legs that share a direction where they meet. The
        // ribbon travels to above the cell, losing a fifth of its height on the way, and comes
        // down on it over the last stretch, as long as the drop: it never aims at the cell from afar.
        const handle = Math.max(0.3, Math.min(0.35 * dh, Math.max(along, 0) / 2 + 6, (0.2 * drop) / steep));
        const q1 = e.map((v, i) => v + n[i] * Math.min(handleLimit, handle));
        const hl = Math.hypot(r.x - q1[0], r.z - q1[2]) || 1;
        const h = [(r.x - q1[0]) / hl, (r.z - q1[2]) / hl];
        const [sx, sz] = [r.x - h[0] * run, r.z - h[1] * run];
        // The shoulder, where it starts down: clear of the columns it travelled over and of those under the way down.
        let yS = Math.max(y0 + 0.8 * drop, ridge(sx, sz, r.x, r.z) + RIBBON_CLEARANCE);
        const over = ridge(ex, ez, sx, sz) + RIBBON_CLEARANCE;
        if (over > Math.min(e[1], yS)) yS = Math.max(yS, over);
        const S = [sx, yS, sz];
        const v = [h[0], -0.3, h[1]].map((x) => x / Math.hypot(1, 0.3));
        const l2 = 0.35 * Math.hypot(sx - q1[0], sz - q1[2]);
        legs.push({ part: 'travel', p: [...e, ...q1, ...S.map((x, i) => x - v[i] * l2), ...S] });
        legs.push({ part: 'land', p: [...S, ...S.map((x, i) => x + v[i] * 0.4 * run), r.x - h[0] * 0.35 * run, y0 + 0.6 * (yS - y0), r.z - h[1] * 0.35 * run, ...cell] });
      } else {
        // A cell near the bridge: one parabola, its two tangents meeting at c on the ribbon's line.
        // A coin out along that line gets the whole arc; one beside it sweeps round into the line
        // over a fifth of its distance, at most 6 units, and never dips under the coin.
        const d = Math.hypot(dh, drop);
        const reachOut = Math.min(handleLimit, d / 2, Math.max(along, 0) / 2 + clamp(0.2 * d, 0.3, 6), Math.max(0.3, drop / steep));
        const c = e.map((x, i) => x + n[i] * reachOut);
        const nearBridge = e.map((x, i) => x + (2 / 3) * (c[i] - x));
        const nearCell = cell.map((x, i) => x + (2 / 3) * (c[i] - x));
        // The end by the cell is lifted: it rises early, an arc and not a ramp through the columns,
        // and its middle clears the columns under it. The end by the bridge keeps its direction.
        const over = ridge(r.x + 0.15 * (ex - r.x), r.z + 0.15 * (ez - r.z), r.x + 0.85 * (ex - r.x), r.z + 0.85 * (ez - r.z)) + RIBBON_CLEARANCE;
        nearCell[1] = Math.max(nearCell[1], y0 + 0.75 * drop, (8 * over - y0 - 3 * nearBridge[1] - e[1]) / 3);
        legs.push({ p: [...e, ...nearBridge, ...nearCell, ...cell] });
      }
      // of: the stretch of its ribbon, from the cell (0) to the bridge (1), a leg of a ribbon that
      // turns is: the leg down on the cell a third, the others by their length.
      if (legs[0].part === 'turn') {
        const size = legs.map((l) => (l.part === 'land' ? 0 : Math.hypot(l.p[9] - l.p[0], l.p[10] - l.p[1], l.p[11] - l.p[2])));
        const total = size.reduce((s, v) => s + v, 0) || 1;
        const rest = legs.at(-1).part === 'land' ? 2 / 3 : 1;
        let upTo = 1;
        legs.forEach((l, i) => { l.of = l.part === 'land' ? [0, 1 / 3] : [upTo - (rest * size[i]) / total, upTo]; upTo = l.of[0]; });
      }
      const back = (p) => [9, 6, 3, 0].flatMap((i) => p.slice(i, i + 3));
      for (const leg of dir < 0 ? legs.reverse() : legs) curves.push({ kind, ribbon: k, ...(leg.part ? { part: leg.part } : {}), ...(leg.of ? { of: leg.of } : {}), p: dir < 0 ? back(leg.p) : leg.p });
      const low = feet[kind][k].y0;
      if (low < y0) {
        const at = (t) => [r.x, dir < 0 ? low + (y0 - low) * t : y0 + (low - y0) * t, r.z];
        curves.push({ kind: 'pin', ribbon: k, side: kind, p: [...at(0), ...at(1 / 3), ...at(2 / 3), ...at(1)] });
      }
    });
    return end;
  };
  const a = side(group.inputs, 'in', -1);
  const b = side(group.outputs, 'out', 1);
  if (group.rest.count) {
    // Inputs of unknown age come in from the past and above, but from nowhere on the ground:
    // ui/tx.js fades the open end and labels it.
    const w = clamp(0.25 * reach, 4, 24);
    curves.push({ kind: 'rest', ribbon: -1, p: [a[0] - w, a[1] + 0.35 * w, a[2], a[0] - 0.7 * w, a[1] + 0.35 * w, a[2], a[0] - 0.35 * w, a[1], a[2], ...a] });
  }
  // The bridge: the arch's top between its two ends, its tangents meeting over the middle.
  const c = [mid.x, endY + slope * hb, mid.z];
  const peak = endY + (slope * hb) / 2;
  curves.push({ kind: 'bridge', ribbon: -1, p: [...a, ...a.map((v, i) => v + (2 / 3) * (c[i] - v)), ...b.map((v, i) => v + (2 / 3) * (c[i] - v)), ...b] });
  return { hubY: Math.max(hubY, peak), top: Math.max(under, base), curves };
}

/** Control points the camera must keep in view: every ribbon of the transaction and its bridge (not the pins and placeholders under them). */
export function framedPoints(group, curves) {
  const pts = [];
  for (const c of curves) if (c.kind === 'in' || c.kind === 'out' || c.kind === 'bridge' || c.kind === 'rest') for (let i = 0; i < 12; i += 3) pts.push([c.p[i], c.p[i + 1], c.p[i + 2]]);
  return pts;
}

/**
 * Camera that keeps every point of pts ([[x, y, z], ...]) in view, looking along yaw and pitch
 * (degrees, as ui/controls.js: yaw 0 looks toward -z, pitch < 0 looks down), with the frustum's
 * half-angles scaled by margin. A Bézier stays inside its control points, so framing those keeps
 * the curves in view. minEye keeps the camera at least that high, above the columns that would
 * hide the bridge. Returns {target, distance} for controls.poseLookingAt.
 */
export function frameTx(pts, { fovDeg, aspect, yawDeg = 0, pitchDeg = -32, margin = 0.85, minDistance = 6, minEye = -Infinity }) {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const f = [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
  const rl = Math.hypot(f[2], f[0]);
  const r = [-f[2] / rl, 0, f[0] / rl];
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], p[i]); hi[i] = Math.max(hi[i], p[i]); }
  const target = { x: (lo[0] + hi[0]) / 2, y: (lo[1] + hi[1]) / 2, z: (lo[2] + hi[2]) / 2 };
  const tanV = Math.tan((fovDeg * Math.PI) / 360) * margin;
  const tanH = tanV * aspect;
  let distance = minDistance;
  for (const p of pts) {
    const v = [p[0] - target.x, p[1] - target.y, p[2] - target.z];
    const dot = (a) => v[0] * a[0] + v[1] * a[1] + v[2] * a[2];
    distance = Math.max(distance, Math.abs(dot(r)) / tanH - dot(f), Math.abs(dot(u)) / tanV - dot(f));
  }
  // Backing away along the view keeps every point inside the frame.
  if (f[1] < 0) distance = Math.max(distance, (minEye - target.y) / -f[1]);
  return { target, distance };
}
