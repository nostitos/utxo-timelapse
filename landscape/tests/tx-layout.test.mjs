// ui/tx-layout.js: ribbons by cell, the cap, the curves and the camera that frames them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupTx, txCurves, framedPoints, frameTx, ribbonStyle, nextCoin, tracedMark, MAX_RIBBONS } from '../web/ui/tx-layout.js';

test('Trace marks the output whose spending fits the inspector row', () => {
  const t = { txid: 'aa', outputs: [
    { vout: 0, satoshi: 5, spent: { height: 10 } }, { vout: 1, satoshi: 5, spent: null },
    { vout: 2, satoshi: 5, spent: { height: 12 } }, { vout: 3, satoshi: 7, spent: null }] };
  assert.equal(tracedMark(t, 5, 12), 'aa:2');
  assert.equal(tracedMark(t, 5, null), 'aa:1');
  assert.equal(tracedMark(t, 5, 99), 'aa:0', 'the first of the amount when no spend fits');
  assert.equal(tracedMark(t, 9, null), null);
});
import { buildMinAmtTable, rowOfAmount } from '../web/data/axis.js';

const minAmt = buildMinAmtTable();
const id = (n) => n.toString(16).padStart(64, '0');
const input = (height, satoshi, n = 0) => ({ txid: id(n), vout: 0, satoshi, height });

test('coins in one cell share a ribbon; inputs without a block and zero-value outputs get none', () => {
  const answer = { txid: id(1), height: 6400, coinbase: false,
    inputs: [input(100, 5e8, 1), input(120, 5e8, 2), input(100, 3e3, 3), input(null, 7e5, 4), input(200, 0, 5)],
    outputs: [{ vout: 0, satoshi: 1e9, spent: null }, { vout: 1, satoshi: 0, spent: null }] };
  const g = groupTx(answer, minAmt, 6400);
  // Blocks 100 and 120 share column 1; 5 BTC and 3,000 sat do not share a row.
  assert.equal(g.inputs.length, 2);
  assert.deepEqual(g.inputs[0].rows, [0, 1]);
  assert.equal(g.inputs[0].sat, 1e9);
  assert.deepEqual([g.inputs[0].col, g.inputs[0].row], [1, rowOfAmount(minAmt, 5e8)]);
  assert.deepEqual(g.rest, { count: 1, sat: 7e5, rows: [3] });
  assert.deepEqual(g.inRibbon, [0, 0, 1, -1, -1]);
  assert.deepEqual(g.outRibbon, [0, -1]);
  assert.equal(g.inSat, 1e9 + 3e3 + 7e5);
  assert.equal(g.hub.x, 6.4);
  assert.equal(groupTx(answer, minAmt, 6399), null, 'nothing before the transaction\u2019s block');
});

test('dust: coins up to the cutoff get no ribbon, unless the transaction has nothing larger', () => {
  const answer = { txid: id(10), height: 500000, inputs: [input(499000, 2e8, 1), input(498000, 546, 2), input(null, 1000, 3)],
    outputs: [{ vout: 0, satoshi: 1.9e8, spent: null }, { vout: 1, satoshi: 330, spent: null }, { vout: 2, satoshi: 1001, spent: null }, { vout: 3, satoshi: 0, spent: null }] };
  const g = groupTx(answer, minAmt, 500000, { dust: 1000 });
  assert.deepEqual([g.inRibbon, g.outRibbon.map((k) => k >= 0), g.rest.count, g.dust], [[0, -1, -1], [true, false, true, false], 0, 3]);
  assert.equal(g.inSat, 2e8 + 546 + 1000, 'the totals keep every coin');
  assert.equal(groupTx(answer, minAmt, 500000).dust, 0, 'no cutoff, nothing left out');
  const spam = { txid: id(11), height: 500000, inputs: [input(499000, 546, 1)], outputs: [{ vout: 0, satoshi: 330, spent: null }] };
  const all = groupTx(spam, minAmt, 500000, { dust: 1000 });
  assert.deepEqual([all.inputs.length, all.outputs.length, all.dust], [1, 1, 0], 'a transaction of dust alone is drawn whole');
});

