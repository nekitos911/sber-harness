import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { TURN_BRIEF_BYTES, turnWorkBrief } from '../server/work-brief.js';

const request = 'Посмотри задачу, сделай что надо, там вроде часть уже реализована';
const marker = '[harness] Контекст хода';
const contextual = [
  'Доделай там всё оставшееся',
  'Поправь задачу, там СА обновили',
  'Посмотри, что ещё не готово, и закончи',
  'Продлжи, додлеай там всё оставшеся',
  'Попрвь задчу, там СА обновили',
  'Посмтри, что еше не готво, и закнчи',
];

test('факты и подсказка хода ограничены бюджетом и областью чата', () => {
  const session = { id: 's_current', taskId: 'bound', cwd: '/fixture/current' };
  const db = {
    tasks: [
      { id: 'other', description: 'Чужой контекст' },
      { id: 'bound', title: 'Кеш', description: 'TTL сохраняется. ' + 'Описание '.repeat(4000),
        documentSources: [{ kind: 'sa', path: 'docs/sa.md', status: 'read' }] },
    ],
    orchestrationPlans: { plan: { owner: session.id, nodes: [{ state: 'accepted', goal: 'Доработка поиска' }] } },
    workRuns: { active: { id: 'active', owner: session.id, revision: 3 } },
    nativeWorkflows: { [session.id]: { coverage: { requirements: [{ criterion: 'Сохранять TTL' }] },
      issues: { ttl: { key: 'ttl-check', state: 'open' }, old: { key: 'old-closed', state: 'resolved' } } } },
    workspaces: [],
  };
  const messages = [
    { turn: 1, kind: 'question', question: { answeredBy: 'user', text: 'Какой формат?', answer: 'JSON' } },
    { turn: 1, kind: 'tool', tool: { status: 'ok', name: 'write_file', input: { file_path: 'src/cache.ts' } } },
    { turn: 1, kind: 'tool', tool: { status: 'error', name: 'write_file', input: { file_path: 'failed.ts' } } },
    { turn: 1, kind: 'tool', tool: { status: 'ok', name: 'write_file', input: { file_path: '../other/outside.ts' } } },
    { turn: 1, kind: 'question', imported: true, question: { answeredBy: 'user', text: 'Чужой чат?', answer: 'Не переносить' } },
    { turn: 2, kind: 'tool', tool: { status: 'ok', name: 'write_file', input: { file_path: 'current.ts' } } },
  ];
  session.routingId = 'active';
  const item = { from: 'user', text: request };
  for (const text of contextual) {
    const raw = { ...item, text };
    const actual = turnWorkBrief(session, [raw], db, messages, 2);
    assert.ok(actual.startsWith(marker), text);
    assert.equal(raw.text, text);
  }
  const brief = turnWorkBrief(session, [item], db, messages, 2);
  assert.ok(Buffer.byteLength(brief) <= TURN_BRIEF_BYTES);
  for (const fact of ['TTL сохраняется', 'docs/sa.md', 'Доработка поиска', 'Сохранять TTL', 'Какой формат? → JSON', 'src/cache.ts', 'ttl-check', 'WorkRun:']) {
    assert.ok(brief.includes(fact), fact);
  }
  for (const absent of [request, 'Чужой контекст', 'failed.ts', 'current.ts', 'old-closed', 'outside.ts', 'Чужой чат?']) assert.ok(!brief.includes(absent), absent);
  for (const fields of [{ cut: true }, { answerTo: 'm_question' }, { from: 'harness' }]) {
    assert.equal(turnWorkBrief(session, [{ ...item, ...fields }], db, messages, 2), '');
  }
  for (const text of ['/full-task T-1', 'npm test', 'Что уже сделано?', 'Что осталось?', 'Что ещё не готово?',
    'Посмотри, что ещё не готово?', 'Как дела?', 'Не доделывай задачу', 'Поправь задачу?',
    'Доделаю там всё оставшееся', 'Продолжил работу', 'Посмотри пример «что осталось, и закончи»',
    'Исправь опечатку в README.md:2.']) {
    assert.equal(turnWorkBrief(session, [{ ...item, text }], db, messages, 2), '', text);
  }
});

