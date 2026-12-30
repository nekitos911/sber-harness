import assert from 'node:assert/strict';
import test from 'node:test';
import { transcriptPage } from '../server/transcript-view.js';
import { transcriptTurnEdits, transcriptTurnEditPreview, turnEditDiffReader } from '../server/turn-edits.js';
import { registerSessionRoutes } from '../server/session-routes.js';
import { editorTargets } from '../server/launchers.js';

const reader = await turnEditDiffReader();

const cwd = 'C:/sample/repo';
const message = (id, turn, fields = {}) => ({ id, turn, sessionId: 'sample', kind: 'assistant', text: '', ...fields });
const write = (id, turn, path, extra = {}) => message(id, turn, {
  kind: 'tool', tool: { id: 'tool-' + id, name: 'replace', status: 'ok', input: { file_path: path, old_string: 'one', new_string: 'two' }, ...extra },
});

test('a late page and a search window find the same earlier edits by their original history IDs', () => {
  const patch = write('patch', 2, '', {
    name: 'apply_patch', input: { patch: '*** Begin Patch\n*** Update File: src/a.js\n@@\n-old\n+new\n*** Add File: src/b.js\n+new\n*** End Patch' },
  });
  const list = [
    write('old-other-turn', 1, 'other.js'),
    write('early', 2, 'src/a.js'),
    write('metadata', 2, 'C:/sample/repo/.git/message.txt'),
    ...Array.from({ length: 155 }, (_, i) => message('middle-' + i, 2, { text: 'synthetic result' })),
    patch,
    write('repeat', 2, 'c:\\sample\\repo\\SRC\\a.js'),
    write('failed', 2, 'failed.js', { status: 'error' }),
    write('incomplete', 2, 'incomplete.js', { stillRunning: true }),
    write('unconfirmed', 2, 'unconfirmed.js', { unconfirmed: true }),
    write('wrong-kind', 2, 'wrong-kind.js', { execution: true }),
    write('exit', 2, 'exit.js', { exitCode: 1 }),
    write('path-only', 2, 'known.js', { input: { file_path: 'known.js' } }),
    ...Array.from({ length: 155 }, (_, i) => message('late-' + i, 2, { text: 'synthetic result' })),
  ];
  const tail = transcriptPage(list, { limit: 150 });
  list.push(write('newer-turn', 3, 'newer.js'));
  const around = transcriptPage(list, { limit: 100, around: 'middle-80' });
  assert.equal(around.items.at(-1).turn, 2);
  for (const window of [tail, around]) {
    assert.ok(window.items.every(row => row.kind !== 'tool'));
    const projection = transcriptTurnEdits(list, { from: window.items[0].turn, to: window.items.at(-1).turn }, cwd, reader);
    assert.deepEqual(projection.items.map(({ id, file }) => [id, file]), [
      ['early', 'src/a.js'], ['patch', 'src/a.js'], ['patch', 'src/b.js'],
      ['repeat', 'c:\\sample\\repo\\SRC\\a.js'], ['path-only', 'known.js'],
    ]);
    assert.equal(projection.items.at(-1).added, null);
    assert.ok(!JSON.stringify(projection).includes('synthetic result'));
    assert.ok(!JSON.stringify(projection).includes('old_string'));
    const unconfirmed = list.find(m => m.id === 'unconfirmed');
    assert.equal(transcriptTurnEditPreview(unconfirmed, 'unconfirmed.js', cwd, reader), null);
    assert.equal(reader.chatEditSummary(unconfirmed.tool), null);
    assert.deepEqual(transcriptTurnEditPreview(list[1], 'src/a.js', cwd, reader)?.map(line => line.kind), ['del', 'add']);
    assert.equal(transcriptTurnEditPreview(patch, 'wrong.js'), null);
  }
});

test('one multi-file tool yields each recorded snapshot and keeps the original message ID', () => {
  const tool = write('snapshots', 3, 'a.js', {
    output: '--- a.js\n+++ a.js\n-old  \n+new  \n--- b.js\n+++ b.js\n-old\n+new',
  });
  const projection = transcriptTurnEdits([tool], { from: 3, to: 3 }, cwd, reader);
  assert.deepEqual(projection.items.map(row => [row.id, row.file, row.added]), [
    ['snapshots', 'a.js', 1], ['snapshots', 'b.js', 1],
  ]);
  assert.equal(transcriptTurnEditPreview(tool, 'a.js', cwd, reader)?.at(-1).text, 'new  ');
});