test('past the cap the largest keep their cell, the rest merge by coarser cells, and value is kept', () => {
  // 1,000 inputs, each in its own cell: columns 0..999 at two amounts.
  const inputs = Array.from({ length: 1000 }, (_, i) => input(i * 64, i % 2 ? 1e5 + i : 1e8 + i, i));
  const CAP = 300;
  const answer = { txid: id(9), height: 64000, inputs, outputs: [{ vout: 0, satoshi: 1e10, spent: null }] };
  assert.equal(groupTx(answer, minAmt, 64000).inputs.length, 1000, 'within MAX_RIBBONS (' + MAX_RIBBONS + ') every cell keeps its ribbon');
  const g = groupTx(answer, minAmt, 64000, { cap: CAP });
  assert.ok(g.inputs.length <= CAP, g.inputs.length + ' ribbons');
  const exact = g.inputs.filter((r) => r.level === 0);
  assert.equal(exact.length, CAP / 2);
  const largest = inputs.map((p, i) => [p.satoshi, i]).sort((a, b) => b[0] - a[0]).slice(0, CAP / 2).map((p) => p[1]).sort((a, b) => a - b);
  assert.deepEqual(exact.flatMap((r) => r.rows).sort((a, b) => a - b), largest, 'the largest coins keep their own cell');
  assert.equal(g.inputs.reduce((s, r) => s + r.sat, 0), inputs.reduce((s, p) => s + p.satoshi, 0));
  assert.ok(g.inRibbon.every((k) => k >= 0), 'every input is drawn by one ribbon');
  assert.ok(g.inputs.every((r) => r.x >= 0 && r.x <= 64 && r.z >= 0 && r.z <= 207.2));
});

const bezier = (p, t, o) => { const u = 1 - t; return u * u * u * p[o] + 3 * u * u * t * p[3 + o] + 3 * u * t * t * p[6 + o] + t * t * t * p[9 + o]; };
const unit = (v) => v.map((x) => x / Math.hypot(...v));
// The directions in which a curve starts and ends.
const startDir = (p) => unit([0, 1, 2].map((i) => p[3 + i] - p[i]));
const endDir = (p) => unit([0, 1, 2].map((i) => p[9 + i] - p[6 + i]));
const sameDir = (a, b, what) => assert.ok(a.every((v, i) => Math.abs(v - b[i]) < 1e-6), what + ': ' + a.map((v) => v.toFixed(3)) + ' against ' + b.map((v) => v.toFixed(3)));

// The curves of one ribbon, from its cell to the bridge for an input and from the bridge to its cell for an output: one, or two legs.
const legsOf = (curves, kind, k) => curves.filter((c) => c.kind === kind && c.ribbon === k);

test('one arch: every ribbon meets the bridge at its end in the bridge\u2019s own direction, and nothing swings wide', () => {
  const answer = { txid: id(2), height: 500000, inputs: [input(499000, 2e8, 1), input(480000, 3e6, 2)],
    outputs: [{ vout: 0, satoshi: 1.9e8, spent: null }, { vout: 1, satoshi: 5e5, spent: null }] };
  const g = groupTx(answer, minAmt, 500000);
  const { curves, hubY } = txCurves(g, () => 3);
  const bridge = curves.find((c) => c.kind === 'bridge');
  assert.ok(hubY >= 4 && hubY <= 21, 'the arch tops out 1 to 18 above the ground (' + hubY + ')');
  g.inputs.forEach((r, k) => {
    const legs = legsOf(curves, 'in', k);
    assert.deepEqual(legs[0].p.slice(0, 3), [r.x, 3, r.z], 'an input starts on its cell');
    assert.deepEqual(legs.at(-1).p.slice(9), bridge.p.slice(0, 3), 'and ends where the bridge starts');
    sameDir(endDir(legs.at(-1).p), startDir(bridge.p), 'an input runs into the bridge');
  });
  g.outputs.forEach((r, k) => {
    const legs = legsOf(curves, 'out', k);
    assert.deepEqual(legs[0].p.slice(0, 3), bridge.p.slice(9), 'an output starts where the bridge ends');
    assert.deepEqual(legs.at(-1).p.slice(9), [r.x, 3, r.z], 'and lands on its cell');
    sameDir(startDir(legs[0].p), endDir(bridge.p), 'an output leaves the bridge');
  });
  const cells = [...g.inputs, ...g.outputs];
  const xs = curves.flatMap((c) => [0, 3, 6, 9].map((i) => c.p[i]));
  assert.ok(Math.min(...xs) >= Math.min(...cells.map((r) => r.x)) - 6 && Math.max(...xs) <= Math.max(...cells.map((r) => r.x)) + 6, 'nothing swings out more than a few units past the coins');
  assert.ok(Math.hypot(bridge.p[9] - bridge.p[0], bridge.p[11] - bridge.p[2]) < 2, 'coins near each other get a short bridge');
  for (const c of curves) assert.ok(c.p.every(Number.isFinite) && [1, 4, 7, 10].every((i) => c.p[i] >= 3), c.kind + ' stays above the ground');
});

