import assert from 'node:assert/strict';
import test from 'node:test';
import { addTokenUsage } from '../server/token-usage.js';

test('daily token deltas survive restart and midnight without attributing old counters to today', () => {
  const session = { tokensIn: 1000, tokensOut: 100 };
  const start = new Date(2026, 11, 31, 23, 59).getTime();
  addTokenUsage(session, { tokensIn: 8, tokensOut: 3 }, start);
  const next = JSON.parse(JSON.stringify(session));
  addTokenUsage(next, { tokensIn: 5, tokensOut: 1 }, start + 60000);
  addTokenUsage(next, { tokensIn: 6, tokensOut: 2 }, start + 90000);
  assert.deepEqual(next.tokenDays, { '2026-12-31': { input: 8, output: 3 }, '2027-01-01': { input: 11, output: 3 } });
  assert.equal(next.tokenTrackingSince, start);
  assert.deepEqual([next.tokensIn, next.tokensOut], [1019, 106]);
  addTokenUsage(next, { tokensIn: 7 }, new Date(2027, 0, 7).getTime());
  assert.deepEqual(Object.keys(next.tokenDays), ['2027-01-01', '2027-01-07']);
  assert.deepEqual([next.tokensIn, next.tokensOut], [1026, 106]);
  addTokenUsage(next, { tokensIn: NaN, tokensOut: -1 }, new Date(2027, 0, 8).getTime());
  assert.equal(next.tokenDays['2027-01-08'], undefined);
  assert.deepEqual([next.tokensIn, next.tokensOut], [1026, 106]);
});
