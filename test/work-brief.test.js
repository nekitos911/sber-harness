import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const baseline = process.env.BRIEF_BASELINE_DIR;
const root = baseline || path.resolve(import.meta.dirname, '..');
const { makeRepo, rmrf, startTestServer, tmpDir, waitFor } = await import(pathToFileURL(path.join(root, 'test', 'helpers.js')));
const REDIS = 'Посмотри че там с редисом, кеш как то странно работает, еще в соседних сервисах глянь и поправь если надо';
const ALPHA = 'Исправляй только при подтверждённом дефекте. Не меняй TTL. Ссылка https://docs.example.invalid/cache/setup и D:\\sample\\cache.ts:42, строка `cache.set("key", value)`, identifier redisCacheV2.';
const BETA = 'В beta только исследование. Не меняй файлы beta. Смотри `src/client.ts:18`.';
const FIX = 'Уточнение для alpha. Смотри `src/redis.ts:51`, сохрани `cache.get("key")`. Не трогай миграции.';
const INPUT = [REDIS, ALPHA, BETA, 'api_key=synthetic-secret', 'Нерелевантный личный комментарий для координатора'].join('\n');

async function setup(t, transport = 'headless') {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const a = makeRepo(path.join(projects, 'alpha'));
  const b = makeRepo(path.join(projects, 'beta'));
  const shim = path.join(temp, 'gigacode-test.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=abababababababababababababababababababababababababababababababab"\n');
  const log = path.join(temp, 'argv.ndjson');
  const stateDir = path.join(temp, 'provider');
  const h = await startTestServer({
    workspaces: { root: projects, repos: [a, b] },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: path.join(root, 'scripts', transport === 'acp' ? 'mock-acp-agent.js' : 'mock-agent.js'), transport,
      settings: { agents: { allowedGrades: ['default', 'explore'], modelGrades: { default: 'Qwen-Demo-4', explore: 'Qwen-Demo-4' } } },
      env: { MOCK_AGENT_ARGV_FILE: log, MOCK_AGENT_STATE_DIR: stateDir }, approvalMode: 'default', approvalModes: ['default'], modelsDiscovery: null, freePromptTemplate: '{text}{notes}' } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { workspaces } = await state();
  const [alpha, beta] = ['alpha', 'beta'].map((name) => workspaces.find((ws) => ws.name === name));
  const open = (prompt, workspaceIds) => h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: projects, prompt, ...(workspaceIds ? { workspaceIds } : {}) });
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const messages = (id) => h.api('GET', `/api/sessions/${id}/messages`).then((res) => res.body);
  const records = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const prompt = (row) => row.argv[row.argv.indexOf('-p') + 1];
  const idle = (id) => waitFor(async () => {
    const current = (await state()).sessions.find((s) => s.id === id);
    return current.turnCount && current.status === 'idle' && !current.turnClosing && current;
  });
  return { h, alpha, beta, open, tool, messages, records, prompt, idle, state, stateDir };
}

const ref = (id, fromLine, toLine = fromLine) => ({ messageId: id, fromLine, toLine });
const mk = (id, ws, goal, sourceRefs, hypotheses = []) => ({ id, access: 'read', goal: goal + ' #done inspected', workspaceId: ws.id,
  acceptance: ['Есть наблюдения'], sourceRefs, hypotheses });
const bytes = (text) => Buffer.byteLength(text, 'utf8');