test('a coin that lies beyond the bridge comes round into its start on a turn wide for how far away it lies', () => {
  // An old coin and a newer one, spent together: the newer one lies past the bridge, by the coins made.
  const g = groupTx({ txid: id(12), height: 500000, inputs: [input(400000, 1e8, 1), input(495000, 1e6, 2)], outputs: [{ vout: 0, satoshi: 1e8, spent: null }] }, minAmt, 500000);
  const { curves } = txCurves(g, () => 3);
  const bridge = curves.find((c) => c.kind === 'bridge').p;
  const [x0, x1] = [bridge[0], bridge[9]];
  const coin = g.inputs[1];
  const far = Math.hypot(coin.x - x0, coin.z - bridge[2]);
  assert.ok(coin.x > x1 && far > 40, 'the newer coin lies beyond the bridge\u2019s end, ' + far.toFixed(0) + ' units from its start');
  assert.deepEqual(legsOf(curves, 'in', 0).map((c) => c.part), ['land', 'travel'], 'the old coin, out past the bridge\u2019s start, runs straight in');
  const late = legsOf(curves, 'in', 1);
  assert.deepEqual(late.map((c) => c.part), ['land', 'travel', 'turn', 'turn'], 'the newer coin\u2019s ribbon ends in a turn');
  assert.deepEqual(late.at(-1).p.slice(9), bridge.slice(0, 3), 'which ends where the bridge starts');
  sameDir(endDir(late.at(-1).p), startDir(bridge), 'in the bridge\u2019s direction');
  for (let i = 1; i < late.length; i++) {
    assert.deepEqual(late[i].p.slice(0, 3), late[i - 1].p.slice(9), 'its legs meet');
    sameDir(endDir(late[i - 1].p), startDir(late[i].p), 'without a corner');
  }
  assert.deepEqual([late[0].of[0], late.at(-1).of[1]], [0, 1], 'and share the ribbon\u2019s length');
  late.slice(1).forEach((c, i) => assert.ok(Math.abs(c.of[0] - late[i].of[1]) < 1e-9 && c.of[1] > c.of[0], 'one after the other'));
  const pts = late.flatMap((c) => Array.from({ length: 21 }, (_, i) => [bezier(c.p, i / 20, 0), bezier(c.p, i / 20, 2)]));
  assert.ok(Math.min(...pts.map((q) => q[0])) < x0 - 0.1 * far, 'it swings out past the bridge\u2019s start, into the past, before it enters');
  assert.ok(Math.max(...pts.map((q) => Math.abs(q[1] - bridge[2]))) > 0.2 * far, 'and wide of the bridge\u2019s line');
  // Where the two sides lie together (a coinjoin) every ribbon still meets its side's end of the bridge.
  const cj = groupTx({ txid: id(13), height: 500000, inputs: [1, 2, 3, 4].map((n) => input(499990 - n * 300, 1e7 * n, n)), outputs: [1, 2, 3, 4].map((n) => ({ vout: n, satoshi: 9.9e6 * n, spent: null })) }, minAmt, 500000);
  const cc = txCurves(cj, () => 3).curves;
  const cb = cc.find((c) => c.kind === 'bridge').p;
  cj.inputs.forEach((r, k) => assert.deepEqual(legsOf(cc, 'in', k).at(-1).p.slice(9), cb.slice(0, 3), 'a coinjoin\u2019s input ends where the bridge starts'));
  cj.outputs.forEach((r, k) => assert.deepEqual(legsOf(cc, 'out', k)[0].p.slice(0, 3), cb.slice(9), 'and its output starts where the bridge ends'));
});

