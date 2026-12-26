import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createStore } from '../server/store.js';
import { createSessions, UNFINISHED_TOOL } from '../server/sessions.js';

const capture = name => fs.readFileSync(new URL('./fixtures/gigacode.' + name + '.ndjson', import.meta.url), 'utf8')
  .split(/\r?\n/).filter(line => line.startsWith('{'));
const lines = capture('subagent');

// Только чтение сохранённого вывода. Невалидный pid исключает подключение к процессу.
async function replay(t, output, { builtin = false, seed } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'native-projection-'));
  const dir = path.join(cwd, 'runs', 's_root');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'turn-1.out.ndjson'), output.join('\n') + '\n');
  const store = createStore(cwd);
  const root = { id: 's_root', kind: 'chat', agent: 'gigacode', launcherId: 'gigacode', role: 'solo', cwd,
    status: 'running', pid: -1, queue: [], turnCount: 1, title: 'test', lastActivityAt: 1 };
  store.db.sessions.push(root);
  seed?.(store, root);
  const config = { agents: { gigacode: { launcher: 'gigacode' } }, session: { revive: { attempts: 0 } },
    orchestration: { subagents: builtin ? 'builtin' : 'harness' }, recovery: { autoResume: false } };
  const sent = [];
  const sessions = createSessions({ store, config, bus: { send(msg) { sent.push(msg); } } });
  t.after(async () => { await sessions.close(); store.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  await sessions.resumeRuns();
  return { root, sent, rows: store.db.sessions, messages: id => store.messages(id) };
}

test('управляемый режим останавливает обход и сохраняет карточку и чат по дочернему потоку', async t => {
  const { root, rows, messages, sent } = await replay(t, lines.slice(0, 2));
  assert.equal(root.delegationBlocked.reason, 'builtin_child_stream');
  const call = messages(root.id).find(m => m.tool)?.tool;
  const child = rows.find(v => v.id === call.subSessionId);
  assert.ok(child.virtual && child.parentId === root.id && !child.archived);
  assert.ok(sent.some(e => e.t === 'session' && e.session.id === child.id));
  assert.equal(child.status, 'failed');
  assert.equal(call.status, 'error');
  assert.equal(messages(child.id).find(m => m.tool)?.tool.output, UNFINISHED_TOOL);
  assert.ok(messages(child.id).some(m => m.text === 'Reviewing…'));
});

test('фоновый обход без результата не запускает наблюдение и не остаётся активным', async t => {
  const { root, rows, messages } = await replay(t, capture('subagent-background'));
  assert.equal(root.delegationBlocked.reason, 'builtin_background_result');
  const call = messages(root.id).find(m => m.tool)?.tool;
  const child = rows.find(v => v.id === call.subSessionId);
  assert.ok(child.background && child.virtual && !child.backgroundFile && !child.wakeParent);
  assert.deepEqual([child.status, call.status, call.stillRunning], ['failed', 'error', false]);
});

test('разрешённый встроенный вызов сохраняет отчёт и не смешивает дочерние шаги с родительскими', async t => {
  const { root, rows, messages } = await replay(t, lines, { builtin: true });
  const call = messages(root.id).find(m => m.tool).tool;
  const child = rows.find(v => v.id === call.subSessionId);
  assert.equal(child.status, 'done');
  assert.equal(messages(child.id).find(m => m.tool).tool.output, 'no matches');
  assert.equal(messages(child.id).at(-1).text, 'APPROVED, 0 findings');
  assert.equal(messages(root.id).filter(m => m.tool).length, 1);
});

test('после восстановления шаги вложенного вызова идут в его чат и на карточку непосредственного родителя', async t => {
  const outer = 's_root~outer';
  const inner = outer + '~call_agent_1';
  const { messages, rows } = await replay(t, lines.slice(1, 3), { builtin: true, seed(store, root) {
    for (const [id, parentId, call] of [[outer, root.id, 'outer'], [inner, outer, 'call_agent_1']]) {
      store.db.sessions.push({ ...root, id, parentId, pid: null, virtual: true, role: 'subagent', nativeRootId: root.id });
      store.putMessage(parentId, { id: 'm_' + call, sessionId: parentId, turn: 1, kind: 'tool',
        tool: { name: 'agent', id: call, subSessionId: id, status: 'running' } });
    }
  } });
  assert.equal(messages(inner).find(m => m.tool).tool.output, 'no matches');
  assert.equal(messages(outer)[0].tool.progress[0], 'Reviewing…');
  assert.equal(messages('s_root')[0].tool.progress, undefined);
  assert.ok(rows.filter(v => v.virtual).every(v => v.status === 'failed'));
});

test('потерянный статус после перезапуска не оставляет ложный фоновый индикатор', async t => {
  const { messages, rows } = await replay(t, [], { seed(store, root) {
    Object.assign(root, { status: 'idle', pid: null });
    store.db.sessions.push({ ...root, id: 's_child', parentId: root.id, virtual: true, background: true, status: null });
    store.putMessage(root.id, { id: 'm_bg', sessionId: root.id, turn: 1, kind: 'tool',
      tool: { name: 'agent', id: 'bg', subSessionId: 's_child', status: 'ok', stillRunning: true } });
  } });
  assert.equal(rows[1].status, 'failed');
  assert.equal(messages('s_root')[0].tool.stillRunning, false);
  assert.equal(messages('s_root')[0].tool.status, 'error');
});

test('разрешённый фон без результата и без живого CLI не зависает', async t => {
  const { root, messages, rows } = await replay(t, capture('subagent-background'), { builtin: true });
  const call = messages(root.id).find(m => m.tool).tool;
  assert.equal(rows.find(v => v.id === call.subSessionId).status, 'failed');
  assert.equal(call.stillRunning, false);
});

async function replayBackground(t, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'background-jsonl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'agent.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const quiet = new Date(Date.now() - 60000);
  fs.utimesSync(file, quiet, quiet);
  const [call, reply] = capture('subagent-background').map(JSON.parse);
  const block = reply.message.content[0];
  block.content = block.content.replace(/output_file: .*/, () => 'output_file: ' + file);
  const { root, messages } = await replay(t, [JSON.stringify(call), JSON.stringify(reply)], { builtin: true });
  const card = messages(root.id).find(m => m.tool).tool;
  return { card, steps: messages(card.subSessionId) };
}

test('фоновый вызов без своей квитанции не становится успешным после обрыва', async t => {
  const call = capture('stream-tool')[2];
  const other = capture('slash')[2];
  const { steps } = await replayBackground(t, [call, other]);
  const tool = steps.find(m => m.tool).tool;
  assert.equal(tool.name, 'read_file');
  assert.equal(tool.status, 'error');
  assert.equal(tool.output, UNFINISHED_TOOL);
});

test('итог фонового агента не заменяет статусы его инструментов', async t => {
  const { card, steps } = await replayBackground(t, capture('slash'));
  assert.equal(card.status, 'ok');
  assert.deepEqual(steps.filter(m => m.tool).map(m => [m.tool.name, m.tool.status]), [
    ['skill', 'ok'], ['mcp__onework__sbertrack_getIssue', 'error'],
  ]);

  const withoutReceipt = capture('stream-tool').filter(line => JSON.parse(line).type !== 'user');
  const incomplete = await replayBackground(t, withoutReceipt);
  assert.equal(incomplete.card.status, 'ok');
  const read = incomplete.steps.find(m => m.tool).tool;
  assert.equal(read.status, 'error');
  assert.equal(read.output, UNFINISHED_TOOL);
});

test('фоновый ответ появляется один раз и с явным result, и после тишины файла', async t => {
  const [, answer, result] = JSON.parse(fs.readFileSync(
    new URL('./fixtures/gigacode-context-detail-headless-26.11.141.live.json', import.meta.url), 'utf8'));
  // Та же фраза в двух частях формата message.parts из фонового JSONL.
  const parts = [{ text: result.result.slice(0, 8) }, { text: result.result.slice(8) }];
  for (const events of [[answer, result], [answer], [{ type: 'assistant', message: { parts } }]]) {
    const { card, steps } = await replayBackground(t, events.map(event => JSON.stringify(event)));
    assert.equal(card.output, result.result);
    assert.deepEqual(steps.filter(m => m.kind === 'assistant').map(m => m.text), [result.result]);
  }
});

test('фоновый ответ сохраняет отдельный промежуточный текст и не скрывает ошибку', async t => {
  const [answer, result] = capture('stream-tool').slice(-2);
  const prior = capture('resume').at(-2);
  const failure = { ...JSON.parse(result), subtype: 'error', is_error: true };
  const { card, steps } = await replayBackground(t, [prior, answer, JSON.stringify(failure)]);
  assert.equal(card.status, 'error');
  assert.deepEqual(steps.filter(m => ['assistant', 'error'].includes(m.kind)).map(m => [m.kind, m.text]), [
    ['assistant', JSON.parse(prior).message.content[0].text], ['error', failure.result],
  ]);
});