test('HTTP доставляет исходник отдельно от фактического промпта первого, продолженного и выбранного хода', async (t) => {
  const temp = tmpDir('turn-brief-');
  const repo = makeRepo(path.join(temp, 'projects', 'cache'));
  const log = path.join(temp, 'argv.ndjson');
  const h = await startTestServer({
    workspaces: { root: path.dirname(repo), repos: [repo] },
    agents: { mock: { env: { MOCK_AGENT_ARGV_FILE: log } } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const { workspaces } = (await h.api('GET', '/api/state')).body;
  const root = workspaces.find((ws) => ws.kind === 'root');
  const workspace = workspaces.find((ws) => ws.path === repo);
  const create = (fields) => h.api('POST', '/api/sessions', { kind: 'chat', ...fields });
  const messages = (id) => h.api('GET', `/api/sessions/${id}/messages`).then(({ body }) => body);
  const owner = (await create({ cwd: repo, workspaceId: workspace.id })).body;
  const task = (await h.api('POST', '/api/tasks', { title: 'Настроить кеш', description: 'Сохранить текущий TTL', workspaceId: workspace.id })).body;
  assert.equal((await h.api('POST', `/api/tasks/${task.id}/assign`, { sessionId: owner.id })).status, 200);
  const send = (id, text, clientMessageId) => h.api('POST', `/api/sessions/${id}/messages`, { text, clientMessageId });
  const observe = async (id, original, { markerExpected = true } = {}) => {
    const observed = await waitFor(async () => {
      const state = (await h.api('GET', '/api/state')).body;
      const chat = state.sessions.find((session) => session.id === id);
      if (!chat || chat.status === 'running') return null;
      const transcript = await messages(id);
      const record = transcript.find((message) => message.kind === 'user' && message.text === original);
      if (!record?.runInfo || !fs.existsSync(log)) return null;
      const matches = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
        .map(({ argv }) => argv[argv.indexOf('-p') + 1]).filter((prompt) => prompt?.includes(original));
      if (matches.length) assert.equal(matches.length, 1, 'один вызов с исходным поручением');
      return matches[0];
    }, { what: 'исходник в истории и доставка mock CLI' });
    assert.equal(observed.split(original).length, 2);
    assert.equal(observed.includes(marker), markerExpected, observed);
    return observed;
  };
  const first = contextual[1] + '. Сохрани записи.';
  assert.equal((await send(owner.id, first, 'brief-first')).status, 200);
  const firstPrompt = await observe(owner.id, first);
  assert.match(firstPrompt, /Сохранить текущий TTL/);
  assert.match(firstPrompt, /что уже выполнено/);

  const precise = 'Исправь опечатку в README.md:2, замени line на строка.';
  assert.equal((await send(owner.id, precise, 'brief-precise')).status, 200);
  await observe(owner.id, precise, { markerExpected: false });

  const draft = (await create({ cwd: root.path, workspaceId: root.id })).body;
  const uploaded = await fetch(h.srv.url + `/api/sessions/${draft.id}/attachments?name=criteria.md`, {
    method: 'POST', headers: { 'x-harness-token': h.srv.token, 'content-type': 'text/markdown' }, body: 'Критерий из файла',
  });
  assert.equal(uploaded.status, 200);
  const { path: file } = await uploaded.json();
  const continued = contextual[3] + '\n\nВложения:\n1. ' + file;
  const selection = await send(draft.id, continued, 'brief-select');
  assert.equal(selection.body.routingStatus, 'selection_required');
  const chosen = await send(draft.id, owner.id, 'brief-answer');
  assert.equal(chosen.body.sessionId, owner.id);
  const resumedPrompt = await observe(owner.id, continued);
  assert.match(resumedPrompt, /Копии вложений в этом чате/);
  assert.match(resumedPrompt, /Сохранить текущий TTL/);
  assert.ok(!(await messages(owner.id)).some((message) => message.kind === 'user' && message.text === owner.id));

  const simple = 'Что осталось?';
  const question = await create({ cwd: root.path, prompt: simple });
  assert.equal(question.body.workRoute.strategy, 'direct');
  await observe(question.body.id, simple, { markerExpected: false });
  const hello = await create({ cwd: root.path, prompt: 'Привет!' });
  assert.equal(hello.body.workRoute.strategy, 'direct');
  await observe(hello.body.id, 'Привет!', { markerExpected: false });
  const complex = ['Обнови правила кеша.', '- Сохрани TTL.', '- Проверь значения ключей.', '- Учти каталог.', '- Проверь карточку.'].join('\n');
  const multi = await create({ cwd: repo, prompt: complex });
  assert.equal(multi.status, 200);
  await observe(multi.body.id, complex);

  const noBinding = contextual[2];
  const home = await h.api('POST', '/api/handoff', { input: noBinding });
  assert.equal(home.body.routing.state, 'selection_required');
  assert.equal(home.body.session.turnCount, 0);

  const localNotes = '  Сначала прочитай код  ';
  const localHome = await h.api('POST', '/api/handoff', { input: noBinding, notes: localNotes, workspaceId: workspace.id });
  assert.equal(localHome.status, 200);
  const localPrompt = await observe(localHome.body.session.id, noBinding + '\n\n' + localNotes);
  assert.match(localPrompt, /inspect_context/);
  assert.match(localPrompt, /до подтверждения/iu);
  assert.ok(!localPrompt.includes('Сохранить текущий TTL'));
});
