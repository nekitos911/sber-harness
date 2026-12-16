import assert from 'node:assert/strict';
import test from 'node:test';
import { addTokenUsage, turnTokenUsage } from '../server/token-usage.js';

test('live step snapshots replace samples, keep local days and never increment settled counters', () => {
  const session = { tokensIn: 100, tokensOut: 7 };
  const meter = turnTokenUsage();
  const start = new Date(2026, 11, 31, 23, 59).getTime();
  assert.equal(meter.liveDays, undefined);
  assert.equal(meter.observeFallback({ input: 90, output: 1 }, start), true);
  assert.deepEqual(meter.liveDays, { '2026-12-31': { input: 90, output: 1 } });
  meter.observe({ type: 'usage', input: 10, output: 1 }, start);
  const first = meter.liveDays;
  assert.equal(meter.observeFallback({ input: 900, output: 1 }, start), false);
  meter.observe({ type: 'usage', input: 10, output: 2, cacheRead: 8 }, start);
  meter.observe({ type: 'tool_result' });
  meter.observe({ type: 'tool_result' });
  meter.observe({ type: 'usage', input: 20, output: 3 }, start);
  const second = meter.liveDays;
  meter.observe({ type: 'tool_result' });
  meter.observe({ type: 'usage', input: 30, output: 4 }, start + 60000);
  assert.deepEqual(first, { '2026-12-31': { input: 10, output: 1 } });
  assert.deepEqual(second, { '2026-12-31': { input: 30, output: 5, cacheInput: 10, cacheRead: 8 } });
  assert.deepEqual(meter.liveDays, { '2026-12-31': { input: 30, output: 5, cacheInput: 10, cacheRead: 8 }, '2027-01-01': { input: 30, output: 4 } });
  assert.deepEqual(session, { tokensIn: 100, tokensOut: 7 });
  const interrupted = { tokensIn: 0, tokensOut: 0 };
  addTokenUsage(interrupted, meter.total(null, true), start + 60000);
  assert.deepEqual([interrupted.tokensIn, interrupted.tokensOut, interrupted.tokenUsagePartial], [60, 9, true]);
  addTokenUsage(session, meter.total({ inputTokens: 25, outputTokens: 8 }), start + 60000);
  assert.deepEqual([session.tokensIn, session.tokensOut], [125, 15]);
});

test('real ACP samples keep both cache spellings inside input and do not charge parallel calls twice', async () => {
  const { acpEvents } = await import('../server/acp.js');
  const { readFileSync } = await import('node:fs');
  const rows = readFileSync(new URL('./fixtures/gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
    .trim().split(/\r?\n/).map(line => JSON.parse(line).params?.update).filter(Boolean);
  const meter = turnTokenUsage();
  const actual = { tokensIn: 0, tokensOut: 0 };
  for (const event of rows.flatMap(acpEvents)) meter.observe(event);
  addTokenUsage(actual, meter.total());
  assert.deepEqual([actual.tokensIn, actual.tokensOut], [126194, 276]);
  assert.deepEqual([actual.tokensCacheInput, actual.tokensCacheRead], [126194, 82944]);
  assert.equal(actual.tokensIn - actual.tokensCacheRead, 43250);
  assert.deepEqual(Object.values(actual.tokenDays), Object.values(meter.liveDays));
});

test('one model prompt can replace its own steps, not the steps before a compression retry', () => {
  const meter = turnTokenUsage();
  const start = new Date(2026, 11, 31, 23, 59).getTime();
  meter.observe({ type: 'usage', input: 100, output: 4, cacheRead: 90 }, start);
  meter.observe({ type: 'usage', input: 100, output: 10, cacheRead: 90 }, start);
  meter.nextPrompt();
  assert.equal(meter.reported, false);
  assert.equal(meter.liveDays['2026-12-31'].input, 100);
  meter.observe({ type: 'usage', input: 70, output: 9 }, start + 60000);
  meter.nextPrompt({ inputTokens: 50, outputTokens: 4 });
  meter.observe({ type: 'usage', input: 80, output: 15, cacheRead: 90 }, start + 61000);
  assert.equal(meter.liveDays['2027-01-01'].input, 130);
  const s = { tokensIn: 0, tokensOut: 0 };
  addTokenUsage(s, meter.total({ inputTokens: 61, outputTokens: 5, cacheRead: 20 }), start + 62000);
  assert.deepEqual([s.tokensIn, s.tokensOut], [211, 19]);
  assert.deepEqual([s.tokensCacheInput, s.tokensCacheRead], [161, 110]);
  assert.equal(s.tokenDays['2027-01-01'].cacheRead, 20);
  assert.equal(s.tokenDays['2027-01-01'].cacheInput, 61);
});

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