test('registered GET projects bounded rows, and preview reads the indexed message in the requested chat', async () => {
  const list = [
    write('edit', 3, 'a.js'),
    write('patch', 3, 'b.js', { name: 'apply_patch',
      input: {}, output: '--- a/b.js\n+++ b/b.js\n@@ -3 +3,2 @@\n-password=beforeValue\n+password=afterValue\n+tail' }),
    write('write', 3, 'c.js', { name: 'write_file', input: { file_path: 'c.js', content: 'new' } }),
    write('scratch', 3, '.superpowers/scratch.js'),
  ];
  const routes = new Map();
  const sessions = {
    get: id => { assert.equal(id, 'sample'); return { cwd }; },
    messages: id => { assert.equal(id, 'sample'); return list; },
    messageIndex: (id, mid) => { assert.equal(id, 'sample'); return list.findIndex(m => m.id === mid); },
  };
  registerSessionRoutes({ route: (method, path, handler) => routes.set(method + ' ' + path, handler), sessions, intake: {} });
  const get = routes.get('GET /api/sessions/:id/turn-edits');
  const params = { id: 'sample' };
  sessions.get = () => ({ cwd, status: 'running', turnCount: 3 });
  assert.equal((await get({ params, query: { from: '3', to: '3' } })).items.length, 0);
  assert.equal((await get({ params, query: { from: '3', to: '3', live: '3' } })).items.length, 3);
  assert.equal((await get({ params, query: { from: '3', to: '3', live: '4' } })).items.length, 0);
  sessions.get = () => ({ cwd });
  const page = await get({ params, query: { from: '3', to: '3' } });
  assert.deepEqual(page.items.map(({ id, file, added, removed }) => [id, file, added, removed]), [
    ['edit', 'a.js', 1, 1],
    ['patch', 'b.js', 2, 1],
    ['write', 'c.js', null, null],
  ]);
  const preview = (message, file) => get({ params, query: { message, file } });
  assert.equal((await preview('edit', 'a.js')).lines?.length, 2);
  const patch = await preview('patch', 'b.js');
  assert.deepEqual(patch.lines.map(({ kind, old, new: next }) => [kind, old, next]), [
    ['hunk', null, null], ['del', 3, null], ['add', null, 3], ['add', null, 4],
  ]);
  assert.doesNotMatch(JSON.stringify(patch), /beforeValue|afterValue/);
  assert.equal((await preview('write', 'c.js')).lines, null);
  assert.equal((await preview('scratch', '.superpowers/scratch.js')).lines, null);
  await assert.rejects(() => get({ params, query: { message: 'other', file: 'a.js' } }), { status: 404 });
});

test('linked turns move the summary only after a successful edit in the continuation', () => {
  const earlier = write('earlier', 1, 'a.js');
  const list = [
    earlier, message('q', 1, { kind: 'question' }),
    message('answer', 2, { kind: 'user', from: 'user', answerTo: 'q' }),
    write('failed', 2, 'failed.js', { status: 'running' }),
  ];
  assert.deepEqual(transcriptTurnEdits(list, { from: 2, to: 2 }, cwd).items, []);
  list.push(write('later', 2, 'b.js'), { ...write('foreign', 2, 'a.js'), sessionId: 'foreign' });
  assert.deepEqual(transcriptTurnEdits(list, { from: 1, to: 2 }, cwd, reader, 2).items.map(row => row.id), ['earlier']);
  assert.deepEqual(transcriptTurnEdits(list, { from: 2, to: 2 }, cwd).items.map(row => [row.sessionId, row.id, row.turn, row.sourceTurn]),
    [['sample', 'earlier', 2, 1], ['sample', 'later', 2, 2], ['foreign', 'foreign', 2, 2]]);
  assert.deepEqual(transcriptTurnEdits(list, { from: 2, to: 2, diagnostic: '1' }, cwd).items.map(row => row.id), ['later', 'foreign']);
});

test('the projection pages by rows, including a single large tool call', () => {
  const paths = Array.from({ length: 210 }, (_, i) => 'file-' + i);
  const list = [write('batch', 1, '', { name: 'multiedit', input: { paths } })];
  const first = transcriptTurnEdits(list, { from: 1, to: 1 }, cwd);
  const second = transcriptTurnEdits(list, { from: 1, to: 1, offset: first.next }, cwd);
  const third = transcriptTurnEdits(list, { from: 1, to: 1, offset: second.next }, cwd);
  assert.deepEqual([first.items.length, second.items.length, third.items.length], [100, 100, 10]);
  assert.equal(third.next, null);
  assert.deepEqual([...first.items, ...second.items, ...third.items].map(row => row.file), paths);
});

test('a late parallel edit cannot shift a page, and a fresh snapshot includes it', async () => {
  const pending = write('early', 1, 'early.js', { status: 'running' });
  const batch = Array.from({ length: 205 }, (_, i) => write('m' + i, 1, i + '.js'));
  const list = [pending, ...batch];
  let reads = 0;
  const sessions = {
    get: () => ({ cwd, status: 'running', turnCount: 1 }),
    messages: () => { reads++; return list; },
  };
  const routes = new Map();
  registerSessionRoutes({ route: (method, path, handler) => routes.set(path, handler), sessions, intake: {} });
  const get = (offset, snapshot, id = 'sample') => routes.get('/api/sessions/:id/turn-edits')({
    params: { id }, query: { from: '1', to: '1', live: '1', offset: String(offset), snapshot },
  });
  const first = await get(0);
  assert.ok(first.snapshot);
  pending.tool.status = 'ok';
  batch[170].tool = { ...batch[170].tool, input: { file_path: 'later.js' } };
  await assert.rejects(get(100, first.snapshot, 'other'), { status: 409 });
  await assert.rejects(get(100, 'expired'), { status: 409 });
  const second = await get(first.next, first.snapshot);
  assert.equal(second.items[70].file, '170.js');
  assert.deepEqual(await get(first.next, first.snapshot), second);
  const last = await get(second.next, first.snapshot);
  assert.equal(last.next, null);
  assert.deepEqual(await get(second.next, first.snapshot), last);
  assert.equal(reads, 1);
  assert.deepEqual([...first.items, ...second.items, ...last.items].map(r => r.id), batch.map(m => m.id));
  assert.equal((await get(0)).items[0].id, 'early');
});

test('End of File is ignored for display only, including CRLF and string inputs', () => {
  const patch = '*** Begin Patch\n*** Update File: a.js\n@@\n-old\n+new\n*** End of File\n*** Add File: b.js\n+tail\n*** End Patch';
  for (const input of [patch, { patch }, { input: patch.replaceAll('\n', '\r\n') }, { patchText: patch }]) {
    const m = write('patch', 1, '', { name: 'apply_patch', input });
    assert.deepEqual(transcriptTurnEdits([m], { from: 1, to: 1 }, cwd).items.map(r => r.file), ['a.js', 'b.js']);
    assert.deepEqual(editorTargets('apply_patch', input), []);
  }
});
