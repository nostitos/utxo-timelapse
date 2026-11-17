// The Owners menu's sources line says which kind of evidence each address count rests on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { evidenceText, groupText } from '../web/ui/owners-menu.js';

test('inferred addresses are counted apart from published and reported ones', () => {
  const kraken = { name: 'Kraken', addresses: 94, evidence: [
    { type: 'third_party_exact_tag', addresses: 93, sources: ['ndownloader.figshare.com'], firstObserved: '2026-11-03', lastObserved: '2026-11-03' },
    { type: 'onchain_hot_wallet_succession', addresses: 1, sources: ['mempool.space'], firstObserved: '2026-11-17', lastObserved: '2026-11-17' }] };
  assert.deepEqual(evidenceText(kraken), ['Kraken, 94 addresses: 93 that others attribute to it (figshare); 1 inferred from its transactions']);
  assert.match(groupText([kraken, kraken], [0, 1]), /188 addresses: 186 that others attribute to them; 2 inferred from their transactions \(Kraken, Kraken\)$/);
});