test('a ribbon from afar travels high, comes down on its cell over the last stretch, and has no corner', () => {
  const g = groupTx({ txid: id(8), height: 500000, inputs: [input(340000, 2e8, 1)], outputs: [{ vout: 0, satoshi: 1.9e8, spent: null }] }, minAmt, 500000);
  const { curves } = txCurves(g, () => 3);
  const legs = legsOf(curves, 'in', 0);
  assert.deepEqual(legs.map((c) => c.part), ['land', 'travel'], 'two legs, from the cell');
  assert.deepEqual(legs[0].p.slice(9), legs[1].p.slice(0, 3), 'that meet');
  sameDir(endDir(legs[0].p), startDir(legs[1].p), 'in one direction');
  const [x0, x1, top] = [legs[0].p[0], legs[1].p[9], legs[1].p[10]];
  // Its height where it has covered a share of the way from the cell to the bridge.
  const heightAt = (share) => {
    for (const c of legs) for (let t = 0; t <= 1; t += 0.001) if (bezier(c.p, t, 0) >= x0 + share * (x1 - x0)) return bezier(c.p, t, 1);
    return top;
  };
  assert.ok(x1 - x0 > 50, 'the cell is far from the bridge (' + (x1 - x0).toFixed(0) + ')');
  assert.ok(heightAt(0.5) >= 3 + 0.79 * (top - 3), 'halfway there it is still up: ' + heightAt(0.5).toFixed(1) + ' of ' + top.toFixed(1));
  assert.ok(heightAt(0.9) >= 3 + 0.95 * (top - 3), 'and near the bridge it is at the bridge\u2019s height');
  assert.ok(heightAt(0.03) <= 3 + 0.5 * (top - 3), 'it is down by the cell: ' + heightAt(0.03).toFixed(1));
  assert.ok(startDir(legs[0].p)[1] < 0.87, 'without standing straight up from it');
  // A cell as far away to the side, in the amount rows, comes down the same way.
  const side = groupTx({ txid: id(9), height: 500000, inputs: [input(499990, 1e3, 1)], outputs: [{ vout: 0, satoshi: 9e11, spent: null }] }, minAmt, 500000);
  const sideLegs = legsOf(txCurves(side, () => 3).curves, 'out', 0);
  assert.deepEqual(sideLegs.slice(-2).map((c) => c.part), ['travel', 'land']);
  for (let i = 1; i < sideLegs.length; i++) {
    assert.deepEqual(sideLegs[i - 1].p.slice(9), sideLegs[i].p.slice(0, 3));
    sameDir(endDir(sideLegs[i - 1].p), startDir(sideLegs[i].p), 'each leg of a ribbon to the side joins smoothly');
  }
  for (const c of sideLegs) for (let i = 0; i <= 20; i++) {
    assert.ok(bezier(c.p, i / 20, 0) <= side.outputs[0].x + 1e-6, 'the output never loops beyond its block');
  }
});

test('the bridge stays small and in the middle at any distance, and a ribbon never stands straight up', () => {
  const lengthAt = (blocks) => {
    const g = groupTx({ txid: id(4), height: 500000, inputs: [input(blocks, 2e8, 1)], outputs: [{ vout: 0, satoshi: 1.9e8, spent: null }] }, minAmt, 500000);
    const { curves } = txCurves(g, () => 3);
    const bridge = curves.find((c) => c.kind === 'bridge');
    // An input from the past leaves its cell leaning toward the transaction.
    const up = startDir(curves.find((c) => c.kind === 'in').p);
    assert.ok(up[0] > 0.5 && up[1] < 0.87, 'from block ' + blocks + ' the input rises at ' + (Math.asin(up[1]) * 180 / Math.PI).toFixed(0) + '\u00b0');
    const [a, b] = [g.inputs[0], g.outputs[0]];
    assert.ok(Math.abs((bridge.p[0] + bridge.p[9]) / 2 - (a.x + b.x) / 2) < 1e-6 && Math.abs((bridge.p[2] + bridge.p[11]) / 2 - (a.z + b.z) / 2) < 1e-6, 'from block ' + blocks + ' the bridge is halfway between the coins');
    return Math.hypot(bridge.p[9] - bridge.p[0], bridge.p[11] - bridge.p[2]) / Math.hypot(b.x - a.x, b.z - a.z);
  };
  for (const blocks of [470000, 440000, 100000]) assert.ok(Math.abs(lengthAt(blocks) - 0.1) < 1e-6, (500000 - blocks) + ' blocks apart: a tenth of the way');
});

