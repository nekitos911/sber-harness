import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createStore } from '../server/store.js';

test('a journal left behind by interrupted compaction cannot roll a transcript back', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journal = path.join(dir, 'transcripts', 's.jsonl');
  let store = createStore(dir);
  store.putMessage('s', { id: 'm', text: 'first' });
  store.flush();
  store.putMessage('s', { id: 'm', text: 'intermediate' });
  await new Promise((resolve) => setTimeout(resolve, 450));
  const stale = fs.readFileSync(journal);
  store.putMessage('s', { id: 'm', text: 'final' });
  store.close();
  fs.writeFileSync(journal, stale);
  store = createStore(dir);
  try { assert.deepEqual(store.messages('s'), [{ id: 'm', text: 'final' }]); }
  finally { store.close(); }
});

test('legacy transcript and journal preserve order through interrupted format upgrade', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-legacy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcripts = path.join(dir, 'transcripts');
  fs.mkdirSync(transcripts);
  fs.writeFileSync(path.join(transcripts, 's.json'), '[{"id":"a","text":"old"}]');
  const journal = path.join(transcripts, 's.jsonl');
  const oldLines = '{"id":"a","text":"new"}\n{"id":"b","text":"second"}\n';
  fs.writeFileSync(journal, oldLines);
  let store = createStore(dir);
  try {
    assert.deepEqual(store.messages('s').map((m) => m.text), ['new', 'second']);
    store.putMessage('s', { id: 'a', text: 'final' });
  } finally { store.close(); }
  fs.writeFileSync(journal, oldLines);
  store = createStore(dir);
  try { assert.deepEqual(store.messages('s'), [{ id: 'a', text: 'final' }, { id: 'b', text: 'second' }]); }
  finally { store.close(); }
});
