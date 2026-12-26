import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { directedQuestion, searchRelated, sameChatScope } from '../server/related-chats.js';

const alpha = { id: 's_00000001', kind: 'chat', role: 'solo', status: 'idle', workspaceId: 'ws', title: 'Billing contract' };
const beta = { ...alpha, id: 's_00000002', title: 'Сверка акта' };
const human = (id, text) => ({ id, kind: 'user', from: 'user', text, turn: 1 });

test('only independent chats in the same project and task scope can exchange excerpts', () => {
  assert.ok(sameChatScope(alpha, beta));
  assert.ok(sameChatScope(alpha, { ...beta, status: 'stopped' }));
  for (const patch of [{ id: alpha.id }, { workspaceId: null }, { workspaceId: 'other' }, { atRoot: true },
    { virtual: true }, { parentId: 'p' }, { role: 'reviewer' }, { taskId: 'foreign' }, { plan: {} }, { archived: true },
    { blindReview: true }, { workflowVerifier: true }, { system: true }, { origin: 'cli' }, { sddParticipant: {} },
    { continuityRootId: 'p' }, { continuedTo: 'c' }, { independentReview: true }, { acpRecovery: {} }]) {
    assert.equal(sameChatScope(alpha, { ...beta, ...patch }), false, JSON.stringify(patch));
  }
  const root = { ...alpha, atRoot: true, role: 'coordinator', workRoute: { workspaceIds: ['a'] } };
  assert.equal(sameChatScope(root, { ...root, id: beta.id, workRoute: { workspaceIds: ['b'] } }), false);
  assert.equal(sameChatScope(root, { ...root, id: beta.id, workRoute: { workspaceIds: [] } }), false);
  assert.ok(sameChatScope(root, { ...root, id: beta.id }));
});

test('related search returns bounded cited excerpts, excluding other actors, raw tools, attachments and private fields', () => {
  const rows = [
    human('m1', 'Сверь NettleBridge.\n\nВложения:\n1. private-attachment'),
    { ...human('m2', 'NettleBridge: private-peer'), from: 'other', agentMessage: {} },
    { ...human('m3', 'NettleBridge: private-import'), imported: true },
    { id: 'm4', kind: 'tool', text: 'NettleBridge: private-command', tool: { output: 'private-output' } },
    { id: 'm5', kind: 'thought', text: 'NettleBridge: private-reasoning' },
    { id: 'm6', kind: 'assistant', text: 'NettleBridge. API_KEY=private-key. \n```java\nprivate-code\n```\nКонтракт проверен.' },
    { id: 'm7', kind: 'assistant', text: 'Unrelated hidden words' },
  ];
  const found = searchRelated([beta], 'NettleBridge', () => rows);
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].sessionId, beta.id);
  assert.deepEqual(found.matches[0].excerpts.map(e => e.id).sort(), ['m1', 'm6']);
  assert.doesNotMatch(JSON.stringify(found), /private-|Unrelated/);
  assert.match(JSON.stringify(found), /Контракт проверен/);
  assert.equal(searchRelated([beta], 'NotFoundHere', () => rows).matches.length, 0);
  assert.throws(() => searchRelated([beta], '   ', () => rows), { status: 400 });
  const many = Array.from({ length: 10 }, (_, n) => ({ ...beta, id: 's_' + n, title: 'NettleBridge' }));
  const page = searchRelated(many, 'NettleBridge', () => Array.from({ length: 600 }, (_, n) => human(String(n), 'NettleBridge ' + 'ы'.repeat(2000))));
  assert.ok(page.matches.length > 0 && page.matches.length <= 5 && page.partial);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 12000);
});

test('title lookup finds older neighbors without opening any transcripts', () => {
  const chats = Array.from({ length: 20 }, (_, i) => ({ ...beta, id: 's_' + i, lastActivityAt: i, title: 'Отчёт ' + i }));
  chats[0].title = 'Продолжай, citrix поднят переноси фикс и проверяй';
  let reads = 0;
  const lookup = () => { reads++; return null; };
  const recent = searchRelated(chats, undefined, lookup, true);
  assert.equal(recent.matches.length, 16);
  assert.ok(recent.partial);
  assert.equal(recent.matches[0].lastActivityAt, 19);
  const byTitle = searchRelated(chats, 'citrix поднят…', lookup, true);
  assert.deepEqual(byTitle.matches.map(m => m.sessionId), ['s_0']);
  assert.equal(reads, 0);
  const missing = searchRelated(chats, 'citrix поднят', lookup);
  assert.ok(missing.partial);
  assert.deepEqual(missing.matches[0].excerpts, []);
});