test('existing multi-worker plans may omit quoted lines on any node', async () => {
  const { bindBrief } = await import('../server/work-brief.js');
  const owner = { routingId: 'r', launcherId: 'gigacode', workRoute: { strategy: 'delegate' }, workflow: { harness: true, intent: 'implement-description' } };
  const messages = [{ id: 'm_a', kind: 'user', text: 'Не меняй TTL.' }];
  const a = { id: 'a', goal: 'Проверь кэш', acceptance: ['Есть результат'] };
  const b = { id: 'b', goal: 'Посмотри тесты', acceptance: ['Есть список'] };
  assert.deepEqual(bindBrief(owner, messages, [a, b]), [a, b]);
  const plan = bindBrief(owner, messages, [{ ...a, sourceRefs: [ref('m_a', 1)] }, b]);
  assert.match(plan[0].sourceRefs[0].digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(plan[1], b);
});

test('worker brief quotes each source range once and still validates every reference', async () => {
  const { bindBrief, workerBrief } = await import('../server/work-brief.js');
  const owner = { routingId: 'r', launcherId: 'gigacode' };
  const messages = [
    { id: 'm_a', kind: 'user', text: 'Не меняй TTL.\nНе меняй TTL.' },
    { id: 'm_b', kind: 'user', text: 'Не меняй TTL.' },
  ];
  const sourceRefs = [ref('m_a', 1), ref('m_b', 1), ref('m_a', 1), ref('m_a', 2)];
  const [node] = bindBrief(owner, messages, [{ goal: 'Проверь кэш', acceptance: [], sourceRefs }]);
  const brief = () => workerBrief(messages, node);
  assert.deepEqual(brief().match(/Сообщение .*\nНе меняй TTL\./g), [
    'Сообщение m_a, строки 1–1:\nНе меняй TTL.',
    'Сообщение m_b, строки 1–1:\nНе меняй TTL.',
    'Сообщение m_a, строки 2–2:\nНе меняй TTL.',
  ]);
  const duplicate = node.sourceRefs[2];
  assert.throws(() => workerBrief(messages, { ...node, sourceRefs: [node.sourceRefs[0], { ...duplicate, digest: '0'.repeat(64) }] }), { status: 409 });
  messages[0].text = 'Новая инструкция.\nНе меняй TTL.';
  assert.throws(brief, { status: 409 });
});

test('paired runtime: precise/direct and slash messages keep the same text and spawn count', async (t) => {
  const { open, idle, messages, records, prompt } = await setup(t);
  const exact = 'Что возвращает `redisCacheV2.get("key")`?';
  const slash = '/full-task Сохрани `cache.get("key")` и D:\\sample\\cache.ts:42';
  const sizes = [];
  for (const input of [exact, slash]) {
    const res = await open(input);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    await idle(res.body.id);
    assert.equal((await messages(res.body.id)).find((m) => m.kind === 'user').text, input);
    const runs = records().filter((r) => r.env.HARNESS_SESSION_ID === res.body.id);
    assert.equal(runs.length, 1);
    const sent = prompt(runs[0]);
    assert.ok(sent.includes(input));
    assert.doesNotMatch(sent, /briefSources|sourceRefs|Фрагменты сообщений пользователя/);
    sizes.push(bytes(sent));
  }
  assert.equal(records().length, 2);
  t.diagnostic(JSON.stringify({ baseline: !!baseline, directAndSlashSpawn: records().length, directAndSlashBytes: sizes }));
});

test('paired runtime: Redis writer receives exact scoped requirements and a correction at the matching revision', async (t) => {
  const { h, alpha, beta, open, tool, messages, records, prompt, idle, state } = await setup(t);
  const created = await open(INPUT, [alpha.id, beta.id]);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const owner = created.body.id;
  await idle(owner);
  const original = (await messages(owner)).find((m) => m.kind === 'user');
  assert.equal(original.text, INPUT);
  if (!baseline) {
    const inspect = await tool(owner, 'inspect_context', {});
    assert.deepEqual(inspect.body.briefSources, [{ messageId: original.id, turn: original.turn, lines: 5 }]);
  }
  const nodes = [
    mk('a', alpha, 'Проверь Redis и опиши подтверждённые находки', [ref(original.id, 1, 2)], ['Причина пока не подтверждена']),
    mk('b', beta, 'Обследуй соседний клиент Redis', [ref(original.id, 1), ref(original.id, 3)]),
  ];
  if (!baseline) {
    assert.equal((await tool(owner, 'submit_plan', { nodes: [{ ...nodes[0], sourceRefs: [ref('m_unknown', 1)] }] })).status, 400);
    assert.equal((await tool(owner, 'submit_plan', { nodes: [{ ...nodes[0], sourceRefs: [ref(original.id, 1, 4)] }] })).status, 409);
  }
  const plan = await tool(owner, 'submit_plan', { nodes });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const accepted = (revision) => waitFor(async () => {
    const current = (await tool(owner, 'plan_status', {})).body;
    return current?.revision === revision && current.settledAt && current;
  }, { timeout: 24000, what: 'accepted plan' });
  const first = await accepted(1);
  const sentFor = (id) => prompt(records().find((r) => r.env.HARNESS_SESSION_ID === id));
  const [a, b] = first.nodes.map((node) => sentFor(node.sessionId));
  const checks = [REDIS, 'Исправляй только при подтверждённом дефекте.', 'Не меняй TTL.', 'https://docs.example.invalid/cache/setup',
    'D:\\sample\\cache.ts:42', '`cache.set("key", value)`', 'redisCacheV2'];
  assert.equal(checks.filter((piece) => a.includes(piece)).length, baseline ? 0 : checks.length);
  assert.equal(b.includes(BETA), !baseline);
  assert.ok(!a.includes(BETA) && !b.includes(ALPHA));
  assert.doesNotMatch(a + b, /synthetic-secret|Нерелевантный личный/);
  if (!baseline) assert.match(a, /ревизия 1[\s\S]*Гипотезы для проверки \(не требования\)/);

  const correctionResponse = await h.api('POST', `/api/sessions/${owner}/messages`, { text: FIX });
  assert.equal(correctionResponse.status, 200);
  const correction = await waitFor(async () => (await messages(owner)).find((m) => m.text === FIX));
  await idle(owner);
  if (!baseline) {
    const invalid = [{ ...nodes[0], sourceRefs: [{ ...nodes[0].sourceRefs[0], digest: '0'.repeat(64) }] }, nodes[1]];
    assert.equal((await tool(owner, 'revise_plan', { revision: 1, nodes: invalid })).status, 409);
  }
  const revised = [{ ...nodes[0], goal: 'Проверь уточнённый вход #done inspected', sourceRefs: [...nodes[0].sourceRefs, ref(correction.id, 1)] }, nodes[1]];
  assert.equal((await tool(owner, 'revise_plan', { revision: 1, nodes: revised })).status, 200);
  const next = await accepted(2);
  await idle(owner);
  const a2 = sentFor(next.nodes[0].sessionId);
  assert.equal(a2.includes(FIX), !baseline);
  assert.equal(next.nodes[1].sessionId, first.nodes[1].sessionId);
  if (!baseline) assert.match(a2, /ревизия 2/);
  const children = (await state()).sessions.filter((s) => s.parentId === owner);
  const workers = records().filter((row) => children.some((s) => s.id === row.env.HARNESS_SESSION_ID));
  assert.equal(workers.length, 3);
  assert.equal(records().length, 7);
  t.diagnostic(JSON.stringify({ baseline: !!baseline, launches: records().length, workerLaunches: workers.length,
    workerBytes: [a, b, a2].map(bytes), protectedAlpha: checks.filter((p) => a.includes(p)).length, protectedBeta: Number(b.includes(BETA)), correction: Number(a2.includes(FIX)) }));
});

test('ambiguous routed assignment asks once before planning and sends no worker', async (t) => {
  const { open, idle, tool, state, records, alpha, beta, messages } = await setup(t);
  const res = await open('Разберись с кэшем.');
  const id = res.body.id;
  await idle(id);
  const first = await tool(id, 'ask', { question: 'Подтвердите сервис и критерий проверки' });
  assert.equal(first.status, 200);
  const second = await tool(id, 'ask', { question: 'Уточните ещё один критерий' });
  assert.equal(second.status, baseline ? 200 : 409);
  if (!baseline) {
    const source = (await messages(id)).find((m) => m.kind === 'user');
    const nodes = [mk('a', alpha, 'Осмотри кэш', [ref(source.id, 1)]), mk('b', beta, 'Найди потребителя', [ref(source.id, 1)])];
    const premature = await tool(id, 'submit_plan', { nodes });
    assert.equal(premature.status, 409);
    assert.match(premature.body.error, /ответ на уточнение/);
  }
  assert.equal((await state()).sessions.filter((s) => s.parentId === id).length, 0);
  assert.equal(records().length, 1);
  t.diagnostic(JSON.stringify({ baseline: !!baseline, compulsoryQuestionsAccepted: baseline ? 2 : 1, workerLaunches: 0 }));
});

test('a warm ACP chat receives a changed area or its removal once, without changing user text', { skip: !!baseline }, async t => {
  const { h, alpha, beta, idle, messages, stateDir, records } = await setup(t, 'acp');
  const res = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: alpha.path, prompt: 'Проверь заказ' });
  const owner = await idle(res.body.id);
  const external = owner.externalSessionId.replace(/[^\w-]/g, '_');
  const next = async (text, orchestration) => {
    if (orchestration) assert.equal((await h.api('PUT', '/api/settings', { orchestration })).status, 200);
    const sent = await h.api('POST', `/api/sessions/${owner.id}/messages`, { text, clientMessageId: crypto.randomUUID(), deliveryMode: 'queue' });
    assert.equal(sent.status, 200);
    await waitFor(async () => (await messages(owner.id)).some(m => m.kind === 'user' && m.text === text && m.deliveryState === 'completed'));
    return JSON.parse(fs.readFileSync(path.join(stateDir, `acp-${external}.json`), 'utf8')).history.at(-1);
  };
  const explicit = await next('Поправь фронтенд', { workAreaDefault: 'Серверная логика', workAreaByWorkspace: { [beta.id]: 'Чужая зона' } });
  assert.match(explicit, /Серверная логика/);
  assert.match(explicit, /Поправь фронтенд/);
  assert.doesNotMatch(explicit, /Чужая зона/);
  assert.doesNotMatch(await next('Проверить форму'), /Серверная логика/);
  assert.match(await next('Сверь контракт', { workAreaByWorkspace: { [alpha.id]: 'Аналитика' } }), /Аналитика/);
  const removed = await next('Проверь сценарий', { workAreaByWorkspace: { [alpha.id]: null } });
  assert.match(removed, /зон[уаы] работ/iu);
  assert.doesNotMatch(removed, /Аналитика|Серверная логика/);
  assert.doesNotMatch(await next('Посмотри результат'), /зон[уаы] работ/iu);
  assert.equal(records().length, 1);
});

