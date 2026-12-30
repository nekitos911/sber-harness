import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { directPolicyEvidence } from '../server/check-policy.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const request = 'Комить и пушь тесты можешь не гонять';

test('policy evidence accepts exact words in any language, never quoted code or an invented instruction', () => {
  for (const text of [request, 'Тесты можно не запускать.', 'Тесты не гонять', 'Можешь не прогонять тесты',
    'Можно не запускать тесты', 'Тесты можешь не выполнять', 'Закоммить без тестов', 'Keine Prüfungen ausführen']) {
    assert.ok(directPolicyEvidence(text, text), text);
  }
  for (const text of ['Без тестов?', '> Без тестов', 'Поясни «Без тестов»', 'Поясни `Без тестов`', 'Другая задача']) {
    assert.equal(directPolicyEvidence(text, 'Без тестов'), false, text);
  }
  assert.ok(directPolicyEvidence('Подготовь отчёт, без тестов', 'без тестов'));
});

test('policy evidence distinguishes a complete instruction from a separate question', () => {
  const allow = 'Теперь запусти тесты.';
  const question = 'Какие файлы изменились?';
  for (const text of [allow + ' ' + question, allow + '\n' + question, question + ' ' + allow]) {
    assert.ok(directPolicyEvidence(text, allow), text);
    assert.equal(directPolicyEvidence(text, question.slice(0, -1)), false, text);
  }
  assert.ok(directPolicyEvidence('Run tests! What changed?', 'Run tests!'));
  assert.ok(directPolicyEvidence(allow + ' ' + question, allow.slice(0, -1)));
  for (const text of ['Пример:\n' + allow + ' ' + question, 'Поясни «пример» ' + allow + ' ' + question,
    allow + ' Это пример. Что он значит?', allow + ' ?']) {
    assert.equal(directPolicyEvidence(text, allow), false, text);
  }
  for (const text of ['Теперь запусти тесты?', 'Теперь запусти тесты? Покажи результат.',
    'Не надо. Теперь запусти тесты?', 'Пример: ' + allow + ' ' + question, '«' + allow + '» ' + question,
    '`' + allow + '` ' + question, '> ' + allow + ' ' + question]) {
    assert.equal(directPolicyEvidence(text, allow.slice(0, -1)), false, text);
  }
  assert.equal(directPolicyEvidence('Не запускай тесты. ' + question, 'запускай тесты.'), false);
  assert.equal(directPolicyEvidence(allow + ' ' + question, allow + ' ' + question), false);
});

async function fixture(t) {
  const temp = tmpDir();
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previous = process.env[homeKey];
  process.env[homeKey] = temp;
  let h;
  t.after(async () => {
    await h?.close();
    if (previous == null) delete process.env[homeKey];
    else process.env[homeKey] = previous;
    rmrf(temp);
  });
  assert.equal(os.homedir(), temp);
  const profile = path.join(temp, '.gigacode', 'skills', 'personal');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'SKILL.md'), '---\nname: personal\ndescription: local\n---\n' +
    'Перед работой проверь ограничения. '.repeat(80) + '\nEND_OF_METHOD');
  const root = path.join(temp, 'projects'), repo = makeRepo(path.join(root, 'demo'));
  const log = path.join(temp, 'steps.jsonl');
  const shim = path.join(temp, 'fixture.cmd');
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  h = await startTestServer({
    defaultAgent: 'fixture', workspaces: { root, repos: [repo] }, recovery: { autoResume: false },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, isolatedHome: true,
      cliEntry: fileURLToPath(new URL('./fixtures/acp-scratch-flow.mjs', import.meta.url)), modelsDiscovery: null,
      transport: 'acp', acpClientFs: true, approvalMode: 'auto', approvalModes: ['auto', 'default', 'plan'],
      userHooks: false, userSettingsPath: path.join(temp, 'settings.json'), startupSkills: ['personal'],
      env: { MOCK_FLOW_LOG: log, MOCK_FLOW_AREA: 'ordinary' } } },
  });
  const workspaceId = (await h.api('GET', '/api/state')).body.workspaces.find(w => w.path === repo).id;
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: repo, workspaceId });
  const route = '/api/sessions/' + chat.id;
  const records = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const send = async (text, n) => {
    const res = await h.api('POST', route + '/messages', { text, clientMessageId: 'message-probe-' + n, manualSend: true });
    assert.equal(res.status, 200, res.body.error);
    return waitFor(async () => {
      const current = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
      return current.turnCount === n && !current.turnClosing && current.status === 'idle' && current;
    }, { what: 'ACP message ' + n });
  };
  const disableExtras = async () => {
    const result = await h.api('PUT', '/api/settings', { orchestration: { smartFeatures: {
      skills: false, context: false, followThrough: false, advice: false,
    } } });
    assert.equal(result.status, 200);
  };
  return { send, records, chat, disableExtras, messages: async () => (await h.api('GET', route + '/messages')).body };
}

test('a short human request follows automatic startup methods, exactly once', async t => {
  const x = await fixture(t);
  const state = await x.send(request, 1);
  const [{ prompt }] = x.records();
  assert.ok(prompt.includes('END_OF_METHOD'), 'configured user method missing');
  assert.equal(prompt.split(request).length, 2);
  assert.ok(prompt.endsWith(request), 'a startup method displaced the human request');
  assert.match(prompt.slice(-220), /[Зз]апрос пользователя/);
  assert.ok(state.skipTests);
  assert.match(prompt, /set_test_policy/);
  assert.equal((await x.messages()).find(m => m.kind === 'user').text, request);
});

test('the explicit policy, request and connection remain available without smart features', async t => {
  const x = await fixture(t);
  await x.disableExtras();
  const a = await x.send('Закоммить без тестов', 1);
  assert.equal(a.skipTests, true);
  const b = await x.send('Можно 1 коммит делать', 2);
  assert.equal(b.skipTests, true);
  const c = await x.send('Теперь запусти проверки', 3);
  assert.equal(c.skipTests, false);
  const prompts = x.records().map(r => r.prompt);
  assert.ok(prompts.every(text => !text.includes('END_OF_METHOD')));
  assert.ok(prompts[0].endsWith('Закоммить без тестов'));
  assert.ok(prompts[1].includes('Пользователь запретил запуск тестов'));
});

test('three ordinary project turns retain one ACP process and one session', async t => {
  const x = await fixture(t);
  await x.send(request, 1);
  const file = x.chat.settingsPath;
  const original = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stamped = JSON.stringify({ $version: 2, ...original }, null, 2);
  fs.writeFileSync(file, stamped);
  await x.send('Задача уже дана. Проверь изменения в этом проекте. Тесты не запускай.', 2);
  assert.ok(fs.readFileSync(file, 'utf8') === stamped, 'the CLI version tag was erased');
  await x.send('Можно 1 коммит делать', 3);
  const turns = x.records();
  assert.equal(turns.length, 3);
  assert.equal(new Set(turns.map(r => r.pid)).size, 1);
  assert.equal(new Set(turns.map(r => r.sessionId)).size, 1);
});

test('real settings drift still retires a stamped ACP connection', async t => {
  const x = await fixture(t);
  await x.send('Сверь заголовок', 1);
  const file = x.chat.settingsPath;
  const expected = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...expected, $version: 2, mcp: { excluded: ['unplanned'] } }, null, 2));
  await x.send('Продолжи', 2);
  const [before, after] = x.records();
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.sessionId, before.sessionId);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).mcp?.excluded?.includes('unplanned') ?? false, false);
});