test('a same-time payment bows back by twice the amount distance and still joins smoothly', () => {
  const g = groupTx({ txid: id(14), height: 500000, inputs: [input(500000, 1e8, 1)],
    outputs: [{ vout: 0, satoshi: 1e6, spent: null }] }, minAmt, 500000);
  const [a, b] = [g.inputs[0], g.outputs[0]];
  assert.equal(a.x, b.x);
  const { curves } = txCurves(g, () => 3, null, 'auto');
  const bridge = curves.find((c) => c.kind === 'bridge').p;
  assert.ok(Math.abs(a.x - bridge[0] - 2 * Math.abs(a.z - b.z)) < 1e-6);
  assert.ok(Math.abs((bridge[2] + bridge[11]) / 2 - (a.z + b.z) / 2) < 1e-6);
  const old = { ...a, x: a.x - 200, sat: 10 * a.sat };
  const mixed = txCurves({ ...g, inputs: [old, a] }, () => 3).curves.find((c) => c.kind === 'bridge').p;
  assert.ok((mixed[0] + mixed[9]) / 2 > (old.x + b.x) / 2, 'adding an old input does not pull the bridge back to its midpoint');
  const flow = [...legsOf(curves, 'in', 0), { p: bridge }, ...legsOf(curves, 'out', 0)];
  assert.deepEqual(flow[0].p.slice(0, 3), [a.x, 3, a.z]);
  assert.deepEqual(flow.at(-1).p.slice(9), [b.x, 3, b.z]);
  for (let i = 1; i < flow.length; i++) {
    assert.deepEqual(flow[i - 1].p.slice(9), flow[i].p.slice(0, 3));
    sameDir(endDir(flow[i - 1].p), startDir(flow[i].p), 'the curve flows through every join');
  }
});

test('a ribbon ends on top of its coin\u2019s column, or above taller ones round it with a pin down to the coin', () => {
  const g = groupTx({ txid: id(6), height: 500000, inputs: [input(480000, 2e8, 1)], outputs: [{ vout: 0, satoshi: 1.9e8, spent: null }] }, minAmt, 500000);
  const [coin, made] = [g.inputs[0], g.outputs[0]];
  // The input's cell is 2 high in a field of columns 9 high; the output stands on the tallest column around.
  const near = (x, z, r) => Math.abs(x - r.x) < 0.03 && Math.abs(z - r.z) < 0.05;
  const ground = (x, z) => (near(x, z, coin) ? 2 : near(x, z, made) ? 12 : Math.abs(x - coin.x) < 1 ? 9 : 3);
  const { curves } = txCurves(g, ground);
  const inc = curves.find((c) => c.kind === 'in');
  assert.deepEqual(inc.p.slice(0, 3), [coin.x, 9.3, coin.z], 'the input ends above the columns round its coin');
  const pins = curves.filter((c) => c.kind === 'pin');
  assert.equal(pins.length, 1, 'one pin: the output on the tallest column needs none');
  assert.deepEqual([pins[0].side, pins[0].ribbon], ['in', 0]);
  assert.deepEqual([pins[0].p.slice(0, 3), pins[0].p.slice(9)], [[coin.x, 2, coin.z], [coin.x, 9.3, coin.z]], 'straight from the coin\u2019s top up to the ribbon\u2019s end');
  assert.ok([0, 3, 6, 9].every((i) => pins[0].p[i] === coin.x && pins[0].p[i + 2] === coin.z), 'the pin is vertical');
  assert.deepEqual(curves.find((c) => c.kind === 'out').p.slice(9), [made.x, 12, made.z], 'the output lands on top of its column');
  assert.ok(framedPoints(g, curves).every((p) => p[1] >= 3), 'the camera frames the ribbons, not the pins');
});