test('paired ACP runtime delivers the full original in one coordinator prompt', async (t) => {
  const { h, open, alpha, beta, idle, messages, records, stateDir } = await setup(t, 'acp');
  const res = await open(INPUT, [alpha.id, beta.id]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const owner = await idle(res.body.id);
  const external = owner.externalSessionId.replace(/[^\w-]/g, '_');
  const { history } = JSON.parse(fs.readFileSync(path.join(stateDir, `acp-${external}.json`), 'utf8'));
  assert.equal(history.length, 1);
  assert.ok(history[0].includes(INPUT));
  assert.equal((await messages(owner.id)).find((m) => m.kind === 'user').text, INPUT);
  assert.equal(history[0].includes('sourceRefs'), !baseline);
  assert.equal(records().length, 1);
  t.diagnostic(JSON.stringify({ baseline: !!baseline, acpProcesses: records().length, acpPrompts: history.length, acpPromptBytes: bytes(history[0]) }));
  if (baseline) return;
  const correction = 'Посмотри, что ещё не готово, и закончи';
  const delivery = await h.api('POST', `/api/sessions/${owner.id}/messages`, {
    text: correction, clientMessageId: 'acp-remaining-work', deliveryMode: 'queue',
  });
  assert.equal(delivery.status, 200);
  await waitFor(async () => {
    const transcript = await messages(owner.id);
    return transcript.some((m) => m.kind === 'user' && m.text === correction && m.deliveryState === 'completed');
  });
  const followup = JSON.parse(fs.readFileSync(path.join(stateDir, `acp-${external}.json`), 'utf8')).history;
  assert.equal(followup.length, 2);
  assert.equal(followup[1].split(correction).length, 2);
  assert.match(followup[1], /\[harness\] Контекст хода/);
  assert.equal(records().length, 1);
});
