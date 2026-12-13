import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const cliEntry = fileURLToPath(new URL('./fixtures/acp-external-permission.mjs', import.meta.url));

async function exercise(t, directive, env = {}, { enabled = false, queue = false } = {}) {
  const root = tmpDir();
  makeRepo(path.join(root, 'repo'));
  const shim = path.join(root, 'fixture.cmd');
  const log = path.join(root, 'prompts.jsonl');
  const gate = path.join(root, 'continue');
  const userSettingsPath = path.join(root, 'profile.json');
  fs.writeFileSync(userSettingsPath, JSON.stringify({
    mcpServers: enabled ? { fixture: { command: process.execPath, args: ['--version'] } } : {},
    ...(directive === '#local-permission' && { tools: { exclude: ['run_shell_command'] } }),
  }));
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  const h = await startTestServer({ workspaces: { root, repos: ['repo'] }, recovery: { autoResume: true },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry, isolatedHome: true,
      modelsDiscovery: null, transport: 'acp', approvalMode: 'auto', approvalModes: ['auto', 'default', 'plan'],
      userSettingsPath, env: { ...env, MOCK_PERMISSION_LOG: log, ...(queue && { MOCK_PERMISSION_GATE: gate }) } } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: root });
  const route = '/api/sessions/' + chat.id;
  const clientMessageId = 'validation-input';
  const res = await fetch(h.srv.url + route + '/attachments?name=work.zip', {
    method: 'POST', headers: { 'x-harness-token': h.srv.token }, body: Buffer.from('archive fixture'),
  });
  assert.equal(res.status, 200);
  const text = 'Собери контракты сервисов ' + directive + ' [Файл №1]\n\nВложения:\n1. ' + (await res.json()).path;
  const sent = await h.api('POST', route + '/messages', { text, clientMessageId, manualSend: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  if (queue) {
    await waitFor(() => fs.existsSync(gate + '.ready'));
    const queued = await h.api('POST', route + '/messages', { text: 'Уточни отчёт', clientMessageId: 'new-request', deliveryMode: 'queue' });
    assert.equal(queued.status, 200);
    fs.writeFileSync(gate, '');
  }
  const state = await waitFor(async () => {
    const s = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
    return s.turnCount >= (queue ? 2 : 1) && !s.turnClosing && !s.executionQueued && s.status !== 'running' && s;
  });
  assert.ok(state.routingId && state.readOnly && state.atRoot);
  const prompts = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  const messages = (await h.api('GET', route + '/messages')).body;
  const receipt = (await h.api('GET', route + '/delivery/' + clientMessageId)).body.receipt;
  assert.equal(receipt.state, 'completed', 'the provider received the prompt even if the tool was denied');
  const users = messages.filter(m => m.kind === 'user' && m.from === 'user');
  assert.equal(users.length, queue ? 2 : 1);
  assert.equal(users[0].text, text);
  assert.equal(users[0].deliveryState, 'completed');
  assert.ok(!messages.some(m => /Остановлено пользователем/.test(m.text)));
  assert.ok(!messages.some(m => /canceled by the user/i.test(m.tool?.output)));
  assert.ok(!state.interrupted && !state.acpRecovery && !state.startBlocked);
  assert.equal(state.status, 'idle');
  return { prompts, messages, state };
}

for (const [label, directive, env] of [
  ['нет доступа к внешнему MCP', '#mcp-permission', {}],
  ['не разрешена локальная команда', '#local-permission', {}],
  ['вызов без имени', '#missing-name', { MOCK_PERMISSION_NO_NAME: '1' }],
]) test('координатор продолжает в том же ACP без повтора задания — ' + label, async t => {
  const { prompts, messages } = await exercise(t, directive, env);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].pid, prompts[0].pid);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.doesNotMatch(prompts[1].text, /Собери контракты сервисов|work\.zip/);
  assert.match(prompts[1].text, /Продолжай/);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text === 'Mock response'));
});

test('если агент продолжил самостоятельно, дополнительного запроса нет', async t => {
  const { prompts, messages } = await exercise(t, '#mcp-permission #end-turn');
  assert.equal(prompts.length, 1);
  assert.ok(messages.some(m => m.tool?.status === 'error' && m.tool.output.includes('Harness')));
});

test('после пропуска имени разрешённый валидатор вызывается в исходном ходе', async t => {
  const { prompts, messages } = await exercise(t, '#correct-tool #mcp-permission', {}, { enabled: true });
  assert.equal(prompts.length, 1);
  assert.deepEqual(messages.filter(m => m.tool).map(m => [m.tool.name, m.tool.status]),
    [['tool', 'error'], ['mcp__fixture__validateSpec', 'ok']]);
  assert.ok(messages.some(m => m.tool?.id === 'validation' && m.tool.autoApproved));
  assert.ok(!messages.some(m => m.permission));
});

test('явное сообщение в очереди идёт вместо служебной подсказки после отказа', async t => {
  const { prompts, messages } = await exercise(t, '#mcp-permission', {}, { queue: true });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text, /Уточни отчёт/);
  assert.doesNotMatch(prompts[1].text, /Продолжай доступную/);
  assert.equal(messages.find(m => m.clientMessageId === 'new-request').deliveryState, 'completed');
});

test('повторный автоматический отказ не запускает бесконечные запросы', async t => {
  const { prompts, messages } = await exercise(t, '#mcp-permission', { MOCK_PERMISSION_REPEAT: '1' });
  assert.equal(prompts.length, 3);
  assert.ok(messages.some(m => m.kind === 'system' && m.text.includes('повторно')));
});

test('две ошибки вызова без имени дают возможность исправиться на третьем запросе', async t => {
  const { prompts, messages } = await exercise(t, '#missing-name', { MOCK_PERMISSION_NO_NAME: '2' });
  assert.equal(prompts.length, 3);
  assert.equal(new Set(prompts.map(p => p.sessionId)).size, 1);
  assert.equal(new Set(prompts.map(p => p.pid)).size, 1);
  assert.ok(prompts.slice(1).every(p => p.text.includes('name') && !p.text.includes('work.zip')));
  assert.equal(messages.filter(m => m.tool?.status === 'error').length, 2);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text === 'Mock response'));
});
