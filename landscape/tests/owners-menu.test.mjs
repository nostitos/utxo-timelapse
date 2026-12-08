// The Owners menu: which small owners share the Other exchanges row (ownerGroup), and the sources
// line saying which kind of evidence each address count rests on (ui/owners-menu.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { evidenceText, groupText, ownerGroup } from '../web/ui/owners-menu.js';

const e = (id, records, extra = {}) => ({ id, records, ...extra });

test('small owners share one row when at least two are small', () => {
  assert.deepEqual(ownerGroup([e('big', 9900), e('a', 50), e('b', 50)]), [1, 2]);
  assert.deepEqual(ownerGroup([e('big', 9950), e('a', 50)]), []);
});

test('an owner with group: false is never folded in, so small film subjects stay selectable', () => {
  const list = [e('big', 9880), e('a', 30), e('b', 30), e('theft-x', 30, { group: false }), e('theft-y', 30, { group: false })];
  assert.deepEqual(ownerGroup(list), [1, 2]);
  assert.deepEqual(ownerGroup(list.map((x) => ({ ...x, group: false }))), []);
});
test('inferred addresses are counted apart from published and reported ones', () => {
  const kraken = { name: 'Kraken', addresses: 94, evidence: [
    { type: 'third_party_exact_tag', addresses: 93, sources: ['ndownloader.figshare.com'], firstObserved: '2026-11-03', lastObserved: '2026-11-03' },
    { type: 'onchain_hot_wallet_succession', addresses: 1, sources: ['mempool.space'], firstObserved: '2026-11-17', lastObserved: '2026-11-17' }] };
  assert.deepEqual(evidenceText(kraken), ['Kraken, 94 addresses: 93 that others attribute to it (figshare); 1 inferred from its transactions']);
  assert.match(groupText([kraken, kraken], [0, 1]), /188 addresses: 186 that others attribute to them; 2 inferred from their transactions \(Kraken, Kraken\)$/);
});
