import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createAcp } from '../server/acp.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('ordinary GigaCode prompts get the same access-based MCP guidance on new and warm turns', async t => {
  const cwd = tmpDir();
  const stateDir = path.join(cwd, 'mock-state');
  const command = path.join(cwd, 'fixture.cmd');
  fs.writeFileSync(command, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const fixture = fileURLToPath(new URL('../scripts/mock-acp-agent.js', import.meta.url));
  const profile = name => ({ launcher: 'gigacode', command, node: process.execPath, cliEntry: fixture, transport: 'acp',
    approvalMode: 'default', modelsDiscovery: null, mcpExclude: ['masked'], env: { MOCK_AGENT_STATE_DIR: stateDir },
    settings: { mcpServers: { [name]: { command: 'inert-fixture', args: ['PRIVATE_FIXTURE_ARGUMENT'] },
      masked: { command: 'inert-fixture' } } } });
  const h = await startTestServer({ workspaces: { repos: [cwd] }, agents: {
    fixtureA: profile('amber'), fixtureB: profile('reed'), fixtureBlocked: { ...profile('reed'), mcpExclude: ['reed', 'masked'] },
  } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const chat = id => h.api('GET', '/api/state').then(({ body }) => body.sessions.find(row => row.id === id));
  const open = async (agent, text) => {
    const result = await h.api('POST', '/api/sessions', { kind: 'chat', agent, cwd, prompt: text });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.id;
  };
  const prompt = async (id, index) => waitFor(async () => {
    const current = await chat(id);
    if (!current?.externalSessionId || current.status !== 'idle') return;
    const file = path.join(stateDir, 'acp-' + current.externalSessionId + '.json');
    return JSON.parse(fs.readFileSync(file, 'utf8')).history[index];
  }, { what: 'fixture provider prompt' });
  const send = async (id, text) => {
    const response = await h.api('POST', '/api/sessions/' + id + '/messages', { text });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  };

  const instruction = /\[harness\] При необходимости ищи доступные MCP через tool_search.*област[^\n]*/;
  const id = await open('fixtureA', 'Пружина и два деления.');
  const first = await prompt(id, 0);
  assert.match(first, instruction);
  assert.match(first, /Если других дел нет, закончи ход и дождись уведомления/);
  assert.equal((await chat(id)).lastAcpPayload.omittedHintBytes, 0);
  assert.doesNotMatch(first, /amber|reed|masked|PRIVATE_FIXTURE_ARGUMENT/);
  const hint = first.match(instruction)[0];
  const externalId = (await chat(id)).externalSessionId;
  for (const [index, text] of ['Теперь ласточка.', 'Спасибо!', 'продолжай'].entries()) {
    await send(id, text);
    const warm = await prompt(id, index + 1);
    assert.equal(warm.match(instruction)?.[0], hint, text);
    assert.equal(warm.split(hint).length, 2, 'one short instruction per turn');
    assert.match(warm, /check_in\(\{\}\).*run_shell_command.*is_background:true.*код выхода/);
    assert.doesNotMatch(warm, /Если других дел нет, закончи ход и дождись уведомления/);
    assert.doesNotMatch(warm, /amber|reed|masked|PRIVATE_FIXTURE_ARGUMENT/);
    assert.ok((await chat(id)).lastAcpPayload.omittedHintBytes > 0);
  }
  assert.equal((await chat(id)).externalSessionId, externalId);
  await send(id, '/sample API');
  assert.doesNotMatch(await prompt(id, 4), instruction);
  await send(id, 'После команды');
  assert.match(await prompt(id, 5), /Если других дел нет, закончи ход и дождись уведомления/);
  assert.equal((await h.api('POST', '/api/sessions/' + id + '/restart', { keepContext: true })).status, 200);
  await waitFor(async () => !(await chat(id)).warm, { what: 'fixture ACP unloaded' });
  await send(id, 'После загрузки');
  const resumed = await prompt(id, 6);
  assert.equal((await chat(id)).externalSessionId, externalId);
  assert.match(resumed, /Если других дел нет, закончи ход и дождись уведомления/);
  assert.equal((await chat(id)).lastAcpPayload.omittedHintBytes, 0);
  assert.equal(resumed.match(instruction)?.[0], hint);
  const other = await open('fixtureB', 'Проверь схему и контракт.');
  assert.equal((await prompt(other, 0)).match(instruction)?.[0], hint);
  assert.doesNotMatch(await prompt(other, 0), /amber|reed|masked|PRIVATE_FIXTURE_ARGUMENT/);
  const blocked = await open('fixtureBlocked', 'Проверь API и граф.');
  assert.doesNotMatch(await prompt(blocked, 0), instruction);
  const workspaceId = (await chat(id)).workspaceId;
  assert.equal((await h.api('PUT', '/api/projects/' + workspaceId + '/hooks', { trusted: false })).status, 200);
  const untrusted = await open('fixtureA', 'Уточни сигнатуру API.');
  assert.doesNotMatch(await prompt(untrusted, 0), instruction);
  assert.equal((await h.api('PUT', '/api/projects/' + workspaceId + '/hooks', { trusted: true })).status, 200);
  assert.equal((await h.api('PUT', '/api/settings', { orchestration: { smartFeatures: { context: false } } })).status, 200);
  const disabled = await open('fixtureA', 'Уточни сигнатуру API.');
  assert.doesNotMatch(await prompt(disabled, 0), instruction);
});

test('ACP restores skipped hints when the process changes under the same session ID', async t => {
  const cwd = tmpDir();
  const acp = createAcp({});
  t.after(() => { acp.close(); rmrf(cwd); });
  const fixture = fileURLToPath(new URL('../scripts/mock-acp-agent.js', import.meta.url));
  const options = {
    sid: 'fixture', agent: 'mock', launcher: { acpArgs: () => ['--acp'] },
    ctx: { harnessMcp: { url: 'http://127.0.0.1:9/mcp' } },
    command: { file: process.execPath, args: [fixture] }, cwd, roots: [cwd],
    env: { ...process.env, MOCK_AGENT_STATE_DIR: cwd }, logFile: path.join(cwd, 'mock.log'),
    idleMs: 30000, onEvent() {}, prompt: 'initial',
  };
  const first = await acp.turn(options).done;
  assert.ok(first.sawResult, first.error);
  for (const policy of [undefined, 'changed']) {
    const result = await acp.turn({ ...options, policy, externalSessionId: first.sessionId,
      prompt: 'short', restoreHints: () => 'full' }).done;
    assert.ok(result.sawResult, result.error);
    assert.equal(result.sessionId, first.sessionId);
  }
  const state = JSON.parse(fs.readFileSync(path.join(cwd, 'acp-' + first.sessionId + '.json'), 'utf8'));
  assert.deepEqual(state.history, ['initial', 'short', 'full']);
});
