// ownerGroup: which small owners share the Other exchanges row (ui/owners-menu.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerGroup } from '../web/ui/owners-menu.js';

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