test('a cell whose coins are gone gets a placeholder as tall as the column was, and its ribbon ends on top of it', () => {
  const g = groupTx({ txid: id(7), height: 500000, inputs: [input(480000, 2e8, 1)], outputs: [{ vout: 0, satoshi: 1.9e8, spent: null }] }, minAmt, 500000);
  const { curves } = txCurves(g, () => 0, (kind) => (kind === 'in' ? 6 : 0));
  const ghosts = curves.filter((c) => c.kind === 'ghost');
  assert.equal(ghosts.length, 1, 'the spent input alone: the output is still there');
  const r = g.inputs[0];
  assert.deepEqual([ghosts[0].side, ghosts[0].p.slice(0, 3), ghosts[0].p.slice(9)], ['in', [r.x, 0, r.z], [r.x, 6, r.z]]);
  assert.deepEqual(curves.find((c) => c.kind === 'in').p.slice(0, 3), [r.x, 6, r.z], 'the ribbon starts on top of the placeholder');
  assert.equal(curves.filter((c) => c.kind === 'pin').length, 0);
  assert.equal(txCurves(g, () => 0).curves.filter((c) => c.kind === 'ghost').length, 0, 'none without a block to judge by');
});

test('ribbons and the bridge pass over the columns between a coin and the transaction', () => {
  // A wall of columns 40 high across the way, and tall columns beside the coins.
  const ground = (x) => (x > 290 && x < 310 ? 40 : x > 498 && x < 499.5 ? 25 : 3);
  for (const blocks of [100000, 497000]) {
    const g = groupTx({ txid: id(5), height: 500000, inputs: [input(blocks, 2e8, 1)], outputs: [{ vout: 0, satoshi: 1.9e8, spent: null }] }, minAmt, 500000);
    for (const c of txCurves(g, ground).curves) {
      for (let t = 0.3; t < 0.71; t += 0.05) {
        const [x, y] = [bezier(c.p, t, 0), bezier(c.p, t, 1)];
        assert.ok(y >= ground(x) - 1e-6, c.kind + ' from block ' + blocks + ' is under the terrain at ' + x.toFixed(1) + ' (' + y.toFixed(1) + ')');
      }
    }
  }
});

test('the frame keeps the bridge and every ribbon in view', () => {
  const cases = [
    { txid: id(3), height: 974300, inputs: [input(974206, 1.78e8, 1)], outputs: [{ vout: 0, satoshi: 2.9e7 }, { vout: 1, satoshi: 1.49e8 }] },
    { txid: id(4), height: 974290, inputs: Array.from({ length: 400 }, (_, i) => input(700000 + i * 600, 1e4 + i * 37, i)), outputs: [{ vout: 0, satoshi: 5.8e7 }] },
    { txid: id(5), height: 57043, inputs: Array.from({ length: 30 }, (_, i) => input(1000 + i * 1700, 5e9, i)), outputs: [{ vout: 0, satoshi: 1e12 }] },
  ];
  for (const answer of cases) {
    const g = groupTx(answer, minAmt, answer.height);
    const pts = framedPoints(g, txCurves(g, (x) => x % 7).curves);
    for (const [aspect, yawDeg, pitchDeg] of [[16 / 9, 0, -32], [0.5, 0, -32], [16 / 9, 30, -50]]) {
      const margin = 0.85;
      const { target, distance } = frameTx(pts, { fovDeg: 50, aspect, yawDeg, pitchDeg, margin });
      // The camera of ui/controls.js: forwardOf(yaw, pitch), placed distance behind the target.
      const yaw = (yawDeg * Math.PI) / 180, pitch = (pitchDeg * Math.PI) / 180;
      const f = [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
      const eye = [target.x - f[0] * distance, target.y - f[1] * distance, target.z - f[2] * distance];
      const right = [Math.cos(yaw), 0, -Math.sin(yaw)];
      const up = [right[1] * f[2] - right[2] * f[1], right[2] * f[0] - right[0] * f[2], right[0] * f[1] - right[1] * f[0]];
      const tanV = Math.tan((50 * Math.PI) / 360);
      for (const p of pts) {
        const v = [p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]];
        const dot = (a) => v[0] * a[0] + v[1] * a[1] + v[2] * a[2];
        const depth = dot(f);
        assert.ok(depth > 0, 'in front of the camera');
        assert.ok(Math.abs(dot(right)) / (depth * tanV * aspect) <= margin + 1e-9, 'horizontally inside');
        assert.ok(Math.abs(dot(up)) / (depth * tanV) <= margin + 1e-9, 'vertically inside');
      }
      const high = frameTx(pts, { fovDeg: 50, aspect, yawDeg, pitchDeg, margin, minEye: 120 });
      assert.ok(high.target.y - Math.sin(pitch) * high.distance >= 120 - 1e-9, 'the camera stays above minEye');
      assert.ok(high.distance >= distance, 'by backing away');
    }
  }
});

