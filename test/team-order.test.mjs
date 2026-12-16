// Move to top on the Projects tab (public/team-order.js, CHITO-50): the moved team goes first, the rest keep their order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { orderKeys, moveToTop } from '../public/team-order.js';

const keys = ['A', 'B', 'C', 'D'];

test('moving C to the top: C A B D', () => {
  assert.deepEqual(moveToTop(keys, [], 'C'), ['C', 'A', 'B', 'D']);
  assert.deepEqual(moveToTop(keys, ['C', 'A', 'B', 'D'], 'B'), ['B', 'C', 'A', 'D']);
});

test('the top section moved to the top changes nothing', () => {
  assert.deepEqual(moveToTop(keys, [], 'A'), keys);
  assert.deepEqual(moveToTop(keys, ['C', 'A', 'B', 'D'], 'C'), ['C', 'A', 'B', 'D']);
});

test('a team the saved order does not know (new) goes at the end; gone teams drop out; unknown key is a no-op', () => {
  assert.deepEqual(orderKeys([...keys, 'E'], ['C', 'A', 'B', 'D']), ['C', 'A', 'B', 'D', 'E']);
  assert.deepEqual(orderKeys(['B', 'D', 'NEW'], ['D', 'GONE', 'B']), ['D', 'B', 'NEW']);
  assert.deepEqual(moveToTop([...keys, 'E'], ['C', 'A', 'B', 'D'], 'B'), ['B', 'C', 'A', 'D', 'E']);
  assert.deepEqual(moveToTop(keys, ['D'], 'X'), ['D', 'A', 'B', 'C']);
  assert.deepEqual(orderKeys(keys, null), keys);
});