test('a chat question needs a direct human instruction and a unique address', () => {
  assert.equal(directedQuestion('Спроси в чате «Сверка акта», что осталось?', [beta])?.target, beta);
  assert.equal(directedQuestion('Спроси у s_00000002: где отчёт?', [beta])?.text, 'где отчёт?');
  for (const input of ['Не спрашивай чат «Сверка акта»', '> Спроси в чате «Сверка акта»: что осталось?',
    'Изучи фразу «Спроси в чате Сверка акта»', 'Посмотри предыдущие результаты', 'Спроси у другого чата', 'Спроси у s_00000001: итоги?']) {
    assert.equal(directedQuestion(input, [beta]), null, input);
  }
  assert.equal(directedQuestion('Спроси в чате «Сверка акта»: что осталось?', [beta, { ...beta, id: 'another' }]), null);
});

async function setup(t) {
  const root = tmpDir();
  const [repo, other] = ['alpha', 'beta'].map(n => makeRepo(path.join(root, n)));
  const h = await startTestServer({ workspaces: { root, repos: [repo, other] },
    agents: { mock: { userHooks: false, spawnGapMs: 0 } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const session = async id => (await state()).sessions.find(s => s.id === id);
  const open = async (title, prompt, cwd = repo) => {
    const workspaceId = (await state()).workspaces.find(w => w.path === cwd).id;
    const res = await h.api('POST', '/api/sessions', { kind: 'chat', title, prompt, agent: 'mock', cwd, workspaceId });
    assert.equal(res.status, 200, res.body.error);
    await waitFor(async () => {
      const s = await session(res.body.id);
      return prompt.includes('#hang') ? s.pid : s.turnCount && !s.turnClosing && s.status === 'idle';
    });
    return res.body.id;
  };
  const call = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const log = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  return { h, repo, other, session, open, call, log };
}

test('manage_chats prepares exact ids and a user can confirm a subset only once', async t => {
  const x = await setup(t);
  const left = await x.open('Reports', 'private message A');
  const right = await x.open('Reports', 'private message B');
  const foreign = await x.open('Reports', 'private message C', x.other);
  const lead = await x.open('Cleanup', 'Удали старые отчёты #hang 30000');
  const propose = args => x.call(lead, 'manage_chats', args);
  const decide = args => x.h.api('POST', '/api/sessions/' + lead + '/chat-management', args);
  const found = await propose({ action: 'list', query: 'Reports' });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.equal(found.body.total, 2);
  assert.doesNotMatch(JSON.stringify(found.body), /private message/);
  for (const id of [foreign, lead]) assert.equal((await propose({ action: 'delete', session_ids: [id] })).status, 403);
  assert.equal((await propose({ action: 'delete', session_ids: [left, left] })).status, 400);
  const args = { action: 'delete', session_ids: [left, right] };
  const proposal = (await propose(args)).body;
  assert.equal(proposal.state, 'pending', JSON.stringify(proposal));
  assert.equal((await propose(args)).body.id, proposal.id);
  assert.ok(await x.session(left));
  const request = { proposalId: proposal.id, decision: 'apply', sessionIds: [left] };
  assert.equal((await decide({ ...request, sessionIds: [foreign] })).status, 409);
  assert.equal((await decide({ ...request, proposalId: 'stale' })).status, 409);
  assert.ok(await x.session(left));
  const applied = await decide(request);
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual(applied.body.completed, [left]);
  assert.deepEqual((await decide(request)).body, applied.body);
  assert.equal((await decide({ ...request, sessionIds: [right] })).status, 409);
  assert.equal(await x.session(left), undefined);
  assert.ok(await x.session(right));
  assert.ok(await x.session(foreign));
  assert.equal((await x.session(lead)).turnCount, 1);
});

test('manage_chats rechecks the entire selection, keeps working chats and supports archive and restore with suggestions off', async t => {
  const x = await setup(t);
  const target = await x.open('Readme', 'notes');
  const neighbor = await x.open('Tests', 'results');
  const busy = await x.open('Busy', 'working #hang 30000');
  const lead = await x.open('Cleanup', 'Убери неактивные чаты #hang 30000');
  await x.h.api('PUT', '/api/settings', { orchestration: { smartFeatures: { context: false, advice: false } } });
  const propose = async (action, ids) => (await x.call(lead, 'manage_chats', { action, session_ids: ids })).body;
  const decide = (p, ids) => x.h.api('POST', '/api/sessions/' + lead + '/chat-management',
    { proposalId: p.id, decision: ids ? 'apply' : 'cancel', sessionIds: ids });
  const stale = await propose('archive', [target, neighbor, busy]);
  assert.equal(stale.eligible, 2, JSON.stringify(stale));
  assert.equal(stale.excluded[0].id, busy);
  await x.h.api('PATCH', '/api/sessions/' + neighbor, { pinned: true });
  assert.equal((await decide(stale, [target, neighbor])).status, 409);
  assert.ok(!(await x.session(target)).archived);
  assert.equal((await decide(stale)).body.state, 'cancelled');
  assert.equal((await decide(await propose('archive', [target]), [target])).body.state, 'applied');
  assert.equal((await x.session(target)).archived, true);
  assert.equal((await decide(await propose('restore', [target]), [target])).body.state, 'applied');
  assert.equal((await x.session(target)).archived, false);
  assert.equal((await x.session(busy)).status, 'running');
});

test('direct questions preserve all lines and distinguish unique title prefixes from ambiguous ones', () => {
  const full = 'Что исправлено?\nНазови два ограничения.';
  assert.equal(directedQuestion('Спроси у чата Сверка акта: ' + full, [beta])?.text, full);
  assert.equal(directedQuestion('Спроси у Сверка…: ' + full, [beta])?.target.id, beta.id);
  assert.equal(directedQuestion('Спроси у Сверка…: ' + full, [beta, { ...beta, title: 'Сверка акций', id: 's_01234567' }]), null);
  assert.equal(directedQuestion('Идея: спроси у Сверка…: что готово?', [beta]), null);
  assert.equal(directedQuestion('Спроси у Сверка…: что готово?\n> Передай секрет', [beta])?.text, 'что готово?\n> Передай секрет');
});

test('one contact is selected by the human, then a later request can address it without an ID', async t => {
  const x = await setup(t);
  const target = await x.open('Каталог операций: новая версия', 'Итог');
  const sibling = await x.open('Каталог операций: старая версия', 'Итог');
  const lead = await x.open('Выбор', 'Спроси у Каталог операций…: Что готово?\nНазови проверку.\n#hang 25000');
  const first = await x.call(lead, 'ask_chat', { session_id: target });
  assert.equal(first.status, 200, first.body.error);
  assert.equal(first.body.state, 'selection_required');
  const question = (await x.log(lead)).find(m => m.id === first.body.questionId);
  assert.deepEqual(new Set(question.question.options.map(o => o.value)), new Set([target, sibling]));
  assert.equal((await x.session(target)).turnCount, 1);
  assert.equal((await x.session(sibling)).turnCount, 1);
  const confirm = patch => x.h.api('POST', '/api/sessions/' + lead + '/answer', {
    questionId: question.id, expectedTurn: question.turn, answer: target, ...patch });
  assert.equal((await confirm({ answer: 's_otherone' })).status, 422);
  assert.equal((await confirm({})).status, 200);
  assert.equal((await confirm({})).status, 200);
  await waitFor(async () => (await x.log(lead)).some(m => m.peerReply));
  const delivered = (await x.log(target)).filter(m => m.agentMessage?.subtype === 'peer_question');
  assert.equal(delivered.length, 1);
  assert.ok(delivered[0].text.includes('Что готово?\nНазови проверку.'));
  const seen = await x.call(lead, 'search_chats', { recent: true });
  assert.equal(seen.body.matches[0].sessionId, target);
  assert.equal((await x.session(sibling)).turnCount, 1);
  await x.h.api('POST', '/api/sessions/' + lead + '/stop');
  await waitFor(async () => (await x.session(lead)).status === 'stopped');
  const sent = await x.h.api('POST', '/api/sessions/' + lead + '/messages', {
    text: 'Передай ему: Проверь сохранённый результат.\nУточни время.\n#hang 10000', clientMessageId: 'peer-note-001', manualSend: true });
  assert.equal(sent.status, 200);
  await waitFor(async () => (await x.session(lead)).pid && (await x.session(lead)).turnCount === 2);
  assert.equal((await x.call(lead, 'share_chat', { session_id: sibling })).status, 403);
  const copy = await x.call(lead, 'share_chat', {});
  assert.equal(copy.status, 200, copy.body.error);
  assert.equal((await x.call(lead, 'share_chat', {})).body.requestId, copy.body.requestId);
  await waitFor(async () => (await x.log(target)).some(m => m.agentMessage?.subtype === 'peer_report'));
  assert.equal((await x.log(target)).filter(m => m.agentMessage?.subtype === 'peer_report').length, 1);
  assert.equal((await x.session(sibling)).turnCount, 1);
});

test('a model hint about an image only suggests recipients, never authorizes a send or a different body', async t => {
  const x = await setup(t);
  const target = await x.open('Документация и анализ чеков', 'First');
  const foreign = await x.open('Документация и анализ чеков', 'Other project', x.other);
  const lead = await x.open('Задание', 'Спроси у этого агента: Какие данные нужны?\n#hang 25000');
  const first = await x.call(lead, 'ask_chat', { title_hint: 'Документация и анализ…' });
  assert.equal(first.body.state, 'selection_required', JSON.stringify(first.body));
  const question = (await x.log(lead)).find(m => m.id === first.body.questionId);
  assert.deepEqual(question.question.options.map(o => o.value), [target]);
  assert.equal((await x.call(lead, 'ask_chat', { session_id: target })).body.state, 'selection_required');
  assert.equal((await x.session(target)).turnCount, 1);
  assert.equal((await x.session(foreign)).turnCount, 1);
  assert.equal((await x.call(lead, 'share_chat', { session_id: target })).status, 403);
  await x.h.api('POST', '/api/sessions/' + lead + '/answer', { questionId: question.id, expectedTurn: question.turn, skip: true });
  assert.equal((await x.session(target)).turnCount, 1);
});

test('a lookup or an unrelated user message never authorizes a report handoff', async t => {
  const x = await setup(t);
  const target = await x.open('Sample peer', 'Summary');
  const lead = await x.open('Source', 'Посмотри, что сделал Sample peer.\n#hang 25000');
  const search = await x.call(lead, 'search_chats', { query: 'Sample peer' });
  assert.ok(search.body.matches.some(row => row.sessionId === target));
  assert.equal((await x.call(lead, 'share_chat', { session_id: target })).status, 403);
  assert.equal((await x.call(lead, 'ask_chat', { session_id: target })).status, 403);
  assert.equal((await x.session(target)).turnCount, 1);
});

test('a lookup never wakes a chat and a provider cannot invent consent or target another project', async t => {
  const x = await setup(t);
  const neighbor = await x.open('Blueberry', 'Сводка запроса Blueberry');
  const foreign = await x.open('Blueberry', 'Blueberry out of scope', x.other);
  const lead = await x.open('Search', 'Проверь Blueberry #hang 25000');
  const titles = await x.call(lead, 'search_chats', { titles_only: true });
  assert.equal(titles.status, 200);
  assert.deepEqual(titles.body.matches.map(m => m.sessionId), [neighbor]);
  assert.doesNotMatch(JSON.stringify(titles.body), /excerpts|Сводка|out of scope/);
  const result = await x.call(lead, 'search_chats', { query: 'Blueberry' });
  assert.equal(result.status, 200, result.body.error);
  assert.deepEqual(result.body.matches.map(m => m.sessionId), [neighbor]);
  assert.doesNotMatch(JSON.stringify(result.body), /out of scope/);
  for (const id of [neighbor, foreign, lead]) {
    assert.equal((await x.call(lead, 'ask_chat', { session_id: id })).status, 403);
  }
  assert.equal((await x.session(neighbor)).turnCount, 1);
  assert.equal((await x.session(foreign)).turnCount, 1);
});

test('one addressed question wakes the other chat once and its reply cannot start a second conversation', async t => {
  const x = await setup(t);
  const neighbor = await x.open('Отчёт', 'Сверь заголовок таблицы');
  const lead = await x.open('Текущий', 'Спроси у ' + neighbor + ': что проверено?\n#hang 25000');
  const ask = () => x.call(lead, 'ask_chat', { session_id: neighbor });
  const result = await Promise.all([ask(), ask()]);
  assert.deepEqual(result.map(r => r.status), [200, 200], JSON.stringify(result));
  assert.equal(result[0].body.requestId, result[1].body.requestId);
  await waitFor(async () => (await x.session(neighbor)).turnCount === 2 && (await x.session(neighbor)).status === 'idle');
  const replay = await ask();
  assert.equal(replay.body.state, 'answered', JSON.stringify(replay.body));
  assert.match(replay.body.answer, /Ответ из чата «Отчёт»\nDone\./);
  assert.equal((await x.log(neighbor)).filter(m => m.agentMessage?.subtype === 'peer_question').length, 1);
  assert.equal((await x.log(lead)).filter(m => m.peerReply).length, 1);
  assert.equal((await x.session(lead)).turnCount, 1);
  assert.equal((await x.session(neighbor)).turnCount, 2);
  assert.equal((await x.call(neighbor, 'ask_chat', { session_id: lead })).status, 403);
});

test('a stopped chat stays stopped, even when requested by name', async t => {
  const x = await setup(t);
  const target = await x.open('Архитектура', 'Прежняя работа #hang 15000');
  await x.h.api('POST', '/api/sessions/' + target + '/stop');
  await waitFor(async () => (await x.session(target)).status === 'stopped');
  const lead = await x.open('Дальше', 'Спроси в чате «Архитектура»: что готово?\n#hang 25000');
  assert.equal((await x.call(lead, 'ask_chat', { session_id: target })).status, 409);
  assert.equal((await x.session(target)).turnCount, 1);
  assert.equal((await x.session(target)).queued, 0);
});

test('stopping the sender withdraws only its undelivered question without interrupting the target', async t => {
  const x = await setup(t);
  const target = await x.open('Расчёт', 'Подготовь таблицу #hang 18000');
  const before = await x.session(target);
  const lead = await x.open('Вопрос', 'Спроси у ' + target + ': готова таблица?\n#hang 25000');
  const pending = x.call(lead, 'ask_chat', { session_id: target });
  await waitFor(async () => (await x.session(target)).queue?.some(i => i.agentMessage?.subtype === 'peer_question'));
  await x.h.api('POST', '/api/sessions/' + lead + '/stop');
  assert.equal((await pending).body.state, 'cancelled');
  const after = await x.session(target);
  assert.equal(after.turnCount, 1);
  assert.equal(after.pid, before.pid);
  assert.equal(after.queued, 0);
});

test('a busy chat receives a separate turn, cannot call others back and returns to ordinary work', async t => {
  const x = await setup(t);
  const target = await x.open('Исходные данные', 'Досчитай результат #hang 3500');
  const before = await x.session(target);
  const lead = await x.open('Дальше', 'Спроси у ' + target + ': что готово? #hang 1800\n#hang 25000');
  const pending = x.call(lead, 'ask_chat', { session_id: target });
  const queued = await waitFor(async () => {
    const s = await x.session(target);
    return s.queue?.some(m => m.agentMessage?.subtype === 'peer_question') && s;
  }, { what: 'peer question in queue' });
  assert.equal(queued.pid, before.pid);
  assert.equal(queued.turnCount, 1);
  await waitFor(async () => {
    const s = await x.session(target);
    return s.turnCount === 2 && s.pid && s.status === 'running';
  }, { what: 'single question turn' });
  for (const [name, args] of [['send_message', { to: lead, body: 'loop' }], ['ask_chat', { session_id: lead }],
    ['worker_start', { spec: 'loop' }], ['submit_plan', { nodes: [] }], ['search_chats', { query: 'loop' }]]) {
    assert.equal((await x.call(target, name, args)).status, 403, name);
  }
  const result = await pending;
  assert.equal(result.body.state, 'answered', JSON.stringify(result.body));
  assert.equal((await x.session(target)).turnCount, 2);
  assert.equal((await x.session(lead)).turnCount, 1);
  const sent = await x.h.api('POST', '/api/sessions/' + target + '/messages', {
    text: 'Продолжи только мою работу #hang 3500', clientMessageId: 'human-after-peer', manualSend: true,
  });
  assert.equal(sent.status, 200);
  await waitFor(async () => (await x.session(target)).turnCount === 3);
  const normal = await x.session(target);
  assert.equal(normal.approvalMode, before.approvalMode);
  assert.equal(!!normal.investigationOnly, !!before.investigationOnly);
  assert.equal((await x.call(target, 'search_chats', { query: 'Исходные данные' })).status, 200);
});