test('ribbons widen and brighten with their share of the value and fade as they multiply', () => {
  const all = ribbonStyle(10, 10, 1);
  const tenth = ribbonStyle(1, 10, 1);
  assert.ok(all.px > tenth.px && all.alpha > tenth.alpha);
  assert.equal(all.px, 1.6 + 9);
  assert.ok(ribbonStyle(1, 10, 900).alpha < tenth.alpha);
  assert.ok(ribbonStyle(1, 10, 900).alpha >= 0.45 * 0.4);
});

test('Follow a coin takes the largest output forward and the largest input back, and stops where the coin does', () => {
  const t = { txid: id(7), height: 100, coinbase: false,
    inputs: [input(90, 5e7, 1), { ...input(95, 9e7, 2), vout: 3 }, input(80, 9e7, 4)],
    outputs: [{ vout: 0, satoshi: 1e8, spent: { txid: id(8), height: 120 } }, { vout: 1, satoshi: 3e7, spent: null }] };
  assert.deepEqual(nextCoin(t, 'forward'), { txid: id(8), mark: id(7) + ':0', sat: 1e8 });
  assert.deepEqual(nextCoin(t, 'back'), { txid: id(2), mark: id(2) + ':3', sat: 9e7 }, 'the first of equal amounts');
  const unspent = { ...t, outputs: [{ vout: 0, satoshi: 1e8, spent: null }, { vout: 1, satoshi: 3e7, spent: { txid: id(9), height: 130 } }] };
  assert.deepEqual(nextCoin(unspent, 'forward'), { stop: 'unspent', sat: 1e8 }, 'the largest output decides, even when a smaller one was spent');
  assert.deepEqual(nextCoin({ ...t, coinbase: true, inputs: [] }, 'back'), { stop: 'mined', sat: 0 });
});

// The hop (txCurves' styles 'auto' and 'hop'): value that moves a short way, down to one cell.
const HOP_CELL = (col, row, sat = 1e8) => ({ x: (col + 0.5) * 0.064, z: (row + 0.5) / 10, col, row, level: 0, sat, rows: [0] });
const hopGroup = (inputs, outputs) => ({ inputs, outputs, rest: { count: 0, sat: 0, rows: [] }, hub: { x: 0, z: 0 }, inSat: 1e8, outSat: 1e8 });
const boxOf = (curves) => {
  const b = { x: [Infinity, -Infinity], y: [Infinity, -Infinity], z: [Infinity, -Infinity] };
  for (const c of curves) for (let i = 0; i < 12; i += 3) ['x', 'y', 'z'].forEach((k, j) => { b[k] = [Math.min(b[k][0], c.p[i + j]), Math.max(b[k][1], c.p[i + j])]; });
  return b;
};

test('a coin that moves one cell is drawn as a hop as long as its move, among columns of any height', () => {
  const g = hopGroup([HOP_CELL(1000, 700)], [HOP_CELL(1001, 700)]);
  for (const ground of [() => 0, () => 7]) {
    const { curves, hop, hubY } = txCurves(g, ground, null, 'auto');
    const b = boxOf(curves);
    assert.ok(Math.abs(hop - 0.064) < 1e-9, 'its size is the distance, with no floor');
    assert.ok(b.x[0] >= g.inputs[0].x - 1e-9 && b.x[1] <= g.outputs[0].x + 1e-9, 'no ribbon backs away from where it is going');
    assert.ok(Math.abs(hubY - ground() - 0.6 * hop) < 1e-9 && b.y[1] <= hubY + 1e-9, 'it rises 0.6 of its length above the coins, not over the columns round them');
    assert.deepEqual(curves.map((c) => c.kind), ['in', 'out', 'bridge']);
  }
  const arch = txCurves(g, () => 0);
  assert.ok(!arch.hop && arch.hubY >= 1, 'the arch, the default style, keeps its least height');
  assert.ok(!txCurves(hopGroup([HOP_CELL(1000, 700)], [HOP_CELL(1016, 700)]), () => 0, null, 'auto').hop, 'auto draws the arch from 1 unit on');
  assert.equal(Math.round(txCurves(hopGroup([HOP_CELL(1000, 700)], [HOP_CELL(3000, 700)]), () => 0, null, 'hop').hop), 128, 'hop forces it at any distance');
});

test('value that stays in one place is a hop there, and every coin elsewhere has an arc that leaves the bridge toward it', () => {
  const g = hopGroup([HOP_CELL(1000, 700)], [HOP_CELL(1000, 701, 0.98e8), HOP_CELL(1000, 1050, 0.02e8)]);
  const { curves, hop, size } = txCurves(g, () => 2, null, 'auto');
  assert.ok(Math.abs(hop - 0.1) < 1e-9, 'the hop is as large as the coins at the hub lie apart, whatever lies elsewhere');
  assert.ok(size > 60, 'and the transaction as large as all its coins');
  assert.deepEqual(curves.map((c) => c.kind + (c.part ? ':' + c.part : '')), ['in', 'out', 'out:travel', 'out:land', 'bridge']);
  const bridge = curves[4].p, [travel, land] = [curves[2].p, curves[3].p];
  assert.ok(Math.hypot(bridge[9] - bridge[0], bridge[11] - bridge[2]) < 0.05, 'no bar longer than the hop: nothing for a coin to loop to');
  assert.deepEqual(travel.slice(0, 3), bridge.slice(9), 'the far coin’s arc starts on the bridge’s end');
  const far = g.outputs[1];
  const toward = (far.x - travel[0]) * (travel[3] - travel[0]) + (far.z - travel[2]) * (travel[5] - travel[2]);
  assert.ok(toward > 0 && travel[4] > travel[1], 'and leaves it upward toward its coin: no hook');
  assert.deepEqual(land.slice(9), [far.x, 2, far.z], 'it lands on its coin');
  assert.ok(Math.max(travel[4], travel[7]) > 2 + 0.8, 'after passing over the columns');
  const zs = framedPoints(g, curves).map((p) => p[2]);
  assert.ok(Math.max(...zs) >= far.z - 1e-9 && Math.min(...zs) <= g.inputs[0].z + 1e-9, 'the camera frames every coin, the far one too');
  // Value that travels has no hub: an arch.
  assert.ok(!txCurves(hopGroup([HOP_CELL(1000, 700)], [HOP_CELL(1000, 1050)]), () => 2, null, 'auto').hop, 'a coin moved far away');
  assert.ok(!txCurves(hopGroup([0, 1, 2, 3].map((i) => HOP_CELL(1000 + i, 900, 0.25e8)), [HOP_CELL(1004, 700)]), () => 2, null, 'auto').hop, 'coins merged into another amount');
  // Small coins arriving at a coin that stays: arcs into the bridge's start.
  const sweep = hopGroup([HOP_CELL(1000, 700, 0.97e8), HOP_CELL(990, 1150, 0.015e8), HOP_CELL(995, 1160, 0.015e8)], [HOP_CELL(1000, 701)]);
  const sc = txCurves(sweep, () => 2, null, 'auto').curves;
  assert.deepEqual(sc.map((c) => c.kind + (c.part ? ':' + c.part : '')), ['in', 'in:land', 'in:travel', 'in:land', 'in:travel', 'out', 'bridge']);
  assert.deepEqual(sc[2].p.slice(9), sc[6].p.slice(0, 3), 'an input’s arc ends on the bridge’s start');
});

test('a coin made in the cell of the coin spent: the spent one on its past half, the made one on its future half', () => {
  const g = hopGroup([HOP_CELL(1000, 700)], [HOP_CELL(1000, 700)]);
  const { curves, hop } = txCurves(g, () => 1, (kind) => (kind === 'in' ? 1.5 : 0), 'auto');
  const from = curves.find((c) => c.kind === 'in').p.slice(0, 3), to = curves.find((c) => c.kind === 'out').p.slice(9);
  assert.ok(from[0] < g.inputs[0].x && to[0] > g.inputs[0].x && to[0] - from[0] < 0.064, 'both inside the cell');
  assert.deepEqual([from[1], to[1]], [1.5, 1], 'the spent coin on its placeholder, the made one on the column');
  assert.ok(hop > 0 && hop < 0.064);
  assert.equal(curves.filter((c) => c.kind === 'ghost').length, 1);
  assert.equal(txCurves(hopGroup([], [HOP_CELL(1000, 300)]), () => 0, null, 'auto').curves.filter((c) => c.kind === 'in').length, 0, 'newly mined coins: outputs alone');
});
